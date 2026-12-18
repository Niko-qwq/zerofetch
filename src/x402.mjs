import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Failure } from "./ssrf.mjs";

export const network = {
  1: "solana",
  2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};
export const asset = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const defaultPayTo = "ATpt1VMaMpDFintqbfXJRXkrNrq7aTGENe63rhtZhA93";
export const baseNetwork = { 1: "base", 2: "eip155:8453" };
export const baseAsset = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const defaultBasePayTo = "0x20344bB3202Dee56dF08ae513f31fCdb60107062";
const address = /^0x[0-9a-f]{40}$/i;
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
export function supported(data) {
  const fees = {},
    networks = [];
  for (const v of [2, 1]) {
    if (
      data.kinds.some(
        (k) =>
          k.scheme === "exact" &&
          k.x402Version === v &&
          k.network === baseNetwork[v],
      )
    )
      networks.push(baseNetwork[v]);
    const fee = data.kinds.find(
      (k) =>
        k.scheme === "exact" && k.x402Version === v && k.network === network[v],
    )?.extra?.feePayer;
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(fee || "")) continue;
    fees[v] = fee;
    networks.push(network[v]);
  }
  return { fees, networks };
}
function paymentKey(proof, required, amount, isBase) {
  if (!isBase) {
    const tx = decode(proof?.transaction);
    return tx && tx.length <= 1232 ? hash(tx) : null;
  }
  const auth = proof?.authorization;
  if (
    !auth ||
    typeof proof.signature !== "string" ||
    !/^0x(?:[0-9a-f]{2})+$/i.test(proof.signature) ||
    typeof auth.from !== "string" ||
    !address.test(auth.from) ||
    typeof auth.to !== "string" ||
    auth.to.toLowerCase() !== required.payTo.toLowerCase() ||
    auth.value !== amount ||
    typeof auth.nonce !== "string" ||
    !/^0x[0-9a-f]{64}$/i.test(auth.nonce)
  )
    return null;
  // EIP-3009 nonces are scoped to the authorizer and token, across both x402 versions.
  return hash(
    ["8453", baseAsset, auth.from, auth.nonce].join(":").toLowerCase(),
  );
}
export function payments({
  facilitator = facilitatorURL,
  payTo = defaultPayTo,
  basePayTo = defaultBasePayTo,
  database = ":memory:",
} = {}) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(payTo))
    throw Error("Invalid Solana payee");
  if (!address.test(basePayTo)) throw Error("Invalid Base payee");
  const db = new DatabaseSync(database);
  db.exec(
    "CREATE TABLE IF NOT EXISTS spent (id TEXT PRIMARY KEY, expires INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS expiry ON spent(expires)",
  );
  const reserve = db.prepare("INSERT OR IGNORE INTO spent VALUES (?,?)");
  const prune = db.prepare("DELETE FROM spent WHERE expires < ?");
  const used = db.prepare("SELECT id FROM spent WHERE id=?");
  const pending = new Set();
  let fees = {},
    networks = [],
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
        ({ fees, networks } = supported(data));
        updatedAt = Date.now();
        healthy = networks.length > 0;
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
  const available = () => (fresh() ? networks : []);
  function accepts(route, v, resource) {
    return [baseNetwork[v], network[v]]
      .filter((id) => available().includes(id))
      .map((id) => {
        const common =
          id === baseNetwork[v]
            ? {
                scheme: "exact",
                network: id,
                asset: baseAsset,
                payTo: basePayTo,
                maxTimeoutSeconds: 300,
                extra: { name: "USD Coin", version: "2" },
              }
            : {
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
      });
  }
  async function authorize(req, res, route, resource) {
    await ready;
    if (!fresh() && Date.now() - lastAttempt >= 10000) await refresh();
    if (!available().length)
      throw new Failure(503, "No available payment networks");
    const modern = req.headers["payment-signature"],
      legacy = req.headers["x-payment"];
    const v = legacy !== undefined ? 1 : 2;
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
        accepts: accepts(route, 2, resource),
        extensions,
      };
      res.setHeader("PAYMENT-REQUIRED", encode(challenge));
      // Legacy clients read the body. v2 clients negotiate via headers.
      return {
        x402Version: 1,
        error,
        accepts: accepts(route, 1, resource),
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
    const offer = v === 2 ? payload?.accepted : payload;
    const required = accepts(route, v, resource).find(
      (r) => r.network === offer?.network,
    );
    const isBase = offer?.network === baseNetwork[v];
    const matches = (k) =>
      isBase && typeof offer[k] === "string"
        ? offer[k].toLowerCase() === required[k].toLowerCase()
        : offer[k] === required[k];
    if (
      !required ||
      payload.x402Version !== v ||
      offer.scheme !== "exact" ||
      (v === 2 &&
        (!matches("asset") ||
          !matches("payTo") ||
          offer.amount !== required.amount))
    )
      return deny("Invalid payment");
    const key = paymentKey(payload.payload, required, route.amount, isBase);
    if (!key) return deny("Invalid payment proof");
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
      if (
        !reserve.run(
          "tx:" +
            hash(
              isBase ? receipt.transaction.toLowerCase() : receipt.transaction,
            ),
          expiry,
        ).changes
      )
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
    accepts,
    networks: available,
    payTo,
    basePayTo,
    health: () => ({
      healthy,
      networks: available(),
      feePayerCached: fresh() && Object.keys(fees).length > 0,
      updatedAt: updatedAt || null,
      feePayer: fees,
    }),
    close() {
      clearInterval(timer);
      db.close();
    },
  };
}
