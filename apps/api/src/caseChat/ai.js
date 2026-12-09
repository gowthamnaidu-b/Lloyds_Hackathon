// AI calls used by the case chatbot, all swappable through env (C-2):
//   embedder     Gemini embeddings (768-d) for chunks and questions
//   chat         streaming answer: Gemini first, Groq if Gemini fails before the first token
//   transcriber  Gemini vision: text of scans / photos the OCR service could not read
// Gemini models are tried in order (GEMINI_CHAT_MODELS): each has its own free daily quota.
// When Track B's gateway (src/ai/gateway.js) lands, these become thin wrappers over it.

import { GoogleGenAI } from "@google/genai";
import Groq from "groq-sdk";

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason ?? new Error("aborted"))), { once: true });
  });
const withTimeout = (signal, ms) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));
const textOf = (parts = []) => parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("");

export class AiBusyError extends Error {
  constructor(cause) {
    super("The AI service is busy or out of free quota. Please try again in a minute.");
    this.code = "ai_busy";
    this.cause = cause;
  }
}

// ---------- embeddings ----------
export function createGeminiEmbedder({ apiKey, model = "gemini-embedding-001", dims = 768, batchSize = 50, client }) {
  const ai = client ?? new GoogleGenAI({ apiKey });
  async function call(texts, taskType, signal) {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await ai.models.embedContent({ model, contents: texts, config: { taskType, outputDimensionality: dims, abortSignal: withTimeout(signal, 30000) } });
        return res.embeddings.map((e) => e.values);
      } catch (err) {
        if (signal?.aborted || attempt >= 2 || !RETRYABLE.has(err.status)) throw err;
        await sleep(attempt === 0 ? 3000 : 10000, signal);
      }
    }
  }
  return {
    name: `gemini:${model}`,
    dims,
    async embedDocuments(texts, { signal } = {}) {
      const out = [];
      for (let i = 0; i < texts.length; i += batchSize) out.push(...(await call(texts.slice(i, i + batchSize), "RETRIEVAL_DOCUMENT", signal)));
      return out;
    },
    async embedQuery(text, { signal } = {}) {
      return (await call([text], "RETRIEVAL_QUERY", signal))[0];
    },
  };
}

// ---------- streaming chat ----------
function geminiChat({ apiKey, model, client }) {
  const ai = client ?? new GoogleGenAI({ apiKey });
  return {
    name: "gemini",
    model,
    async *stream({ system, messages, signal }) {
      const stream = await ai.models.generateContentStream({
        model,
        contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.text }] })),
        config: { systemInstruction: system, temperature: 0.2, abortSignal: signal },
      });
      for await (const chunk of stream) {
        const t = textOf(chunk.candidates?.[0]?.content?.parts);
        if (t) yield t;
      }
    },
  };
}

function groqChat({ apiKey, model, client }) {
  const groq = client ?? new Groq({ apiKey });
  return {
    name: "groq",
    model,
    async *stream({ system, messages, signal }) {
      const stream = await groq.chat.completions.create(
        { model, temperature: 0.2, stream: true, messages: [{ role: "system", content: system }, ...messages.map((m) => ({ role: m.role, content: m.text }))] },
        { signal },
      );
      for await (const c of stream) {
        const t = c.choices?.[0]?.delta?.content;
        if (t) yield t;
      }
    },
  };
}

// ---------- quota handling ----------
/** Seconds a provider asks us to wait: "retryDelay":"71983s" or "retry in 19h59m43.1s" / "7.5s". */
export function retrySeconds(err) {
  const m = String(err?.message ?? "");
  const d = m.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
  if (d) return Number(d[1]);
  const r = m.match(/retry in (?:(\d+)h)?\s*(?:(\d+)m)?\s*(\d+(?:\.\d+)?)s/i);
  return r ? Number(r[1] ?? 0) * 3600 + Number(r[2] ?? 0) * 60 + Number(r[3]) : null;
}

/**
 * Remembers models whose DAILY free quota is used up (Gemini free tier: ~20 requests/day per model),
 * so later requests skip them straight away instead of retrying.
 */
function createCooldowns(now = () => Date.now()) {
  const until = new Map();
  return {
    blocked: (key) => (until.get(key) ?? 0) > now(),
    note(key, err) {
      const secs = retrySeconds(err);
      const daily = /per ?day|PerDay/i.test(String(err?.message ?? ""));
      if (err?.status === 429 && (daily || (secs ?? 0) > 120)) until.set(key, now() + Math.min((secs ?? 3600) * 1000, 6 * 3600 * 1000));
    },
  };
}

/**
 * Streams through the first provider that works. Falls back only BEFORE the first token,
 * so the user never sees two half-answers glued together.
 */
export function createChatChain(adapters, { firstTokenTimeoutMs = 45000, retryWaitMs = 15000, cooldowns = createCooldowns() } = {}) {
  return {
    async stream({ system, messages, signal, onToken }) {
      let lastErr;
      for (const a of adapters) {
        const key = `${a.name}:${a.model}`;
        if (cooldowns.blocked(key)) continue;
        // One short retry on the same model for a per-minute limit / overload, because the
        // primary model answers better than the fallbacks; then move on.
        for (let attempt = 0; attempt < 2; attempt++) {
          let started = false;
          try {
            const sig = withTimeout(signal, firstTokenTimeoutMs * 3);
            for await (const t of a.stream({ system, messages, signal: sig })) {
              started = true;
              onToken(t);
            }
            return { provider: key };
          } catch (err) {
            if (signal?.aborted || started) throw err;
            lastErr = err;
            cooldowns.note(key, err);
            const wait = (retrySeconds(err) ?? 4) * 1000;
            if (attempt > 0 || !RETRYABLE.has(err.status) || wait > retryWaitMs || cooldowns.blocked(key)) break;
            await sleep(wait, signal);
          }
        }
      }
      throw new AiBusyError(lastErr);
    },
  };
}

// ---------- vision transcription ----------
const TRANSCRIBE_PROMPT =
  "Transcribe ALL text in this medical/insurance document exactly as written, in reading order. Keep tables as 'label: value' lines. Put a line containing only '=== PAGE BREAK ===' between pages. Do not summarise, translate, correct or add anything. If something is unreadable write [unreadable].";

/** Tries each Gemini model in turn (separate daily quotas); throws AiBusyError if none can. */
export function createGeminiTranscriber({ apiKey, models, client, cooldowns = createCooldowns() }) {
  const ai = client ?? new GoogleGenAI({ apiKey });
  return {
    name: `gemini:${models.join("|")}`,
    /** @returns {Promise<string>} plain text of the document, page breaks as "\f" */
    async transcribe(buffer, mimeType, { signal } = {}) {
      let lastErr;
      for (const model of models) {
        if (cooldowns.blocked(model)) continue;
        try {
          const res = await ai.models.generateContent({
            model,
            contents: [{ role: "user", parts: [{ inlineData: { mimeType, data: Buffer.from(buffer).toString("base64") } }, { text: TRANSCRIBE_PROMPT }] }],
            config: { temperature: 0, abortSignal: withTimeout(signal, 120000) },
          });
          return textOf(res.candidates?.[0]?.content?.parts).replace(/\n?=== PAGE BREAK ===\n?/g, "\f");
        } catch (err) {
          if (signal?.aborted) throw err;
          lastErr = err;
          cooldowns.note(model, err);
          if (!RETRYABLE.has(err.status) && err.status !== 404) throw Object.assign(new Error("Could not read this image. Try a clearer photo or a PDF."), { status: 422 });
        }
      }
      throw new AiBusyError(lastErr);
    },
  };
}

/** Gemini models to try in order. Each has its own free daily quota, so later ones still work
 *  when the first is used up. GEMINI_CHAT_MODELS overrides; default = GEMINI_MODEL + lite models. */
export function geminiModels(env = process.env) {
  const list = env.GEMINI_CHAT_MODELS ? env.GEMINI_CHAT_MODELS.split(",") : [env.GEMINI_MODEL || "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];
  return [...new Set(list.map((m) => m.trim()).filter(Boolean))];
}

export function createAiFromEnv(env = process.env) {
  const models = geminiModels(env);
  const chatAdapters = [];
  if (env.GEMINI_API_KEY) for (const model of models) chatAdapters.push(geminiChat({ apiKey: env.GEMINI_API_KEY, model }));
  if (env.GROQ_API_KEY) chatAdapters.push(groqChat({ apiKey: env.GROQ_API_KEY, model: env.GROQ_CHAT_MODEL || "openai/gpt-oss-120b" }));
  return {
    embedder: env.GEMINI_API_KEY ? createGeminiEmbedder({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_EMBED_MODEL || "gemini-embedding-001" }) : null,
    chat: chatAdapters.length ? createChatChain(chatAdapters) : null,
    transcriber: env.GEMINI_API_KEY ? createGeminiTranscriber({ apiKey: env.GEMINI_API_KEY, models }) : null,
  };
}
