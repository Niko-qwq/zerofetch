import http from "node:http";
import https from "node:https";
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export class Failure extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export const MAX_BYTES = 5 * 1024 * 1024;
export function publicIP(value) {
  if (!isIP(value) || value.includes("%")) return false;
  const ip = ipaddr.parse(value);
  return (
    ip.range() === "unicast" &&
    (ip.kind() === "ipv4" ||
      (ip.match(ipaddr.parse("2000::"), 3) &&
        !ip.match(ipaddr.parse("2001::"), 23) &&
        !ip.match(ipaddr.parse("3fff::"), 20)))
  );
}
export function target(input) {
  const url =
    typeof input === "string" && input.length <= 4096 && URL.parse(input);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Failure(400, "Expected an HTTP(S) URL without credentials");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    (isIP(host) && !publicIP(host)) ||
    /(^|\.)(localhost|local|internal|home\.arpa)\.?$/i.test(host)
  )
    throw new Failure(403, "Blocked destination");
  return { url, host };
}
async function resolve(host, signal) {
  const dns = new Resolver();
  const cancel = () => dns.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  const absent = (e) => {
    if (["ENODATA", "ENOTFOUND"].includes(e.code)) return [];
    throw e;
  };
  try {
    return (
      await Promise.all([
        dns.resolve4(host).catch(absent),
        dns.resolve6(host).catch(absent),
      ])
    ).flat();
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
function open(url, options) {
  return new Promise((ok, fail) =>
    (url.protocol === "https:" ? https : http)
      .get(url, options, ok)
      .once("error", fail),
  );
}
export async function fetchPage(
  input,
  { lookup = resolve, request = open, timeout = 12000 } = {},
) {
  const signal = AbortSignal.timeout(timeout);
  try {
    for (let hop = 0; hop <= 5; hop++) {
      const { url, host } = target(input);
      const addresses = isIP(host) ? [host] : await lookup(host, signal);
      signal.throwIfAborted();
      if (!addresses.length) throw new Failure(502, "DNS lookup failed");
      if (!addresses.every(publicIP))
        throw new Failure(403, "Blocked destination");
      const address = addresses[0];
      // Keep Host and TLS SNI intact while pinning the socket to a checked address.
      const response = await request(url, {
        signal,
        agent: false,
        autoSelectFamily: false,
        lookup: (_name, _opts, done) => done(null, address, isIP(address)),
        headers: {
          "User-Agent": "ZeroFetch/1.0",
          "Accept-Encoding": "identity",
          Accept: "text/html,application/xhtml+xml,text/plain,text/markdown",
        },
      });
      try {
        const { headers, statusCode } = response;
        if (
          [301, 302, 303, 307, 308].includes(statusCode) &&
          headers.location
        ) {
          input = new URL(headers.location, url).href;
          continue;
        }
        if (statusCode < 200 || statusCode >= 300)
          throw new Failure(502, "Upstream HTTP error");
        const type = headers["content-type"] || "";
        if (
          !/^(text\/(html|plain|markdown)|application\/xhtml\+xml)\s*(;|$)/i.test(
            type,
          ) ||
          !/^identity$/i.test(headers["content-encoding"] || "identity")
        )
          throw new Failure(415, "Unsupported content");
        const chunks = [];
        let bytes = 0;
        if (+headers["content-length"] > MAX_BYTES)
          throw new Failure(413, "Page too large");
        for await (const chunk of response) {
          bytes += chunk.length;
          if (bytes > MAX_BYTES) throw new Failure(413, "Page too large");
          if (chunk.includes(0)) throw new Failure(415, "Binary content");
          chunks.push(chunk);
        }
        const charset =
          /charset\s*=\s*["']?([\w-]+)/i.exec(type)?.[1] || "utf-8";
        let decoder;
        try {
          decoder = new TextDecoder(charset);
        } catch {
          throw new Failure(415, "Unsupported charset");
        }
        return {
          html: decoder.decode(Buffer.concat(chunks)),
          bytes,
          url: url.href,
          plain: !type.toLowerCase().includes("html"),
        };
      } finally {
        response.destroy();
      }
    }
    throw new Failure(502, "Too many redirects");
  } catch (e) {
    if (e instanceof Failure) throw e;
    throw new Failure(
      signal.aborted ? 504 : 502,
      signal.aborted ? "Fetch timed out" : "Fetch failed",
    );
  }
}
