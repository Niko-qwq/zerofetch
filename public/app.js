const form = document.getElementById("extract-form");
const urlInput = document.getElementById("url-input");
const submitBtn = document.getElementById("submit-btn");
const errorBanner = document.getElementById("error-banner");

const healthDot = document.getElementById("health-dot");
const healthLabel = document.getElementById("health-label");
const specPayTo = document.getElementById("spec-payto");

const metricRaw = document.getElementById("metric-raw");
const metricRawSub = document.getElementById("metric-raw-sub");
const metricMd = document.getElementById("metric-md");
const metricMdSub = document.getElementById("metric-md-sub");
const metricSaved = document.getElementById("metric-saved");
const metricSavedSub = document.getElementById("metric-saved-sub");
const metricStruct = document.getElementById("metric-struct");
const metricStructSub = document.getElementById("metric-struct-sub");

const metaBar = document.getElementById("meta-bar");
const metaTitle = document.getElementById("meta-title");
const metaDetails = document.getElementById("meta-details");
const outputMarkdown = document.getElementById("output-markdown");
const outputJson = document.getElementById("output-json");
const outputHeadings = document.getElementById("output-headings");
const outputLinks = document.getElementById("output-links");

const copyBtn = document.getElementById("copy-btn");
const downloadBtn = document.getElementById("download-btn");
const tabs = [...document.querySelectorAll(".tab")];
const panels = {
  markdown: document.getElementById("panel-markdown"),
  outline: document.getElementById("panel-outline"),
  json: document.getElementById("panel-json"),
};

let activeTab = "markdown";
let lastResult = null;

const fmtNum = (n) => (typeof n === "number" ? n.toLocaleString("en-US") : "—");
const fmtBytes = (n) => {
  if (typeof n !== "number") return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
};

function setError(message) {
  if (!message) {
    errorBanner.hidden = true;
    errorBanner.textContent = "";
    return;
  }
  errorBanner.hidden = false;
  errorBanner.textContent = message;
}

function setTab(name) {
  activeTab = name;
  for (const btn of tabs) {
    const selected = btn.dataset.tab === name;
    btn.classList.toggle("is-active", selected);
    btn.setAttribute("aria-selected", String(selected));
  }
  for (const [key, panel] of Object.entries(panels)) {
    panel.hidden = key !== name;
  }
}

function renderList(el, items, emptyText, formatItem) {
  el.replaceChildren();
  if (!Array.isArray(items) || items.length === 0) {
    const li = document.createElement("li");
    li.textContent = emptyText;
    el.appendChild(li);
    return;
  }
  for (const item of items) {
    const li = document.createElement("li");
    li.textContent = formatItem(item);
    el.appendChild(li);
  }
}

function renderResult(data) {
  lastResult = data;
  metricRaw.textContent = fmtBytes(data.rawHtmlBytes);
  metricRawSub.textContent = `~${fmtNum(data.estimatedRawTokens)} tokens`;

  metricMd.textContent = fmtBytes(data.markdownBytes);
  metricMdSub.textContent = `~${fmtNum(data.estimatedMarkdownTokens)} tokens`;

  const pct = typeof data.savingsPct === "number" ? `${data.savingsPct.toFixed(1)}%` : "—";
  metricSaved.textContent = pct;
  metricSavedSub.textContent = `~${fmtNum(data.tokensSaved)} tokens saved`;

  const headingCount = Array.isArray(data.headings) ? data.headings.length : 0;
  const linkCount = Array.isArray(data.outboundLinks) ? data.outboundLinks.length : 0;
  metricStruct.textContent = `${fmtNum(data.wordCount)} w`;
  metricStructSub.textContent = `${headingCount} headings · ${linkCount} links`;

  metaBar.hidden = false;
  metaTitle.textContent = data.title || data.url || "Untitled document";
  const parts = [];
  if (data.language) parts.push(`lang=${data.language}`);
  if (data.author) parts.push(`by ${data.author}`);
  if (data.publishedAt) parts.push(data.publishedAt);
  if (data.canonicalUrl) parts.push(data.canonicalUrl);
  metaDetails.textContent = parts.join(" · ");

  outputMarkdown.textContent = data.markdown || "(Empty markdown output)";
  outputJson.textContent = JSON.stringify(data, null, 2);

  renderList(
    outputHeadings,
    data.headings,
    "No headings detected.",
    (h) => `H${h.level || "?"} · ${h.text || ""}`,
  );
  renderList(
    outputLinks,
    data.outboundLinks,
    "No outbound links detected.",
    (link) => (typeof link === "string" ? link : link.href || link.url || JSON.stringify(link)),
  );

  copyBtn.disabled = false;
  downloadBtn.disabled = false;
}

async function runExtract(rawUrl) {
  const url = rawUrl.trim();
  if (!url) {
    setError("Enter a valid public http:// or https:// URL.");
    return;
  }
  setError("");
  submitBtn.disabled = true;
  submitBtn.textContent = "Extracting…";
  try {
    const res = await fetch("/api/try", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(payload.error || `Request failed (HTTP ${res.status})`);
    }
    renderResult(payload);
  } catch (err) {
    setError(err instanceof Error ? err.message : "Extraction failed.");
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "Extract Markdown";
  }
}

async function checkHealth() {
  try {
    const res = await fetch("/api/health");
    const data = await res.json();
    const ready = data.status === "ok" && Boolean(data.facilitator?.healthy);
    healthDot.classList.toggle("is-ready", ready);
    healthDot.classList.toggle("is-warn", !ready);
    healthLabel.textContent = ready
      ? "Solana Mainnet x402 Live · PayAI Facilitator Ready"
      : "Extractor Online · Facilitator Warming Up";
  } catch {
    healthDot.classList.add("is-warn");
    healthLabel.textContent = "Health status unavailable";
  }
}

for (const btn of tabs) {
  btn.addEventListener("click", () => setTab(btn.dataset.tab));
}

for (const chip of document.querySelectorAll("[data-sample]")) {
  chip.addEventListener("click", () => {
    urlInput.value = chip.dataset.sample;
    runExtract(urlInput.value);
  });
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  runExtract(urlInput.value);
});

copyBtn.addEventListener("click", async () => {
  if (!lastResult) return;
  const text = activeTab === "json" ? JSON.stringify(lastResult, null, 2) : (lastResult.markdown || "");
  try {
    await navigator.clipboard.writeText(text);
    const prev = copyBtn.textContent;
    copyBtn.textContent = "Copied";
    setTimeout(() => {
      copyBtn.textContent = prev;
    }, 1400);
  } catch {
    setError("Clipboard copy blocked by browser.");
  }
});

downloadBtn.addEventListener("click", () => {
  if (!lastResult) return;
  const slug = (lastResult.title || "zerofetch")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || "zerofetch";
  const blob = new Blob([lastResult.markdown || ""], { type: "text/markdown;charset=utf-8" });
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = `${slug}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(href);
});

for (const btn of document.querySelectorAll("[data-copy-target]")) {
  btn.addEventListener("click", async () => {
    const target = document.getElementById(btn.dataset.copyTarget);
    if (!target) return;
    try {
      await navigator.clipboard.writeText(target.textContent);
      const prev = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1200);
    } catch {
      /* ignore */
    }
  });
}

checkHealth();
