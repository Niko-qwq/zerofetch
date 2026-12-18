import { Parser } from "htmlparser2";
import { fetchPage, Failure } from "./ssrf.mjs";

const compact = (s) => s.replace(/\s+/g, " ").trim();
const text = (n) => (typeof n === "string" ? n : n.children.map(text).join(""));
const clean = (n) => compact(text(n));
const skip =
  /^(script|style|noscript|template|nav|footer|aside|svg|iframe|canvas|dialog|form|button|select|video|audio|object)$/;
const noise =
  /(^|[\s_-])(ads?|advert(isement)?s?|banner|sidebar|cookie|consent|popup|modal|newsletter|social|share|comments?|related|menu|breadcrumb|pagination|sponsored|navigation|complementary|contentinfo|dialog|paywall)([\s_-]|$)/i;
function parse(html) {
  const root = { name: "root", children: [], attrs: {} },
    stack = [root],
    nodes = [];
  let ignored = 0,
    count = 0;
  new Parser({
    onopentag(name, attrs) {
      if (++count > 100000 || stack.length > 128 || ignored > 128)
        throw new Failure(413, "HTML too complex");
      if (
        ignored ||
        skip.test(name) ||
        Object.hasOwn(attrs, "hidden") ||
        attrs["aria-hidden"] === "true" ||
        noise.test([attrs.class, attrs.id, attrs.role].join(" ")) ||
        /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attrs.style)
      ) {
        ignored++;
        return;
      }
      const n = { name, attrs, children: [] };
      stack.at(-1).children.push(n);
      stack.push(n);
      nodes.push(n);
    },
    onclosetag() {
      if (ignored) ignored--;
      else stack.pop();
    },
    ontext(s) {
      if (!ignored) stack.at(-1).children.push(s);
    },
  }).end(html);
  // Score bottom-up so nested containers don't repeatedly scan their descendants.
  let best = root,
    score = 0;
  for (const n of nodes.reverse()) {
    n.size = 0;
    n.links = 0;
    n.paragraphs = +(n.name === "p");
    for (const c of n.children) {
      if (typeof c === "string") n.size += c.trim().length;
      else {
        n.size += c.size;
        n.links += c.links;
        n.paragraphs += c.paragraphs;
      }
    }
    if (n.name === "a") n.links = n.size;
    const semantic =
      n.name === "article"
        ? 4
        : n.name === "main" || n.attrs.role === "main"
          ? 3
          : 0;
    if (!semantic && !/^(body|div|section)$/.test(n.name)) continue;
    const rank =
      (n.size - n.links * 0.8 + n.paragraphs * 60) * (semantic || 1) +
      (semantic ? 200 : 0);
    if (rank >= score && n.size) {
      best = n;
      score = rank;
    }
  }
  return { best, nodes: nodes.reverse() };
}
function absolute(value, url) {
  const u = value && URL.parse(value, url);
  return u &&
    ["http:", "https:"].includes(u.protocol) &&
    !u.username &&
    !u.password
    ? u.href
    : null;
}
const block = (s) => (s ? "\n\n" + s + "\n\n" : "");
function fence(s, min) {
  let length = min;
  for (const run of s.matchAll(/\x60+/g))
    length = Math.max(length, run[0].length + 1);
  return "\x60".repeat(length);
}
export function convert({
  html,
  url,
  bytes = Buffer.byteLength(html),
  plain = false,
}) {
  const headings = [],
    tables = [],
    links = new Set(),
    meta = new Map();
  let title = null,
    canonicalUrl = url,
    language = null,
    markdown = html.trim(),
    linkBytes = 0;
  if (!plain) {
    const { best, nodes } = parse(html);
    for (const { name, attrs: a } of nodes) {
      if (name === "meta" && a.content)
        meta.set(
          (a.property || a.name || a.itemprop || "").toLowerCase(),
          compact(a.content),
        );
      if (name === "link" && /\bcanonical\b/i.test(a.rel))
        canonicalUrl = absolute(a.href, url) || url;
      if (name === "html") language = a.lang || null;
      if (name === "time" && a.datetime && !meta.has("date"))
        meta.set("date", a.datetime);
    }
    const base =
      absolute(nodes.find((n) => n.name === "base")?.attrs.href, url) || url;
    const first = (name) => nodes.find((n) => n.name === name);
    title =
      meta.get("og:title") ||
      clean(first("title") || first("h1") || "") ||
      null;
    let work = 0;
    function render(n, depth = 0) {
      const output = format(n, depth);
      if ((work += output.length) > 64000000 || output.length > 12000000)
        throw new Failure(413, "Output too complex");
      return output;
    }
    function format(n, depth) {
      if (typeof n === "string")
        return n.replace(/\s+/g, " ").replace(/[\\*_\x60[\]<>]/g, "\\$&");
      const { name, attrs: a, children } = n;
      if (/^(head|title|meta|link)$/.test(name)) return "";
      if (name === "br") return "\n";
      if (name === "hr") return block("---");
      if (name === "pre") {
        const s = text(n)
            .replace(/^\n|\n$/g, "")
            .replace(/\n/g, "\0\n"),
          ticks = fence(s, 3);
        const lang =
          /language-([\w+-]+)/.exec(
            children.find((c) => c.name === "code")?.attrs.class || a.class,
          )?.[1] || "";
        return block(ticks + lang + "\n" + s + "\n" + ticks);
      }
      if (name === "code") {
        const s = text(n),
          ticks = fence(s, 1),
          pad = /^\x60|\x60$/.test(s) ? " " : "";
        return ticks + pad + s + pad + ticks;
      }
      if (name === "ul" || name === "ol") {
        let i = parseInt(a.start, 10) || 1;
        const items = children
          .filter((c) => c.name === "li")
          .map((li) => {
            const prefix = name === "ol" ? i++ + ". " : "- ";
            return (
              prefix +
              li.children
                .map((c) => render(c, depth + 1))
                .join("")
                .trim()
                .replace(/\n/g, "\n" + " ".repeat(prefix.length))
            );
          });
        return depth ? "\n" + items.join("\n") : block(items.join("\n"));
      }
      if (name === "table") {
        const rows = [],
          formatted = [];
        function visit(r) {
          if (r.name === "tr") {
            const cells = r.children.filter((c) =>
              ["th", "td"].includes(c.name),
            );
            rows.push(cells.map(clean));
            formatted.push(cells.map((c) => compact(render(c, depth))));
          } else if (r.children && r.name !== "table")
            r.children.forEach(visit);
        }
        children.forEach(visit);
        if (!rows.length) return "";
        tables.push(rows);
        const cols = rows.reduce((m, r) => Math.max(m, r.length), 0);
        if (!cols) return "";
        if (cols * rows.length > 100000)
          throw new Failure(413, "Table too complex");
        const row = (r) =>
          "| " +
          Array.from({ length: cols }, (_, i) =>
            (r[i] || "").replace(/\|/g, "\\|"),
          ).join(" | ") +
          " |";
        return block(
          [
            row(formatted[0]),
            row(Array(cols).fill("---")),
            ...formatted.slice(1).map(row),
          ].join("\n"),
        );
      }
      const raw = children.map((c) => render(c, depth)).join(""),
        s = raw.trim();
      if (!s) return "";
      if (/^h[1-6]$/.test(name)) {
        const level = +name[1];
        headings.push({ level, text: clean(n) });
        return block("#".repeat(level) + " " + compact(s));
      }
      if (name === "a") {
        const href = absolute(a.href, base);
        if (!href || a.href.startsWith("#")) return s;
        if ((linkBytes += href.length) > 5242880)
          throw new Failure(413, "Links too large");
        links.add(href);
        return (
          "[" +
          s +
          "](" +
          href.replace(/\(/g, "%28").replace(/\)/g, "%29") +
          ")"
        );
      }
      if (name === "strong" || name === "b") return "**" + s + "**";
      if (name === "em" || name === "i") return "*" + s + "*";
      if (name === "blockquote") {
        if (s.length > 1000000) throw new Failure(413, "Quotation too large");
        return block(s.replace(/^/gm, "> "));
      }
      if (
        /^(p|section|div|article|main|header|figure|figcaption|dl|dt|dd)$/.test(
          name,
        )
      )
        return block(s);
      return raw;
    }
    markdown = render(best)
      .trim()
      .replace(/\n(?:[ \t]*\n){2,}/g, "\n\n")
      .replaceAll("\0", "");
  }
  const markdownBytes = Buffer.byteLength(markdown),
    estimatedRawTokens = Math.ceil(bytes / 4),
    estimatedMarkdownTokens = Math.ceil(markdownBytes / 4),
    tokensSaved = Math.max(0, estimatedRawTokens - estimatedMarkdownTokens);
  let wordCount = 0;
  for (const _ of markdown.matchAll(
    /\p{Script=Han}|[[\p{L}\p{N}]&&[^\p{Script=Han}]]+/gv,
  ))
    wordCount++;
  return {
    url,
    markdown,
    title,
    description: meta.get("description") || meta.get("og:description") || null,
    author: meta.get("author") || meta.get("article:author") || null,
    publishedAt:
      meta.get("article:published_time") ||
      meta.get("datepublished") ||
      meta.get("date") ||
      null,
    canonicalUrl,
    language,
    wordCount,
    rawHtmlBytes: bytes,
    markdownBytes,
    estimatedRawTokens,
    estimatedMarkdownTokens,
    tokensSaved,
    savingsPct: estimatedRawTokens
      ? Math.round((tokensSaved * 10000) / estimatedRawTokens) / 100
      : 0,
    outboundLinks: [...links].slice(0, 50),
    links: [...links],
    headings,
    tables,
  };
}
export async function extract(url) {
  return convert(await fetchPage(url));
}
