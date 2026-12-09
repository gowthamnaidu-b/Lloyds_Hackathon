// AI calls used by the case chatbot, all swappable through env (C-2):
//   embedder     Gemini embeddings (768-d) for chunks and questions
//   chat         streaming answer: Gemini first, Groq if Gemini fails before the first token
//   transcriber  Gemini vision: text of scans / photos the OCR service could not read
//   stt          voice question → text (Groq Whisper, Gemini fallback)
//   tts          answer → speech (Gemini TTS) when the browser has no voice for the language
// Gemini models are tried in order (GEMINI_CHAT_MODELS): each has its own free daily quota.
// When Track B's gateway (src/ai/gateway.js) lands, these become thin wrappers over it.

import { GoogleGenAI } from "@google/genai";
import Groq, { toFile } from "groq-sdk";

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
// A short think before answering: without it the lite models sometimes open with "Yes, …" and then
// contradict it (e.g. a co-pay "for members over 60" applied to a 56-year-old). Thoughts are not shown.
function geminiChat({ apiKey, model, client, thinkingBudget = 1024 }) {
  const ai = client ?? new GoogleGenAI({ apiKey });
  return {
    name: "gemini",
    model,
    async *stream({ system, messages, signal }) {
      const stream = await ai.models.generateContentStream({
        model,
        contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.text }] })),
        config: { systemInstruction: system, temperature: 0.2, abortSignal: signal, ...(thinkingBudget > 0 && { thinkingConfig: { thinkingBudget } }) },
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
 * Streams through the first provider that works. Before the first token it falls back silently.
 * If an answer breaks off midway (e.g. Gemini 503 "high demand"), it calls onReset() — the caller
 * throws away the partial text — and the next provider writes the whole answer again, so the user
 * never sees two half-answers glued together. Without onReset a broken answer is an error.
 */
export function createChatChain(adapters, { firstTokenTimeoutMs = 45000, retryWaitMs = 15000, cooldowns = createCooldowns() } = {}) {
  return {
    async stream({ system, messages, signal, onToken, onReset }) {
      let lastErr;
      for (const a of adapters) {
        const key = `${a.name}:${a.model}`;
        if (cooldowns.blocked(key)) continue;
        // One short retry on the same model for a per-minute limit / overload, because the
        // primary model answers better than the fallbacks; then move on.
        for (let attempt = 0; attempt < 2; attempt++) {
          let started = false;
          // A connection that hangs without sending anything (seen after a network drop) is given up
          // after firstTokenTimeoutMs, so the next model can still answer; a started answer gets 3x.
          const noFirstToken = new AbortController();
          const timer = setTimeout(() => noFirstToken.abort(Object.assign(new Error("no response from the model"), { status: 504 })), firstTokenTimeoutMs);
          try {
            const sig = AbortSignal.any([withTimeout(signal, firstTokenTimeoutMs * 3), noFirstToken.signal]);
            for await (const t of a.stream({ system, messages, signal: sig })) {
              if (!started) clearTimeout(timer);
              started = true;
              onToken(t);
            }
            return { provider: key };
          } catch (err) {
            if (signal?.aborted || (started && !onReset)) throw err;
            if (started) {
              onReset();
              lastErr = err;
              cooldowns.note(key, err);
              break; // the next provider starts the answer again
            }
            if (noFirstToken.signal.aborted) err = noFirstToken.signal.reason;
            lastErr = err;
            cooldowns.note(key, err);
            const wait = (retrySeconds(err) ?? 4) * 1000;
            if (attempt > 0 || !RETRYABLE.has(err.status) || err.status === 504 || wait > retryWaitMs || cooldowns.blocked(key)) break;
            await sleep(wait, signal);
          } finally {
            clearTimeout(timer);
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

// ---------- voice: speech-to-text (question by voice) and text-to-speech (read answers aloud) ----------
const LANG_NAMES = { en: "English", te: "Telugu", hi: "Hindi", ta: "Tamil", kn: "Kannada" };

/** Groq Whisper first (fast, good on Indian languages); Gemini as the fallback. */
export function createSpeechToText({ groqKey, geminiKey, groqModel = "whisper-large-v3", geminiModels = [], groqClient, geminiClient }) {
  const groq = groqKey || groqClient ? (groqClient ?? new Groq({ apiKey: groqKey })) : null;
  const gemini = geminiKey || geminiClient ? (geminiClient ?? new GoogleGenAI({ apiKey: geminiKey })) : null;
  const tries = [];
  if (groq)
    tries.push(async (audio, mimeType, language, signal) => {
      const ext = (mimeType.split("/")[1] ?? "webm").split(";")[0];
      const file = await toFile(audio, `question.${ext}`, { type: mimeType });
      const r = await groq.audio.transcriptions.create({ file, model: groqModel, language, response_format: "json", temperature: 0 }, { signal: withTimeout(signal, 60000) });
      return r.text;
    });
  for (const model of geminiModels)
    tries.push(async (audio, mimeType, language, signal) => {
      const res = await gemini.models.generateContent({
        model,
        contents: [{ role: "user", parts: [{ inlineData: { mimeType: mimeType.split(";")[0], data: Buffer.from(audio).toString("base64") } }, { text: `Write down exactly what is said in this ${LANG_NAMES[language] ?? ""} audio, in its own script. Output only the words spoken, nothing else.` }] }],
        config: { temperature: 0, abortSignal: withTimeout(signal, 60000) },
      });
      return textOf(res.candidates?.[0]?.content?.parts);
    });
  return {
    available: tries.length > 0,
    /** @returns {Promise<string>} the spoken words */
    async transcribe(audio, mimeType, { language = "en", signal } = {}) {
      let lastErr;
      for (const t of tries) {
        try {
          const text = String((await t(audio, mimeType, language, signal)) ?? "").trim();
          if (text) return text;
        } catch (err) {
          if (signal?.aborted) throw err;
          lastErr = err;
        }
      }
      throw lastErr ? new AiBusyError(lastErr) : Object.assign(new Error("No speech was heard. Please try again."), { status: 422 });
    },
  };
}

/** WAV header for raw 16-bit mono PCM ("audio/L16;codec=pcm;rate=24000"). */
function pcmToWav(pcm, rate = 24000) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Gemini TTS over REST (the SDK version in use does not send speechConfig). Models tried in order. */
export function createTextToSpeech({ apiKey, models = ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"], voice = "Kore", fetchImpl = fetch, cooldowns = createCooldowns() }) {
  return {
    available: Boolean(apiKey),
    /** @returns {Promise<{ audio: Buffer, mimeType: string }>} */
    async speak(text, { language = "en", signal } = {}) {
      let lastErr;
      for (const model of models) {
        if (cooldowns.blocked(model)) continue;
        try {
          const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
            signal: withTimeout(signal, 90000),
            body: JSON.stringify({
              // Only the text: a style instruction in front of it was sometimes read aloud too.
              contents: [{ parts: [{ text }] }],
              generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
            }),
          });
          const body = await res.json().catch(() => ({}));
          if (!res.ok) throw Object.assign(new Error(body.error?.message ?? `TTS HTTP ${res.status}`), { status: res.status });
          const part = body.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
          if (!part) throw Object.assign(new Error("TTS returned no audio"), { status: 502 });
          const data = Buffer.from(part.inlineData.data, "base64");
          const mime = part.inlineData.mimeType ?? "";
          if (/L16|pcm/i.test(mime)) return { audio: pcmToWav(data, Number(/rate=(\d+)/.exec(mime)?.[1] ?? 24000)), mimeType: "audio/wav" };
          return { audio: data, mimeType: mime || "audio/wav" };
        } catch (err) {
          if (signal?.aborted) throw err;
          lastErr = err;
          cooldowns.note(model, err);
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
  const thinkingBudget = Number(env.GEMINI_THINKING_BUDGET ?? 1024);
  if (env.GEMINI_API_KEY) for (const model of models) chatAdapters.push(geminiChat({ apiKey: env.GEMINI_API_KEY, model, thinkingBudget }));
  if (env.GROQ_API_KEY) chatAdapters.push(groqChat({ apiKey: env.GROQ_API_KEY, model: env.GROQ_CHAT_MODEL || "openai/gpt-oss-120b" }));
  return {
    embedder: env.GEMINI_API_KEY ? createGeminiEmbedder({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_EMBED_MODEL || "gemini-embedding-001" }) : null,
    chat: chatAdapters.length ? createChatChain(chatAdapters) : null,
    transcriber: env.GEMINI_API_KEY ? createGeminiTranscriber({ apiKey: env.GEMINI_API_KEY, models }) : null,
    stt: createSpeechToText({ groqKey: env.GROQ_API_KEY, geminiKey: env.GEMINI_API_KEY, groqModel: env.GROQ_STT_MODEL || "whisper-large-v3", geminiModels: env.GEMINI_API_KEY ? models : [] }),
    tts: env.GEMINI_API_KEY ? createTextToSpeech({ apiKey: env.GEMINI_API_KEY, models: env.GEMINI_TTS_MODELS ? env.GEMINI_TTS_MODELS.split(",").map((m) => m.trim()) : undefined }) : null,
  };
}
