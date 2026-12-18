import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { fetchPage, publicIP, MAX_BYTES, target } from "../src/ssrf.mjs";
import { convert } from "../src/extractor.mjs";

const url = "https://example.org/article";
const lookup = async () => ["93.184.216.34", "2606:4700:4700::1111"];
const response = (headers = {}, chunks = [], statusCode = 200) =>
  Object.assign(Readable.from(chunks), {
    headers: { "content-type": "text/html", ...headers },
    statusCode,
  });
test("reserved and private IPs, alternate spellings, local URLs", () => {
  for (const ip of [
    "0.0.0.1",
    "127.255.255.255",
    "10.0.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.127.0.1",
    "192.0.2.1",
    "198.19.0.1",
    "203.0.113.2",
    "224.1.2.3",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::1",
    "fd00::2",
    "fe80::2",
    "ff02::1",
    "::ffff:8.8.8.8",
    "::ffff:127.0.0.1",
    "64:ff9b::1",
    "2001:db8::1",
    "2002::1",
    "3fff::1",
    "bad",
  ])
    assert.equal(publicIP(ip), false, ip);
  for (const s of [
    "http://2130706433",
    "http://0x7f000001",
    "http://0177.1",
    "http://[::ffff:7f00:1]",
    "file:///etc/hosts",
    "ftp://example.org",
    "https://localhost.",
    "http://u:p@example.org",
  ])
    assert.throws(() => target(s));
});
test("mixed A/AAAA rejected before request, connection pinned", async () => {
  for (const ip of ["10.0.0.1", "::1", "::ffff:192.168.1.1"])
    await assert.rejects(
      fetchPage(url, {
        lookup: async () => [...(await lookup()), ip],
        request: assert.fail,
      }),
      { status: 403 },
    );
  let pinned;
  const result = await fetchPage(url, {
    lookup,
    request: (_, o) => {
      assert.equal(o.agent, false);
      o.lookup("example.org", {}, (err, ip) => (pinned = ip));
      return response({}, [Buffer.from("ok")]);
    },
  });
  assert.equal(result.html, "ok");
  assert.equal(pinned, "93.184.216.34");
});
test("each redirect revalidated and capped at five", async () => {
  for (const location of [
    "http://[::1]/",
    "//169.254.169.254/latest",
    "/relative",
  ]) {
    let calls = 0;
    await assert.rejects(
      fetchPage(url, {
        lookup: () => (++calls === 1 ? lookup() : ["192.168.0.1"]),
        request: () => response({ location }, [], 302),
      }),
      { status: 403 },
    );
  }
  let count = 0;
  await assert.rejects(
    fetchPage(url, {
      lookup,
      request: () => response({ location: "/" + ++count }, [], 301),
    }),
    /Too many/,
  );
  assert.equal(count, 6);
});
test("size, format, binary sniffing and timeout", async () => {
  for (const [headers, chunks, status] of [
    [{ "content-type": "image/png" }, [], 415],
    [{ "content-type": "application/pdf" }, [], 415],
    [{ "content-encoding": "gzip" }, [], 415],
    [{}, [Buffer.from([0])], 415],
    [{ "content-length": MAX_BYTES + 1 }, [], 413],
    [{}, [Buffer.alloc(MAX_BYTES, 65), Buffer.from("x")], 413],
  ]) {
    await assert.rejects(
      fetchPage(url, { lookup, request: () => response(headers, chunks) }),
      { status },
    );
  }
  await assert.rejects(
    fetchPage(url, {
      timeout: 2,
      lookup: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return lookup();
      },
    }),
    { status: 504 },
  );
});
test("article conversion, accounting and metadata", () => {
  const html =
    '<html lang="zh"><head><title>A &amp; B</title><meta name="description" content="Summary"><meta name="author" content="Ada"><meta property="article:published_time" content="2026"><link rel="canonical" href="/story"></head><body><nav>noise</nav><article><h1>测试</h1><p>Hello <strong>World</strong> <em>today</em> <code>x</code> <a href="../more">read</a></p><ul><li>A<ul><li>B</li></ul></li><li>C</li></ul><table><tr><th>Title</th><th>Price</th></tr><tr><td>Book</td><td>3</td></tr></table><blockquote>Quote</blockquote><pre><code class="language-js">let a = 1;\n  a++</code></pre><a href="/more">again</a><a href="javascript:alert(1)">safe</a><aside>noise</aside><div class="popup">noise</div><svg>noise</svg><script>noise</script><footer>noise</footer></article></body></html>';
  const r = convert({ html, url });
  for (const part of [
    "# 测试",
    "Hello **World** *today* \x60x\x60",
    "[read](https://example.org/more)",
    "- A\n  - B\n- C",
    "| Title | Price |\n| --- | --- |",
    "> Quote",
    "\x60\x60\x60js\nlet a = 1;\n  a++\n\x60\x60\x60",
  ])
    assert.ok(r.markdown.includes(part), r.markdown);
  assert.doesNotMatch(r.markdown, /noise|javascript:|\n\n\n/);
  assert.deepEqual(
    [
      r.title,
      r.description,
      r.author,
      r.publishedAt,
      r.language,
      r.canonicalUrl,
    ],
    ["A & B", "Summary", "Ada", "2026", "zh", "https://example.org/story"],
  );
  assert.deepEqual(r.outboundLinks, ["https://example.org/more"]);
  assert.deepEqual(r.headings, [{ level: 1, text: "测试" }]);
  assert.deepEqual(r.tables, [
    [
      ["Title", "Price"],
      ["Book", "3"],
    ],
  ]);
  assert.equal(r.rawHtmlBytes, Buffer.byteLength(html));
  assert.equal(r.markdownBytes, Buffer.byteLength(r.markdown));
  assert.equal(
    r.tokensSaved,
    Math.ceil(r.rawHtmlBytes / 4) - Math.ceil(r.markdownBytes / 4),
  );
  assert.equal(
    r.savingsPct,
    Math.round((r.tokensSaved * 10000) / r.estimatedRawTokens) / 100,
  );
});
test("code whitespace and linked table cells", () => {
  const r = convert({
    url,
    html: '<main><pre>x\n\n\ny</pre><table><tr><td><a href="/path">link</a></td></tr></table></main>',
  });
  assert.ok(r.markdown.includes("x\n\n\ny"));
  assert.deepEqual(r.links, ["https://example.org/path"]);
  assert.deepEqual(r.tables, [[["link"]]]);
});
test("main content, link limits and bounded nesting", () => {
  const r = convert({
    url,
    html:
      "<div>unrelated</div><main>" +
      Array.from(
        { length: 55 },
        (_, i) => '<a href="/' + i + '">read</a>',
      ).join(" ") +
      "</main>",
  });
  assert.equal(r.links.length, 55);
  assert.equal(r.outboundLinks.length, 50);
  assert.doesNotMatch(r.markdown, /unrelated/);
  assert.throws(() => convert({ url, html: "<div>".repeat(150) }), /complex/);
});
