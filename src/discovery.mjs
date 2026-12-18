import { asset, baseAsset } from "./x402.mjs";
import pkg from "../package.json" with { type: "json" };
const string = { type: "string" },
  number = { type: "number" },
  nullable = { type: ["string", "null"] };
const array = (items) => ({ type: "array", items });
const object = (properties) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
});
const url = {
  ...string,
  format: "uri",
  pattern: "^https?://",
  maxLength: 4096,
};
const stats = {
  rawHtmlBytes: number,
  markdownBytes: number,
  estimatedRawTokens: number,
  estimatedMarkdownTokens: number,
  tokensSaved: number,
  savingsPct: number,
};
const basic = { url, markdown: string, ...stats };
const full = object({
  ...basic,
  title: nullable,
  description: nullable,
  author: nullable,
  publishedAt: nullable,
  canonicalUrl: url,
  language: nullable,
  wordCount: number,
  outboundLinks: array(string),
  links: array(string),
  tables: array(array(array(string))),
  headings: array(object({ level: number, text: string })),
});
const batchSchema = object({
  results: array({ oneOf: [full, object({ url, error: string })] }),
});
export const routes = [
  ["GET", "/v1/markdown", "2000", "Convert a web page to Markdown"],
  ["POST", "/v1/markdown", "2000", "Convert a web page to Markdown"],
  [
    "POST",
    "/v1/extract",
    "5000",
    "Extract Markdown, metadata, links, headings and tables",
  ],
  ["POST", "/v1/batch", "15000", "Extract up to ten web pages concurrently"],
].map(([method, path, amount, description]) => {
  const batch = path.endsWith("batch"),
    get = method === "GET";
  const inputSchema = batch
    ? object({ urls: { ...array(url), minItems: 1, maxItems: 10 } })
    : object({ url });
  const outputSchema = batch
    ? batchSchema
    : path.endsWith("extract")
      ? full
      : object(basic);
  const sample = "https://example.com/",
    params = batch ? { urls: [sample] } : { url: sample };
  const input = {
    type: "http",
    method,
    ...(get ? { queryParams: params } : { bodyType: "json", body: params }),
  };
  const example = {
    url: sample,
    markdown: "# Example Domain",
    rawHtmlBytes: 512,
    markdownBytes: 16,
    estimatedRawTokens: 128,
    estimatedMarkdownTokens: 4,
    tokensSaved: 124,
    savingsPct: 96.88,
  };
  if (!path.endsWith("markdown"))
    Object.assign(example, {
      title: "Example Domain",
      description: null,
      author: null,
      publishedAt: null,
      language: "en",
      canonicalUrl: sample,
      wordCount: 2,
      outboundLinks: [],
      links: [],
      tables: [],
      headings: [{ level: 1, text: "Example Domain" }],
    });
  const info = {
    input,
    output: { type: "json", example: batch ? { results: [example] } : example },
  };
  const schema = object({
    input: object({
      type: { const: "http" },
      method: { const: method },
      ...(get
        ? { queryParams: inputSchema }
        : { bodyType: { const: "json" }, body: inputSchema }),
    }),
    output: object({ type: { const: "json" }, example: outputSchema }),
  });
  return {
    method,
    path,
    amount,
    description,
    inputSchema,
    outputSchema,
    bazaar: { info, schema },
  };
});
function openapi(base, pay) {
  const paths = {};
  const content = (schema) => ({ "application/json": { schema } });
  const header = { schema: string };
  for (const r of routes) {
    const op = {
      summary: r.description,
      "x-payment": {
        networks: pay.networks(),
        accepts: pay.accepts(r, 2, base + r.path),
        legacyAccepts: pay.accepts(r, 1, base + r.path),
      },
      security: [{ v2: [] }, { v1: [] }],
      responses: {
        200: {
          description: "Paid result",
          headers: { "PAYMENT-RESPONSE": header, "X-PAYMENT-RESPONSE": header },
          content: content(r.outputSchema),
        },
        402: {
          description: "Payment required or rejected",
          headers: { "PAYMENT-REQUIRED": header },
          content: content({ type: "object" }),
        },
        default: {
          description:
            "Invalid request, unavailable facilitator or upstream failure",
          content: content(object({ error: string })),
        },
      },
    };
    if (r.method === "GET")
      op.parameters = [
        { in: "query", name: "url", required: true, schema: url },
      ];
    else op.requestBody = { required: true, content: content(r.inputSchema) };
    (paths[r.path] ??= {})[r.method.toLowerCase()] = op;
  }
  const key = (name) => ({ type: "apiKey", in: "header", name });
  return {
    openapi: "3.1.0",
    "x-networks": pay.networks(),
    info: { title: "ZeroFetch", version: pkg.version },
    servers: [{ url: base }],
    paths,
    components: {
      securitySchemes: { v2: key("PAYMENT-SIGNATURE"), v1: key("X-PAYMENT") },
    },
  };
}
export function discovery(path, base, pay) {
  switch (path) {
    case "/api/health":
      return [
        {
          status: pay.health().healthy ? "ok" : "degraded",
          version: pkg.version,
          facilitator: pay.health(),
        },
      ];
    case "/.well-known/x402":
    case "/.well-known/x402.json":
      return [
        {
          x402Version: 2,
          versions: [1, 2],
          payTo: pay.payTo,
          asset,
          basePayTo: pay.basePayTo,
          baseAsset,
          decimals: 6,
          networks: pay.networks(),
          resources: routes.map(({ bazaar, ...r }) => ({
            ...r,
            x402Version: 2,
            resource: base + r.path,
            type: "http",
            priceUSD: Number(r.amount) / 1e6,
            accepts: pay.accepts(r, 2, base + r.path),
            legacyAccepts: pay.accepts(r, 1, base + r.path),
            extensions: { bazaar },
          })),
        },
      ];
    case "/openapi.json":
      return [openapi(base, pay)];
    case "/robots.txt":
      return [
        "User-agent: *\nAllow: /\nSitemap: " + base + "/sitemap.xml\n",
        "text/plain",
      ];
    case "/sitemap.xml":
      return [
        '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>' +
          base +
          "/</loc></url><url><loc>" +
          base +
          "/calmdesk/</loc></url></urlset>",
        "application/xml",
      ];
  }
}
