import {
  facilitatorURL,
  supported,
  baseNetwork,
  network,
} from "../src/x402.mjs";
const res = await fetch(facilitatorURL + "/supported", {
  signal: AbortSignal.timeout(12000),
});
if (!res.ok) throw Error("HTTP " + res.status);
const data = supported(await res.json());
for (const id of [...Object.values(baseNetwork), ...Object.values(network)])
  if (!data.networks.includes(id)) throw Error("Missing " + id);
console.log({ status: res.status, ...data });
