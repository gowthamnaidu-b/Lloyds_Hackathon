// Tool-calling LLM adapters with a provider-neutral transcript, so the agent loop does
// not care which model answers. When Track B's AI gateway (src/ai/gateway.js) exists,
// createLLMFromEnv can delegate to it; the agent only needs `complete()`.
//
// Neutral transcript entries:
//   { role: "user", text }
//   { role: "assistant", text, toolCalls: [{ id, name, args }], raw }   raw = provider-native content
//   { role: "tool", results: [{ id, name, output }] }
// Tools: [{ name, description, parameters /* JSON Schema */ }]

import { GoogleGenAI } from "@google/genai";
import Groq from "groq-sdk";

// 413 = request too large for this provider's free tier: move on to the next provider,
// but retrying the same request is pointless (see NO_SAME_PROVIDER_RETRY).
const RETRYABLE = new Set([408, 413, 429, 500, 502, 503, 504]);
const NO_SAME_PROVIDER_RETRY = new Set([413]);
const GROQ_MAX_TOOL_OUTPUT_CHARS = 2500; // Groq free tier has a small per-request token limit

export class AllProvidersBusyError extends Error {
  constructor(cause) {
    super("All AI providers are busy or out of free quota. Please retry in a minute.");
    this.code = "ai_busy";
    this.cause = cause;
  }
}

export function isRetryable(err) {
  if (!err) return false;
  if (RETRYABLE.has(err.status)) return true;
  return /ECONNRESET|ETIMEDOUT|fetch failed|network|quota|rate.?limit|overloaded|unavailable/i.test(err.message ?? "");
}

export function createGeminiLLM({ apiKey, model, client }) {
  const ai = client ?? new GoogleGenAI({ apiKey });

  const toContents = (messages) =>
    messages.map((m) => {
      if (m.role === "user") return { role: "user", parts: [{ text: m.text }] };
      if (m.role === "tool")
        return {
          role: "user",
          parts: m.results.map((r) => ({ functionResponse: { id: r.id, name: r.name, response: { output: r.output } } })),
        };
      // Replay Gemini's own content verbatim: it carries thought signatures that
      // function calling needs on the next turn.
      if (m.raw?.gemini) return m.raw.gemini;
      const parts = [];
      if (m.text) parts.push({ text: m.text });
      for (const c of m.toolCalls ?? []) parts.push({ functionCall: { name: c.name, args: c.args } });
      return { role: "model", parts };
    });

  return {
    name: "gemini",
    model,
    async complete({ system, messages, tools, signal }) {
      const res = await ai.models.generateContent({
        model,
        contents: toContents(messages),
        config: {
          systemInstruction: system,
          temperature: 0.2,
          abortSignal: signal,
          tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }],
        },
      });
      const content = res.candidates?.[0]?.content ?? { role: "model", parts: [] };
      const parts = content.parts ?? [];
      const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("");
      const toolCalls = parts
        .filter((p) => p.functionCall)
        .map((p, i) => ({ id: p.functionCall.id ?? `call_${Date.now()}_${i}`, name: p.functionCall.name, args: p.functionCall.args ?? {} }));
      return { text, toolCalls, raw: { gemini: content }, usage: res.usageMetadata };
    },
  };
}

export function createGroqLLM({ apiKey, model, client }) {
  const groq = client ?? new Groq({ apiKey });

  const toMessages = (system, messages) => {
    const out = [{ role: "system", content: system }];
    for (const m of messages) {
      if (m.role === "user") out.push({ role: "user", content: m.text });
      else if (m.role === "assistant") {
        const msg = { role: "assistant", content: m.text || "" };
        if (m.toolCalls?.length)
          msg.tool_calls = m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } }));
        out.push(msg);
      } else if (m.role === "tool") {
        for (const r of m.results) {
          // Cap the whole tool result (page text, search snippets, links) to fit Groq's request limit.
          let content = JSON.stringify(r.output);
          if (content.length > GROQ_MAX_TOOL_OUTPUT_CHARS)
            content = `${content.slice(0, GROQ_MAX_TOOL_OUTPUT_CHARS)} …[shortened to fit the model limit; fetch again with a narrower focus for more]`;
          out.push({ role: "tool", tool_call_id: r.id, content });
        }
      }
    }
    return out;
  };

  return {
    name: "groq",
    model,
    async complete({ system, messages, tools, signal }) {
      const res = await groq.chat.completions.create(
        {
          model,
          temperature: 0.2,
          messages: toMessages(system, messages),
          tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
          tool_choice: "auto",
        },
        { signal },
      );
      const msg = res.choices?.[0]?.message ?? {};
      const toolCalls = (msg.tool_calls ?? []).map((tc) => {
        let args = {};
        try {
          args = JSON.parse(tc.function?.arguments || "{}");
        } catch {
          args = { _unparseable: tc.function?.arguments };
        }
        return { id: tc.id, name: tc.function?.name, args };
      });
      return { text: msg.content ?? "", toolCalls, raw: null, usage: res.usage };
    },
  };
}

/** Seconds the provider asks us to wait ("retry in 7.5s", retryDelay "7s", "try again in 1m2.5s"), or null. */
export function retryAfterMs(err) {
  const msg = String(err?.message ?? "");
  const m = msg.match(/retry(?:Delay)?["\s:]*(?:in\s+)?(?:(\d+)m)?(\d+(?:\.\d+)?)s/i) ?? msg.match(/try again in (?:(\d+)m)?(\d+(?:\.\d+)?)s/i);
  if (!m) return null;
  return Math.ceil((Number(m[1] ?? 0) * 60 + Number(m[2])) * 1000);
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason ?? new Error("aborted"))), { once: true });
  });

/**
 * Ordered fallback with retries. A provider is retried (backoff, or the wait it asks for if
 * short) before moving on. Sticky: once we move to the next provider we stay there for the
 * rest of the run, because Gemini rejects replayed function calls it did not produce itself.
 */
// Free tiers limit requests per minute per API key, across all runs in this process, so
// pacing is shared: each call reserves the next free slot for its provider.
const nextSlot = new Map();
async function pace(adapter, signal) {
  if (!adapter.minIntervalMs) return;
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(adapter.name) ?? 0);
  nextSlot.set(adapter.name, at + adapter.minIntervalMs);
  if (at > now) await sleep(at - now, signal);
}

export function createLLMChain(
  adapters,
  { onFallback = () => {}, onRetry = () => {}, retries = 2, maxWaitMs = 60000, backoffMs = [2000, 6000], callTimeoutMs = 60000 } = {},
) {
  // A hung provider call would stall the whole run, so every call gets its own deadline;
  // a timeout counts as a retryable 408.
  const callWithTimeout = async (adapter, args) => {
    await pace(adapter, args.signal);
    const timeout = AbortSignal.timeout(callTimeoutMs);
    const signal = args.signal ? AbortSignal.any([args.signal, timeout]) : timeout;
    try {
      return await adapter.complete({ ...args, signal });
    } catch (err) {
      if (timeout.aborted && !args.signal?.aborted) throw Object.assign(new Error(`${adapter.name} timed out after ${callTimeoutMs / 1000}s`), { status: 408 });
      throw err;
    }
  };

  let index = 0;
  const used = new Set();
  return {
    get current() {
      return adapters[index]?.name;
    },
    get used() {
      return [...used];
    },
    async complete(args) {
      let lastErr;
      while (index < adapters.length) {
        const adapter = adapters[index];
        for (let attempt = 0; ; attempt++) {
          try {
            const out = await callWithTimeout(adapter, args);
            used.add(`${adapter.name}:${adapter.model}`);
            return out;
          } catch (err) {
            if (args.signal?.aborted) throw err;
            if (!isRetryable(err)) throw err;
            lastErr = err;
            const wait = retryAfterMs(err) ?? backoffMs[Math.min(attempt, backoffMs.length - 1)];
            if (attempt >= retries || wait > maxWaitMs || NO_SAME_PROVIDER_RETRY.has(err.status)) break;
            onRetry({ provider: adapter.name, attempt: attempt + 1, waitMs: wait, reason: err.status ?? err.message });
            await sleep(wait, args.signal);
          }
        }
        index += 1;
        if (index < adapters.length) onFallback({ from: adapter.name, to: adapters[index].name, reason: lastErr?.status ?? lastErr?.message });
      }
      throw new AllProvidersBusyError(lastErr);
    },
  };
}

export function createLLMFromEnv(env = process.env, { onFallback, onRetry } = {}) {
  const order = (env.RESEARCH_LLM_PROVIDERS || "gemini,groq").split(",").map((s) => s.trim());
  const adapters = [];
  const interval = (rpm) => (Number(rpm) > 0 ? Math.ceil(60000 / Number(rpm)) : 0);
  for (const name of order) {
    if (name === "gemini" && env.GEMINI_API_KEY)
      adapters.push({ ...createGeminiLLM({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || "gemini-3.5-flash" }), minIntervalMs: interval(env.GEMINI_RPM ?? 8) });
    if (name === "groq" && env.GROQ_API_KEY)
      adapters.push({ ...createGroqLLM({ apiKey: env.GROQ_API_KEY, model: env.GROQ_CHAT_MODEL || "openai/gpt-oss-120b" }), minIntervalMs: interval(env.GROQ_RPM ?? 25) });
  }
  if (!adapters.length) throw new Error("No LLM configured. Set GEMINI_API_KEY (and optionally GROQ_API_KEY).");
  return createLLMChain(adapters, { onFallback, onRetry, callTimeoutMs: Number(env.RESEARCH_LLM_TIMEOUT_MS) || 60000 });
}
