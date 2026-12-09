// Web search backends behind one interface:
//   search(query, { preferDomains, maxResults }) -> [{ title, url, snippet }]
// Order comes from RESEARCH_SEARCH_PROVIDERS (default "tavily,gemini"); a backend
// without a key is skipped, and a failing backend falls through to the next.

import { GoogleGenAI } from "@google/genai";

export function createTavilySearch({ apiKey, fetchImpl = fetch }) {
  return {
    name: "tavily",
    async search(query, { preferDomains = [], restrictDomains = [], maxResults = 6, signal } = {}) {
      const restrict = restrictDomains.length > 0;
      const domains = (restrict ? restrictDomains : preferDomains).slice(0, 50);
      // No `country` boost: in testing it pushed Tavily's own company pages above insurers' sites.
      const body = { query, search_depth: "basic", max_results: maxResults };
      // Tavily rejects include_domains_mode without a non-empty include_domains.
      if (domains.length) Object.assign(body, { include_domains: domains, include_domains_mode: restrict ? "restrict" : "prefer" });
      const res = await fetchImpl("https://api.tavily.com/search", {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        const err = new Error(`Tavily HTTP ${res.status} ${detail.slice(0, 200)}`);
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      // Tavily snippets are verbatim page text, so findings may cite them (`quotable`).
      return (data.results ?? []).map((r) => ({ title: r.title ?? "", url: r.url, snippet: String(r.content ?? "").slice(0, 800), quotable: true }));
    },
  };
}

/**
 * Uses Gemini's Google Search grounding as a search engine: the sources it grounds on
 * become the results. URLs are Google redirect links; fetchPage follows them to the real page.
 */
export function createGeminiSearch({ apiKey, model, client }) {
  const ai = client ?? new GoogleGenAI({ apiKey });
  return {
    name: "gemini_search",
    async search(query, { preferDomains = [], restrictDomains = [], maxResults = 6, signal } = {}) {
      const prefer = restrictDomains.length
        ? ` Only use pages on: ${restrictDomains.join(", ")}.`
        : preferDomains.length
          ? ` Prefer official sources such as: ${preferDomains.join(", ")}.`
          : "";
      const res = await ai.models.generateContent({
        model,
        contents: `Search the web for: ${query}.${prefer} Briefly list the most relevant pages and what each one contains.`,
        config: { tools: [{ googleSearch: {} }], temperature: 0, abortSignal: signal },
      });
      const cand = res.candidates?.[0];
      const summary = (cand?.content?.parts ?? []).filter((p) => p.text && !p.thought).map((p) => p.text).join("").slice(0, 600);
      const chunks = cand?.groundingMetadata?.groundingChunks ?? [];
      const seen = new Set();
      const results = [];
      for (const c of chunks) {
        const uri = c.web?.uri;
        if (!uri || seen.has(uri)) continue;
        seen.add(uri);
        // For Gemini API grounding, `title` is usually the source domain.
        // The summary is model-written, not page text, so it is never quotable as evidence.
        results.push({ title: c.web.title ?? "", url: uri, snippet: results.length === 0 ? summary : "", quotable: false });
        if (results.length >= maxResults) break;
      }
      return results;
    },
  };
}

export function createSearchFromEnv(env = process.env) {
  const order = (env.RESEARCH_SEARCH_PROVIDERS || "tavily,gemini").split(",").map((s) => s.trim());
  const backends = [];
  for (const name of order) {
    if (name === "tavily" && env.TAVILY_API_KEY) backends.push(createTavilySearch({ apiKey: env.TAVILY_API_KEY }));
    if (name === "gemini" && env.GEMINI_API_KEY)
      backends.push(createGeminiSearch({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || "gemini-3.5-flash" }));
  }
  if (!backends.length) throw new Error("No web search provider configured. Set TAVILY_API_KEY and/or GEMINI_API_KEY.");
  return createSearchChain(backends);
}

export function createSearchChain(backends, { timeoutMs = 30000 } = {}) {
  return {
    name: backends.map((b) => b.name).join(">"),
    async search(query, opts = {}) {
      const failures = [];
      for (const b of backends) {
        try {
          const timeout = AbortSignal.timeout(timeoutMs);
          const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
          const results = await b.search(query, { ...opts, signal });
          return { provider: b.name, results };
        } catch (err) {
          if (opts?.signal?.aborted) throw err;
          failures.push(`${b.name}: ${String(err.message).slice(0, 160)}`);
        }
      }
      throw new Error(`All search providers failed — ${failures.join(" | ")}`);
    },
  };
}
