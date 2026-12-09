// Fetches a public web page or PDF and returns plain text for the agent.
// The URL comes from the LLM, so this is an SSRF boundary: only http(s) on default
// ports, no credentials, and every hop (including redirects) must resolve to a
// public IP. (DNS-rebinding between the check and the connect is not covered —
// acceptable for the hackathon build, revisit in NFR-SEC hardening.)

import dns from "node:dns/promises";
import net from "node:net";
import { extractText, getDocumentProxy } from "unpdf";

const USER_AGENT = "RuralCareBot/0.1 (+policy-terms research for a non-profit; contact: Prashanti Balamandira Trust)";
const DEFAULTS = { timeoutMs: 15000, maxBytes: 8 * 1024 * 1024, maxRedirects: 5, maxChars: 200_000 };

export class FetchError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || /^fe[89ab]/.test(v) || v.startsWith("ff");
  }
  return true;
}

export async function assertPublicUrl(rawUrl, { lookup = dns.lookup } = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new FetchError("Not a valid URL.", "bad_url");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new FetchError("Only http(s) URLs are allowed.", "bad_url");
  if (url.username || url.password) throw new FetchError("URLs with credentials are not allowed.", "bad_url");
  if (url.port && url.port !== "80" && url.port !== "443") throw new FetchError("Non-standard ports are not allowed.", "bad_url");

  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (!addresses.length) throw new FetchError(`Could not resolve ${host}.`, "dns");
  if (addresses.some((a) => isPrivateAddress(a.address))) throw new FetchError("URL points to a private network address.", "blocked");
  return url;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", hellip: "…", rupee: "₹" };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function htmlToText(html) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const body = html
    .replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr|table|ul|ol|header|footer|blockquote)>/gi, "\n")
    .replace(/<(td|th)[^>]*>/gi, " | ")
    .replace(/<[^>]+>/g, " ");
  const text = decodeEntities(body)
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title: titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "", text };
}

const LINK_HINT = /wording|brochure|prospectus|customer information|\bcis\b|claim|download|policy|benefit|exclusion|network|hospital|guideline|faq|terms/i;

/** Links worth following: PDFs and pages whose text/href matches `hint` (default: plan documents). */
export function extractLinks(html, baseUrl, limit = 25, hint = LINK_HINT) {
  const out = [];
  const seen = new Set();
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let href;
    try {
      href = new URL(decodeEntities(m[1]), baseUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:/i.test(href) || seen.has(href)) continue;
    const text = decodeEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim().slice(0, 120);
    const isPdf = /\.pdf(\?|$)/i.test(href);
    if (!isPdf && !hint.test(text) && !hint.test(href)) continue;
    seen.add(href);
    out.push({ url: href, text, pdf: isPdf });
  }
  // PDFs first: policy wordings and brochures are usually PDFs.
  return out.sort((a, b) => Number(b.pdf) - Number(a.pdf)).slice(0, limit);
}

async function readLimited(res, maxBytes) {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new FetchError(`Document is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`, "too_large");
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return buf;
}

export async function fetchPage(rawUrl, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  const onAbort = () => controller.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    let current = rawUrl;
    let res;
    for (let hop = 0; ; hop++) {
      const url = await assertPublicUrl(current, opts);
      res = await fetch(url, {
        redirect: "manual",
        signal: controller.signal,
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/pdf,text/plain;q=0.9,*/*;q=0.5", "accept-language": "en-IN,en;q=0.9" },
      });
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        if (hop >= opts.maxRedirects) throw new FetchError("Too many redirects.", "redirects");
        await res.body?.cancel();
        current = new URL(location, url).toString();
        continue;
      }
      current = url.toString();
      break;
    }
    if (!res.ok) throw new FetchError(`HTTP ${res.status} from ${new URL(current).hostname}.`, "http");

    const bytes = await readLimited(res, opts.maxBytes);
    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const isPdf = contentType.includes("pdf") || (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46); // %PDF

    if (isPdf) {
      const pdf = await getDocumentProxy(bytes);
      const { totalPages, text } = await extractText(pdf, { mergePages: true });
      const clean = text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
      if (!clean) throw new FetchError("PDF has no text layer (scanned). It needs OCR.", "no_text");
      return { url: current, title: decodeURIComponent(new URL(current).pathname.split("/").pop() || "document.pdf"), contentType: "application/pdf", pages: totalPages, text: clean.slice(0, opts.maxChars), links: [] };
    }

    const raw = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (contentType.includes("html") || /^\s*<(!doctype|html)/i.test(raw)) {
      const { title, text } = htmlToText(raw);
      return {
        url: current,
        title,
        contentType: "text/html",
        text: text.slice(0, opts.maxChars),
        links: extractLinks(raw, current),
        allLinks: extractLinks(raw, current, 400, /./), // used to find login / download-policy pages
      };
    }
    if (contentType.startsWith("text/") || contentType.includes("json") || !contentType) {
      return { url: current, title: "", contentType: contentType || "text/plain", text: raw.slice(0, opts.maxChars), links: [] };
    }
    throw new FetchError(`Unsupported content type: ${contentType}.`, "type");
  } catch (err) {
    if (err instanceof FetchError) throw err;
    if (err.name === "AbortError") throw new FetchError("Timed out fetching the page.", "timeout");
    throw new FetchError(`Fetch failed: ${err.cause?.code ?? err.cause?.message ?? err.message}`, "network");
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Pick the most relevant ~maxChars of a long document for the agent, keeping document order.
 * Scores ~1500-char chunks by overlap with the focus words plus common insurance terms.
 */
export function selectExcerpt(text, focus = "", maxChars = 9000) {
  if (text.length <= maxChars) return { excerpt: text, truncated: false };
  const baseTerms = ["cover", "exclu", "waiting", "co-pay", "copay", "room rent", "sum insured", "claim", "document", "cashless", "reimburse", "hospitali", "helpline", "toll free", "grace", "deductible", "icu", "network"];
  const focusTerms = String(focus).toLowerCase().split(/[^a-z0-9-]+/).filter((w) => w.length > 2);
  const paras = text.split(/\n{2,}/);
  const chunks = [];
  let buf = "";
  for (const p of paras) {
    if (buf && buf.length + p.length > 1500) {
      chunks.push(buf);
      buf = "";
    }
    buf += (buf ? "\n\n" : "") + p;
  }
  if (buf) chunks.push(buf);
  // A single huge paragraph (common in PDFs): hard-split it.
  const pieces = chunks.flatMap((c) => (c.length > 3000 ? c.match(/[\s\S]{1,1500}/g) : [c]));

  const scored = pieces.map((c, i) => {
    const lower = c.toLowerCase();
    let score = 0;
    for (const t of focusTerms) score += 3 * (lower.split(t).length - 1);
    for (const t of baseTerms) score += lower.split(t).length - 1;
    if (i === 0) score += 2; // headers / plan name usually come first
    return { i, c, score };
  });
  const picked = [];
  let used = 0;
  for (const s of [...scored].sort((a, b) => b.score - a.score)) {
    if (used + s.c.length > maxChars) continue;
    picked.push(s);
    used += s.c.length;
  }
  picked.sort((a, b) => a.i - b.i);
  return { excerpt: picked.map((p) => p.c).join("\n[…]\n"), truncated: true };
}
