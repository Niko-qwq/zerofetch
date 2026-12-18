import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Failure } from "./ssrf.mjs";

export const network = {
  1: "solana",
  2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};
export const asset = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const defaultPayTo = "ATpt1VMaMpDFintqbfXJRXkrNrq7aTGENe63rhtZhA93";
export const facilitatorURL = "https://facilitator.payai.network";
export const encode = (obj) =>
  Buffer.from(JSON.stringify(obj)).toString("base64");
const hash = (value) => createHash("sha256").update(value).digest("hex");
function decode(s) {
  if (
    typeof s !== "string" ||
    !s ||
    s.length > 12000 ||
    !/^[a-zA-Z0-9+/]+={0,2}$/.test(s)
  )
    return;
  const bytes = Buffer.from(s, "base64");
  if (bytes.toString("base64").replace(/=+$/, "") === s.replace(/=+$/, ""))
    return bytes;
}
export function feePayers(data) {
  const fees = {};
  for (const v of [1, 2]) {
    const fee = data.kinds.find(
      (k) =>
        k.scheme === "exact" && k.x402Version === v && k.network === network[v],
    )?.extra?.feePayer;
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(fee || ""))
      throw Error("Missing Solana fee payer");
    fees[v] = fee;
  }
  return fees;
}
export function payments({
  facilitator = facilitatorURL,
  payTo = defaultPayTo,
  database = ":memory:",
} = {}) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(payTo))
    throw Error("Invalid Solana payee");
  const db = new DatabaseSync(database);
  db.exec(
    "CREATE TABLE IF NOT EXISTS spent (id TEXT PRIMARY KEY, expires INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS expiry ON spent(expires)",
  );
  const reserve = db.prepare("INSERT OR IGNORE INTO spent VALUES (?,?)");
  const prune = db.prepare("DELETE FROM spent WHERE expires < ?");
  const used = db.prepare("SELECT id FROM spent WHERE id=?");
  const pending = new Set();
  let fees = {},
    lastAttempt = 0,
    updatedAt = 0,
    healthy = false,
    refreshing;
  async function call(path, body) {
    const res = await fetch(facilitator.replace(/\/$/, "") + "/" + path, {
      redirect: "error",
      signal: AbortSignal.timeout(path === "settle" ? 60000 : 8000),
      ...(body && {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
    if (!res.ok) {
      await res.body.cancel();
      if ([400, 402, 422].includes(res.status)) return {};
      throw Error("Facilitator unavailable");
    }
    return res.json();
  }
  function refresh() {
    lastAttempt = Date.now();
    return (refreshing ??= call("supported")
      .then((data) => {
        fees = feePayers(data);
        updatedAt = Date.now();
        healthy = true;
      })
      .catch(() => {
        healthy = false;
      })
      .finally(() => {
        refreshing = null;
      }));
  }
  const ready = refresh();
  const timer = setInterval(refresh, 60000);
  timer.unref();
  const fresh = () => Date.now() - updatedAt < 600000;
  function requirements(route, v, resource) {
    const common = {
      scheme: "exact",
      network: network[v],
      asset,
      payTo,
      maxTimeoutSeconds: 120,
      extra: { feePayer: fees[v] },
    };
    return v === 2
      ? { ...common, amount: route.amount }
      : {
          ...common,
          maxAmountRequired: route.amount,
          resource,
          description: route.description,
          mimeType: "application/json",
          outputSchema: route.outputSchema,
        };
  }
  async function authorize(req, res, route, resource) {
    await ready;
    if (!fresh() && Date.now() - lastAttempt >= 10000) await refresh();
    if (!fresh()) throw new Failure(503, "No live fee payer available");
    const modern = req.headers["payment-signature"],
      legacy = req.headers["x-payment"];
    const v = legacy !== undefined ? 1 : 2;
    const required = requirements(route, v, resource);
    function deny(error) {
      const extensions = { bazaar: route.bazaar };
      const challenge = {
        x402Version: 2,
        error,
        resource: {
          url: resource,
          description: route.description,
          mimeType: "application/json",
        },
        accepts: [requirements(route, 2, resource)],
        extensions,
      };
      res.setHeader("PAYMENT-REQUIRED", encode(challenge));
      // Legacy clients read the body. v2 clients negotiate via headers.
      return {
        x402Version: 1,
        error,
        accepts: [requirements(route, 1, resource)],
        extensions,
      };
    }
    if (modern === undefined && legacy === undefined)
      return deny("Payment required");
    if (modern !== undefined && legacy !== undefined)
      return deny("Conflicting payment headers");
    let payload;
    try {
      payload = JSON.parse(decode(modern ?? legacy).toString());
    } catch {
      return deny("Malformed payment");
    }
    const tx = decode(payload?.payload?.transaction);
    const offer = v === 2 ? payload?.accepted : payload;
    if (
      !tx ||
      tx.length > 1232 ||
      payload.x402Version !== v ||
      offer?.network !== required.network ||
      offer.scheme !== "exact" ||
      (v === 2 &&
        ["asset", "amount", "payTo"].some((k) => offer[k] !== required[k]))
    )
      return deny("Invalid payment");
    const key = hash(tx);
    prune.run(Date.now());
    if (pending.has(key) || used.get(key)) return deny("Payment already used");
    pending.add(key);
    try {
      const data = {
        x402Version: v,
        paymentPayload: payload,
        paymentRequirements: required,
      };
      if ((await call("verify", data)).isValid !== true)
        return deny("Verification failed");
      // Reserve before settlement. A timeout may still result in a confirmed transfer.
      const expiry = Date.now() + 86400000;
      if (!reserve.run(key, expiry).changes)
        return deny("Payment already used");
      const receipt = await call("settle", data);
      if (
        receipt.success !== true ||
        receipt.network !== required.network ||
        typeof receipt.transaction !== "string" ||
        !receipt.transaction.trim()
      )
        return deny("Settlement failed");
      if (!reserve.run("tx:" + hash(receipt.transaction), expiry).changes)
        return deny("Transaction already used");
      const value = encode(receipt);
      res.setHeader("PAYMENT-RESPONSE", value);
      res.setHeader("X-PAYMENT-RESPONSE", value);
      return null;
    } catch {
      throw new Failure(503, "Payment service unavailable");
    } finally {
      pending.delete(key);
    }
  }
  return {
    ready,
    authorize,
    requirements,
    payTo,
    health: () => ({
      healthy,
      feePayerCached: fresh(),
      updatedAt: updatedAt || null,
      feePayer: fees,
    }),
    close() {
      clearInterval(timer);
      db.close();
    },
  };
}
