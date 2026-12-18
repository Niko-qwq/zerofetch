import { createServer } from "node:http";
import { isIP } from "node:net";
import { realpath, stat, readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extname, resolve } from "node:path";
import { payments } from "./x402.mjs";
import { routes, discovery } from "./discovery.mjs";
import { Failure, target } from "./ssrf.mjs";
import { extract } from "./extractor.mjs";

const root = fileURLToPath(new URL("../public/", import.meta.url));
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".txt": "text/plain",
  ".webmanifest": "application/manifest+json",
};
async function asset(path) {
  let file;
  try {
    const name = decodeURIComponent(path === "/" ? "/index.html" : path);
    if (name.split("/").some((x) => x.startsWith("."))) return;
    file = await realpath(resolve(root, "." + name));
    if (
      !file.startsWith(root) ||
      !types[extname(file)] ||
      !(await stat(file)).isFile()
    )
      return;
    return [await readFile(file), types[extname(file)]];
  } catch {
    return;
  }
}
async function input(req, url, batch) {
  let data;
  if (req.method === "GET") data = { url: url.searchParams.get("url") };
  else {
    if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] || ""))
      throw new Failure(415, "Expected JSON");
    let bytes = 0;
    const chunks = [];
    for await (const chunk of req) {
      if ((bytes += chunk.length) > 65536)
        throw new Failure(413, "Request too large");
      chunks.push(chunk);
    }
    try {
      data = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      throw new Failure(400, "Invalid JSON");
    }
  }
  const urls = batch ? data?.urls : [data?.url];
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > 10)
    throw new Failure(400, "Expected 1 to 10 URLs");
  urls.forEach(target);
  return urls;
}
function trialGuard(base, limit, proxy) {
  const clients = new Map();
  const hour = 3600000;
  let sweep = 0;
  return (req) => {
    const { origin, referer } = req.headers;
    if (
      (!origin && !referer) ||
      (origin !== undefined && origin !== base) ||
      (referer !== undefined && URL.parse(referer)?.origin !== base)
    )
      throw new Failure(403, "Same origin required");
    let ip = req.socket.remoteAddress;
    if (proxy && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip)) {
      const forwarded = req.headers["x-forwarded-for"]
        ?.split(",")
        .at(-1)
        .trim();
      if (isIP(forwarded)) ip = forwarded;
    }
    const now = Date.now();
    if (now > sweep) {
      for (const [key, times] of clients)
        if (times.at(-1) <= now - hour) clients.delete(key);
      sweep = now + 60000;
    }
    const times = (clients.get(ip) || []).filter((t) => t > now - hour);
    if (times.length >= limit || (!times.length && clients.size >= 50000))
      throw new Failure(429, "Trial rate limit reached");
    clients.set(ip, [...times, now]);
  };
}
export function build({
  base = "https://zero.wwxx.uk",
  limit = 10,
  proxy = false,
  engine = extract,
  log = console.log,
  ...options
} = {}) {
  base = new URL(base).origin;
  if (!Number.isSafeInteger(limit) || limit < 0 || !/^https?:/.test(base))
    throw Error("Invalid configuration");
  const pay = payments(options),
    guard = trialGuard(base, limit, proxy);
  let active = 0;
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000 },
    async (req, res) => {
      const start = performance.now();
      let endpoint = "unknown",
        paid = false,
        free = false,
        tokensSaved = 0;
      res.on("finish", () =>
        log(
          JSON.stringify({
            endpoint,
            status: res.statusCode,
            paid,
            free,
            latencyMs: Math.round(performance.now() - start),
            tokensSaved,
          }),
        ),
      );
      function send(status, body, type) {
        res.statusCode = status;
        res.setHeader(
          "Content-Type",
          type || "application/json; charset=utf-8",
        );
        res.end(type ? body : JSON.stringify(body));
      }
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-store");
      try {
        const url = URL.parse(req.url, base);
        if (!url || url.origin !== base)
          throw new Failure(400, "Invalid request");
        const path = url.pathname;
        const route = routes.find(
          (r) => r.path === path && r.method === req.method,
        );
        free = path === "/api/try" && req.method === "POST";
        if (!route && !free) {
          if (req.method === "GET" || req.method === "HEAD") {
            if (
              [
                "/.well-known/x402",
                "/.well-known/x402.json",
                "/openapi.json",
              ].includes(path)
            )
              await pay.ready;
            const doc = discovery(path, base, pay);
            if (doc) {
              endpoint = path;
              return send(200, ...doc);
            }
            const file = await asset(path);
            if (file) {
              endpoint = "static";
              return send(200, ...file);
            }
          }
          throw new Failure(404, "Not found");
        }
        endpoint = path;
        const batch = path === "/v1/batch";
        if (free) guard(req);
        const signed =
          req.headers["payment-signature"] !== undefined ||
          req.headers["x-payment"] !== undefined;
        if (route && !signed)
          return send(402, await pay.authorize(req, res, route, base + path));
        const urls = await input(req, url, batch);
        if (active + urls.length > 24) throw new Failure(503, "Server busy");
        active += urls.length;
        try {
          if (route) {
            const denial = await pay.authorize(req, res, route, base + path);
            if (denial) return send(402, denial);
            paid = true;
          }
          if (batch) {
            const results = await Promise.all(
              urls.map(async (url) => {
                try {
                  return await engine(url);
                } catch (e) {
                  return {
                    url,
                    error:
                      e instanceof Failure ? e.message : "Extraction failed",
                  };
                }
              }),
            );
            tokensSaved = results.reduce(
              (sum, r) => sum + (r.tokensSaved || 0),
              0,
            );
            return send(200, { results });
          }
          const result = await engine(urls[0]);
          tokensSaved = result.tokensSaved;
          return send(
            200,
            path === "/v1/markdown"
              ? Object.fromEntries(
                  Object.keys(route.outputSchema.properties).map((k) => [
                    k,
                    result[k],
                  ]),
                )
              : result,
          );
        } finally {
          active -= urls.length;
        }
      } catch (e) {
        const known = e instanceof Failure;
        send(known ? e.status : 500, {
          error: known ? e.message : "Internal server error",
        });
      }
    },
  );
  server.on("close", pay.close);
  return { server, ready: pay.ready };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const env = process.env;
  const { server } = build({
    base: env.ZEROFETCH_BASE_URL,
    limit: Number(env.ZEROFETCH_TRY_LIMIT ?? 10),
    proxy: env.ZEROFETCH_TRUST_PROXY === "1",
    payTo: env.ZEROFETCH_PAY_TO,
    basePayTo: env.ZEROFETCH_BASE_PAY_TO,
    facilitator: env.ZEROFETCH_FACILITATOR_URL,
    database: env.ZEROFETCH_DB || "zerofetch.sqlite",
  });
  server.listen(Number(env.PORT || 18110), env.HOST || "127.0.0.1");
  for (const event of ["SIGINT", "SIGTERM"])
    process.once(event, () => server.close());
}
