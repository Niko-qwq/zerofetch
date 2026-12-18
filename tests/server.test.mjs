import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { build } from "../src/server.mjs";
import {
  network,
  encode,
  defaultPayTo,
  asset,
  baseNetwork,
  baseAsset,
  defaultBasePayTo,
} from "../src/x402.mjs";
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
          kinds:
            options.kinds ??
            [1, 2].flatMap((x402Version) => [
              {
                x402Version,
                scheme: "exact",
                network: baseNetwork[x402Version],
              },
              {
                x402Version,
                scheme: "exact",
                network: network[x402Version],
                extra: { feePayer },
              },
            ]),
        });
      let json = "";
      for await (const chunk of req) json += chunk;
      const data = JSON.parse(json);
      calls.push({ path: req.url, ...data });
      const tx = data.paymentPayload.payload.authorization
        ? ({ "0x01": "invalid", "0x02": "fail", "0x03": "wrongNetwork" }[
            data.paymentPayload.payload.signature
          ] ?? data.paymentPayload.payload.authorization.nonce)
        : Buffer.from(
            data.paymentPayload.payload.transaction,
            "base64",
          ).toString();
      if (req.url === "/verify") return send({ isValid: tx !== "invalid" });
      if (req.url === "/settle")
        return send({
          success: tx !== "fail",
          network:
            tx === "wrongNetwork"
              ? network[data.x402Version]
              : data.paymentRequirements.network,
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
      assert.deepEqual(
        c.accepts.map((o) => o.network),
        [baseNetwork[i], network[i]],
      );
      const offer = c.accepts[1];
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
function basePayment(
  v,
  nonce,
  {
    signature = "0xab",
    to = defaultBasePayTo,
    amount = "2000",
    chain = baseNetwork[v],
    proof,
  } = {},
) {
  const fields = { network: chain, scheme: "exact" };
  const payload = proof ?? {
    signature,
    authorization: {
      from: "0x" + "a".repeat(40),
      to,
      value: amount,
      validAfter: "0",
      validBefore: String(Math.floor(Date.now() / 1000) + 250),
      nonce: "0x" + nonce.repeat(64),
    },
  };
  const data = {
    x402Version: v,
    payload,
    ...(v === 1
      ? fields
      : {
          accepted: {
            ...fields,
            asset: baseAsset,
            amount,
            payTo: to,
            maxTimeoutSeconds: 300,
            extra: { name: "USD Coin", version: "2" },
          },
        }),
  };
  return { [v === 1 ? "X-PAYMENT" : "PAYMENT-SIGNATURE"]: encode(data) };
}
for (const v of [1, 2])
  test(
    "Base v" + v + " challenge, proof, settlement and cross-version replay",
    async (t) => {
      const { post, calls, fetched } = await setup(t);
      const path = "/v1/markdown";
      const unpaid = await post(path);
      assert.equal(unpaid.status, 402);
      const challenge =
        v === 1
          ? await unpaid.json()
          : decode(unpaid.headers.get("payment-required"));
      const offer = challenge.accepts[0];
      assert.equal(offer.network, v === 1 ? "base" : "eip155:8453");
      assert.equal(offer.asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
      assert.equal(offer.payTo, "0x20344bB3202Dee56dF08ae513f31fCdb60107062");
      assert.equal(offer.maxTimeoutSeconds, 300);
      assert.equal(offer[v === 1 ? "maxAmountRequired" : "amount"], "2000");
      assert.deepEqual(offer.extra, { name: "USD Coin", version: "2" });
      for (const opts of [
        { to: "0x" + "0".repeat(40) },
        { amount: "1" },
        { chain: "eip155:1" },
        { chain: network[v] },
        { proof: { transaction: "YQ==" } },
      ]) {
        assert.equal((await post(path, basePayment(v, "a", opts))).status, 402);
      }
      assert.equal(calls.length, 0);
      for (const n of ["1", "2", "3"])
        assert.equal(
          (await post(path, basePayment(v, n, { signature: "0x0" + n })))
            .status,
          402,
        );
      assert.deepEqual(fetched, []);
      const ok = await post(path, basePayment(v, "b"));
      assert.equal(ok.status, 200);
      assert.equal(
        decode(ok.headers.get("payment-response")).network,
        baseNetwork[v],
      );
      for (const version of [v, 3 - v])
        assert.equal(
          (await post(path, basePayment(version, "B", { signature: "0xcd" })))
            .status,
          402,
        );
      assert.deepEqual(
        calls.map((c) => c.path),
        [
          "/verify",
          "/verify",
          "/settle",
          "/verify",
          "/settle",
          "/verify",
          "/settle",
        ],
      );
      for (const c of calls) assert.deepEqual(c.paymentRequirements, offer);
      assert.deepEqual(fetched, [url]);
    },
  );
test("Base alone without Solana fee payer, override and concurrent replay", async (t) => {
  const to = "0x" + "e".repeat(40);
  const { get, post, calls } = await setup(t, {
    basePayTo: to,
    kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }],
  });
  const health = await (await get("/api/health")).json();
  assert.equal(health.status, "ok");
  assert.equal(health.facilitator.feePayerCached, false);
  const path = "/v1/extract";
  const challenge = decode((await post(path)).headers.get("payment-required"));
  assert.deepEqual(
    challenge.accepts.map((o) => o.network),
    ["eip155:8453"],
  );
  assert.equal(challenge.accepts[0].payTo, to);
  assert.equal((await post(path, payment(2, "ok", "5000"))).status, 402);
  const pay = () => post(path, basePayment(2, "a", { to, amount: "5000" }));
  assert.deepEqual(
    (await Promise.all([pay(), pay()])).map((r) => r.status).sort(),
    [200, 402],
  );
  assert.equal(calls.length, 2);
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
        r.accepts[1].extra.feePayer === feePayer,
    ),
  );
  const api = await json("/openapi.json");
  assert.equal(api.openapi, "3.1.0");
  assert.deepEqual(api["x-networks"], manifest.networks);
  assert.deepEqual(manifest.networks, [
    "eip155:8453",
    network[2],
    "base",
    "solana",
  ]);
  for (const {
    path,
    method,
    accepts,
    legacyAccepts,
    amount,
  } of manifest.resources) {
    const op = api.paths[path][method.toLowerCase()];
    assert.ok(op.responses[402]);
    assert.deepEqual(
      accepts.map((o) => [o.network, o.amount]),
      [
        [baseNetwork[2], amount],
        [network[2], amount],
      ],
    );
    assert.deepEqual(
      legacyAccepts.map((o) => [o.network, o.maxAmountRequired]),
      [
        ["base", amount],
        ["solana", amount],
      ],
    );
    assert.deepEqual(op["x-payment"], {
      networks: manifest.networks,
      accepts,
      legacyAccepts,
    });
  }
  assert.ok(
    (await (await get("/robots.txt")).text()).includes(base + "/sitemap.xml"),
  );
  const sitemap = await (await get("/sitemap.xml")).text();
  for (const path of ["/", "/calmdesk/"])
    assert.ok(sitemap.includes(`<url><loc>${base}${path}</loc></url>`));
  assert.equal((await get("/")).status, 200);
  assert.equal((await get("/..%2fsrc/server.mjs")).status, 404);
});
