import { facilitatorURL, feePayers } from "../src/x402.mjs";
const res = await fetch(facilitatorURL + "/supported", {
  signal: AbortSignal.timeout(12000),
});
if (!res.ok) throw Error("HTTP " + res.status);
console.log({ status: res.status, feePayer: feePayers(await res.json()) });
