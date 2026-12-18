import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { build } from "../src/server.mjs";
import { network, encode, defaultPayTo, asset } from "../src/x402.mjs";
import { convert } from "../src/extractor.mjs";
const base = "https://zero.wwxx.uk",
  url = "https://example.org/";
const feePayer = "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww";
const decode = (value) => JSON.parse(Buffer.from(value, "base64"));
async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() =>
    server.listening ? new Promise((done) => server.close(done)) : undefined,
  );
  return "http://127.0.0.1:" + server.address().port;
}
async function setup(t, options = {}) {
  const calls = [],
    logs = [],
    fetched = [];
  const facilitator = await listen(
    t,
    createServer(async (req, res) => {
      const send = (data) => res.end(JSON.stringify(data));
      if (req.url === "/supported")
        return send({
          kinds: [1, 2].map((x402Version) => ({
            x402Version,
            scheme: "exact",
            network: network[x402Version],
            extra: { feePayer },
          })),
        });
      let json = "";
      for await (const chunk of req) json += chunk;
      const data = JSON.parse(json);
      calls.push({ path: req.url, ...data });
      const tx = Buffer.from(
        data.paymentPayload.payload.transaction,
        "base64",
      ).toString();
      if (req.url === "/verify") return send({ isValid: tx !== "invalid" });
      if (req.url === "/settle")
        return send({
          success: tx !== "fail",
          network: network[data.x402Version],
          transaction: tx.startsWith("alias") ? "same" : tx,
        });
      res.writeHead(404).end();
    }),
  );
  const { server, ready } = build({
    facilitator,
    log: (s) => logs.push(JSON.parse(s)),
    engine: async (url) => {
      fetched.push(url);
      return convert({
        url,
        html: "<article><h1>Headline</h1><p>Text</p></article>",
      });
    },
    ...options,
  });
  const host = await listen(t, server);
  await ready;
  const get = (path, headers) => fetch(host + path, { headers });
  const post = (path, headers = {}, body = { url }) =>
    fetch(host + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  return { calls, logs, fetched, get, post, server };
}
function payment(v, tx, amount = "2000") {
  const fields = { scheme: "exact", network: network[v] };
  const data = {
    x402Version: v,
    payload: { transaction: Buffer.from(tx).toString("base64") },
    ...(v === 1
      ? fields
      : {
          accepted: {
            ...fields,
            amount,
            asset,
            payTo: defaultPayTo,
            maxTimeoutSeconds: 120,
            extra: { feePayer },
          },
        }),
  };
  return { [v === 1 ? "X-PAYMENT" : "PAYMENT-SIGNATURE"]: encode(data) };
}
for (const v of [1, 2])
  test("x402 v" + v + " challenge, verify, settle and replay", async (t) => {
    const { post, calls, fetched, get } = await setup(t);
    const path = "/v1/markdown";
    const unpaid = await get(path + "?url=" + encodeURIComponent(url));
    assert.equal(unpaid.status, 402);
    const header = unpaid.headers.get("payment-required"),
      modern = decode(header),
      legacy = await unpaid.json();
    assert.equal(encode(modern), header);
    assert.equal(modern.extensions.bazaar.info.input.method, "GET");
    assert.equal(modern.accepts[0].amount, "2000");
    assert.equal(legacy.accepts[0].maxAmountRequired, "2000");
    for (const [i, c] of [
      [1, legacy],
      [2, modern],
    ]) {
      assert.equal(c.x402Version, i);
      const offer = c.accepts[0];
      assert.equal(offer.network, network[i]);
      assert.equal(offer.payTo, defaultPayTo);
      assert.equal(offer.asset, asset);
      assert.equal(offer.extra.feePayer, feePayer);
    }
    assert.equal((await post(path, payment(v, "invalid"))).status, 402);
    assert.equal((await post(path, payment(v, "fail"))).status, 402);
    assert.equal(fetched.length, 0);
    const paid =
      v === 2
        ? await get(path + "?url=" + encodeURIComponent(url), payment(v, "ok"))
        : await post(path, payment(v, "ok"));
    assert.equal(paid.status, 200);
    assert.equal((await paid.json()).markdown, "# Headline\n\nText");
    assert.equal(
      decode(paid.headers.get("payment-response")).transaction,
      "ok",
    );
    assert.equal(
      paid.headers.get("x-payment-response"),
      paid.headers.get("payment-response"),
    );
    assert.equal((await post(path, payment(v, "ok"))).status, 402);
    assert.equal((await post(path, payment(3 - v, "ok"))).status, 402);
    assert.deepEqual(
      calls.map((c) => c.path),
      ["/verify", "/verify", "/settle", "/verify", "/settle"],
    );
    assert.ok(
      calls.every(
        (c) =>
          c.x402Version === v && c.paymentRequirements.network === network[v],
      ),
    );
    assert.deepEqual(fetched, [url]);
  });
test("simultaneous replay and duplicate settlement ID", async (t) => {
  const { post, calls, fetched } = await setup(t);
  const pay = (tx) => post("/v1/markdown", payment(2, tx));
  assert.deepEqual(
    (await Promise.all([pay("alias1"), pay("alias1")]))
      .map((r) => r.status)
      .sort(),
    [200, 402],
  );
  assert.equal(calls.length, 2);
  assert.equal((await pay("alias2")).status, 402);
  assert.equal(fetched.length, 1);
});
test("route pricing, malformed requests, batch limits and result order", async (t) => {
  const { post, calls } = await setup(t);
  assert.equal((await post("/v1/extract", payment(2, "under"))).status, 402);
  assert.equal(
    (await post("/v1/markdown", { "payment-signature": "bad" })).status,
    402,
  );
  assert.equal(
    (
      await post("/v1/batch", payment(2, "many", "15000"), {
        urls: Array(11).fill(url),
      })
    ).status,
    400,
  );
  assert.equal(calls.length, 0);
  const r = await post("/v1/extract", payment(2, "full", "5000"));
  assert.equal((await r.json()).headings[0].text, "Headline");
  const urls = [url, url + "path"];
  const batch = await post("/v1/batch", payment(2, "multi", "15000"), { urls });
  assert.deepEqual(
    (await batch.json()).results.map((r) => r.url),
    urls,
  );
  assert.deepEqual(
    calls.map((c) => c.paymentRequirements.amount),
    ["5000", "5000", "15000", "15000"],
  );
});
test("trial origin, rate window, anonymous metrics and paid isolation", async (t) => {
  const { post, logs, calls } = await setup(t, { limit: 2 });
  const path = "/api/try";
  for (const headers of [
    {},
    { origin: "null" },
    { origin: base + ".evil.org" },
    { origin: base, referer: "https://evil.org" },
  ])
    assert.equal((await post(path, headers)).status, 403);
  const preview = await post(path, { origin: base, cookie: "secret" });
  assert.ok((await preview.json()).tokensSaved > 0);
  assert.equal((await post(path, { referer: base + "/try" })).status, 200);
  assert.equal(
    (await post(path, { origin: base, "x-forwarded-for": "8.8.8.8" })).status,
    429,
  );
  assert.equal((await post("/v1/markdown", { origin: base })).status, 402);
  assert.equal(calls.length, 0);
  assert.doesNotMatch(
    JSON.stringify(logs),
    /secret|example\.org|127\.0\.0\.1|8\.8\.8\.8/,
  );
  assert.ok(logs.some((r) => r.free && r.status === 200 && r.tokensSaved > 0));
});
test("trusted loopback proxy uses last forwarded IP", async (t) => {
  const { post } = await setup(t, { limit: 1, proxy: true });
  const trial = (ip) =>
    post("/api/try", { origin: base, "x-forwarded-for": ip });
  assert.equal((await trial("1.1.1.1")).status, 200);
  assert.equal((await trial("8.8.8.8, 1.1.1.1")).status, 429);
  assert.equal((await trial("8.8.8.8")).status, 200);
});
test("restart retains payment hashes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zerofetch-"));
  try {
    const database = join(dir, "spent.sqlite");
    for (const status of [200, 402]) {
      const { post, server } = await setup(t, { database });
      assert.equal(
        (await post("/v1/markdown", payment(2, "persist"))).status,
        status,
      );
      await new Promise((done) => server.close(done));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("missing fee payer fails closed", async (t) => {
  const facilitator = await listen(
    t,
    createServer((req, res) => res.end('{"kinds":[]}')),
  );
  const { post, get, fetched } = await setup(t, { facilitator });
  assert.equal((await post("/v1/markdown", payment(2, "ok"))).status, 503);
  assert.equal((await (await get("/api/health")).json()).status, "degraded");
  assert.deepEqual(fetched, []);
});
test("discovery, health, SEO and static files", async (t) => {
  const { get } = await setup(t);
  const json = async (path) => (await get(path)).json();
  const health = await json("/api/health");
  assert.ok(health.facilitator.healthy && health.facilitator.feePayerCached);
  const manifest = await json("/.well-known/x402");
  assert.deepEqual(manifest, await json("/.well-known/x402.json"));
  assert.deepEqual(
    manifest.resources.map((r) => r.amount),
    ["2000", "2000", "5000", "15000"],
  );
  assert.ok(
    manifest.resources.every(
      (r) =>
        r.inputSchema &&
        r.outputSchema &&
        r.accepts[0].extra.feePayer === feePayer,
    ),
  );
  const api = await json("/openapi.json");
  assert.equal(api.openapi, "3.1.0");
  for (const { path, method } of manifest.resources)
    assert.ok(api.paths[path][method.toLowerCase()].responses[402]);
  assert.ok(
    (await (await get("/robots.txt")).text()).includes(base + "/sitemap.xml"),
  );
  assert.ok((await (await get("/sitemap.xml")).text()).includes(base + "/"));
  assert.equal((await get("/")).status, 200);
  assert.equal((await get("/..%2fsrc/server.mjs")).status, 404);
});
