// Session chatbot API (mount at /api/sessions, behind staff auth). Everything lives in memory
// for the length of one customer's session; see store.js.
//
// POST   /                                    { language? }  → new session { id, whatsapp_sender }
// GET    /:id                                 documents in this session (no text)
// DELETE /:id   ·   POST /:id/end             end the session now (POST is for navigator.sendBeacon)
// POST   /:id/consent                         { agreed: true } — required before any upload (NFR-SEC-4a, DPDP);
//                                             held in session memory only, like everything else
// POST   /:id/documents?kind=policy|medical   multipart "files" → added to the session's knowledge base
//                                             (policy: all files are ONE policy; medical: one document per file)
// POST   /:id/chat                            { message, language? }  SSE: sources, token…, done | error
//                                             (reset = the answer broke off; drop the text so far, it starts again)
// POST   /:id/summary                         { language? }  SSE like chat: the short claim summary (kept in memory)
// GET    /:id/summary.pdf                     the latest claim summary as a PDF to download / send on WhatsApp
// POST   /:id/whatsapp                        { to, language } → send that PDF from the Trust's WhatsApp number
//                                             (only when the admin configured WHATSAPP_* in .env)
// POST   /:id/transcribe?language=te          multipart "audio" (≤ 10 MB) → { text }  (voice question; consent needed)
// POST   /:id/speak                           { text, language } → audio (read an answer aloud; numbers masked)
//
// Finding the policy online is the policy-research API: GET /api/policy-research/portal?provider=…

import { Router } from "express";
import multer from "multer";
import { createAiFromEnv } from "./ai.js";
import { answerQuestion, LANGUAGES } from "./answer.js";
import { addDocument, readPolicy, readReport } from "./ingest.js";
import { renderSummaryPdf } from "../policyResearch/ocrClient.js";
import { generateClaimSummary, speakableText, summaryPdfInput } from "./report.js";
import { createWhatsAppSender, indianMobile } from "./whatsapp.js";
import { getCaseStore, isCaseId } from "./store.js";

const ACCEPTED = new Set(["application/pdf", "image/jpeg", "image/png"]);
const upload = multer({
  storage: multer.memoryStorage(), // read, extracted and dropped; never written to disk
  limits: { fileSize: 20 * 1024 * 1024, files: 10 },
  fileFilter: (_req, f, cb) => cb(null, ACCEPTED.has(f.mimetype)),
});

const audioUpload = multer({
  storage: multer.memoryStorage(), // transcribed and dropped
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, f, cb) => cb(null, /^audio\//.test(f.mimetype)),
});

const docView = (d) => ({ id: d.id, kind: d.kind, name: d.file_names.join(", "), chunks: d.chunk_count, embedded: d.embedded, warnings: d.warnings });

function sse(res) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  const ping = setInterval(() => res.write(": ping\n\n"), 15000);
  return {
    send: (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
    end: () => (clearInterval(ping), res.end()),
  };
}

const errorStatus = (err) => (err.code === "ai_busy" ? 503 : err.code === "not_found" ? 404 : err.status ?? 500);
const errorMessage = (err) => (errorStatus(err) >= 500 && err.code !== "ai_busy" ? "Something went wrong. Please try again." : err.message);

export function createCaseChatRouter(options = {}) {
  const router = Router();
  const store = () => options.deps?.store ?? getCaseStore();
  let envAi;
  const ai = () => options.deps?.ai ?? (envAi ??= createAiFromEnv(options.env ?? process.env));
  let envWhatsApp;
  const whatsapp = () => (options.deps && "whatsapp" in options.deps ? options.deps.whatsapp : (envWhatsApp ??= createWhatsAppSender(options.env ?? process.env)));
  const renderPdf = (input, opts) => (options.deps?.renderPdf ?? renderSummaryPdf)(input, opts);

  router.param("id", (req, res, next, id) => {
    if (!isCaseId(id)) return res.status(400).json({ error: "bad_session_id", message: "Invalid session." });
    if (!store().get(id)) return res.status(404).json({ error: "not_found", message: "Session expired. Start a new chat." });
    next();
  });
  const abortOnClose = (res) => {
    const controller = new AbortController();
    res.on("close", () => !res.writableEnded && controller.abort());
    return controller;
  };

  router.post("/", (req, res) => {
    try {
      const language = LANGUAGES[req.body?.language] ? req.body.language : "en";
      // The page shows "Send from <number>" only when the admin configured the Trust's WhatsApp sender.
      res.status(201).json({ id: store().create({ language }).id, whatsapp_sender: whatsapp()?.sender ?? (whatsapp() ? "the Trust's WhatsApp number" : null) });
    } catch (err) {
      res.status(errorStatus(err)).json({ error: "unavailable", message: err.message });
    }
  });
  router.get("/:id", (req, res) => res.json({ documents: store().get(req.params.id).documents.map(docView) }));
  const end = async (req, res) => {
    await store().remove(req.params.id);
    res.json({ ended: true });
  };
  router.delete("/:id", end);
  router.post("/:id/end", end);

  router.post("/:id/consent", async (req, res) => {
    if (req.body?.agreed !== true) return res.status(400).json({ error: "invalid_input", message: "Consent must be agreed." });
    await store().update(req.params.id, (c) => {
      c.consent_at = new Date().toISOString();
    });
    res.json({ consent: true });
  });

  router.post(
    "/:id/documents",
    (req, res, next) =>
      upload.array("files", 10)(req, res, (err) => {
        if (err) return res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: "invalid_upload", message: err.code === "LIMIT_FILE_SIZE" ? "Max 20 MB per file." : err.message });
        next();
      }),
    async (req, res) => {
      if (!store().get(req.params.id).consent_at)
        return res.status(403).json({ error: "consent_required", message: "Customer consent is needed before uploading documents." });
      const kind = req.query.kind === "policy" ? "policy" : "medical";
      const files = req.files ?? [];
      if (!files.length) return res.status(400).json({ error: "invalid_upload", message: "PDF, JPG or PNG only." });
      const controller = abortOnClose(res);
      const { embedder, transcriber } = ai();
      try {
        const added = [];
        if (kind === "policy") {
          const r = await readPolicy(files, { ocr: options.deps?.ocr, transcriber, signal: controller.signal });
          const doc = { ...r, title: `Policy (${files.map((f) => f.originalname).join(", ")})`, kind, fileNames: files.map((f) => f.originalname) };
          added.push(
            await addDocument(store(), req.params.id, doc, {
              embedder,
              signal: controller.signal,
              onPolicyFields: (c, d) => {
                c.policy = { fields: d.fields, needs_review: d.needs_review };
              },
            }),
          );
        } else {
          for (const f of files) {
            const r = await readReport(f, { ocr: options.deps?.ocr, transcriber, signal: controller.signal });
            added.push(await addDocument(store(), req.params.id, { ...r, title: `Medical report (${f.originalname})`, kind, fileNames: [f.originalname] }, { embedder, signal: controller.signal }));
          }
        }
        res.status(201).json({ added: added.map(docView) });
      } catch (err) {
        if (controller.signal.aborted) return;
        if (errorStatus(err) >= 500) console.error("[sessions/documents]", err.message);
        res.status(errorStatus(err)).json({ error: err.code ?? "ingest_failed", message: errorMessage(err) });
      }
    },
  );

  /** Stream one generated text (chat answer or report) as SSE. */
  const streamed = (name, run) => async (req, res) => {
    const controller = abortOnClose(res);
    const out = sse(res);
    try {
      await run(req, { signal: controller.signal, emit: (e) => out.send(e.type, e) });
    } catch (err) {
      if (!controller.signal.aborted) {
        if (errorStatus(err) >= 500 && err.code !== "ai_busy") console.error(`[sessions/${name}]`, err.message);
        out.send("error", { error: err.code ?? `${name}_failed`, message: errorMessage(err) });
      }
    } finally {
      out.end();
    }
  };

  router.post("/:id/chat", (req, res, next) => {
    if (!String(req.body?.message ?? "").trim()) return res.status(400).json({ error: "invalid_input", message: "Type a question." });
    next();
  }, streamed("chat", (req, x) => answerQuestion({ store: store(), caseId: req.params.id, message: req.body.message, language: req.body?.language, ai: ai(), ...x })));

  router.post("/:id/summary", streamed("summary", (req, x) => generateClaimSummary({ store: store(), caseId: req.params.id, language: req.body?.language, ai: ai(), ...x })));

  router.get("/:id/summary.pdf", async (req, res) => {
    const c = store().get(req.params.id);
    if (!c.summary?.text) return res.status(404).json({ error: "no_summary", message: "Make the claim summary first." });
    const controller = abortOnClose(res);
    try {
      const pdf = await renderPdf(summaryPdfInput(c), { signal: controller.signal });
      const day = c.summary.at.slice(0, 10);
      res.set({ "content-type": "application/pdf", "content-disposition": `attachment; filename="RuralCare-claim-summary-${day}.pdf"` }).send(pdf);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (errorStatus(err) >= 500) console.error("[sessions/summary.pdf]", err.message);
      res.status(errorStatus(err)).json({ error: err.code ?? "pdf_failed", message: err.message });
    }
  });

  router.post("/:id/whatsapp", async (req, res) => {
    const wa = whatsapp();
    if (!wa) return res.status(503).json({ error: "whatsapp_not_configured", message: "The Trust's WhatsApp sender is not set up (WHATSAPP_* in .env). Use WhatsApp on this device instead." });
    const c = store().get(req.params.id);
    if (!c.summary?.text) return res.status(404).json({ error: "no_summary", message: "Make the claim summary first." });
    const to = indianMobile(req.body?.to);
    if (!to) return res.status(400).json({ error: "invalid_input", message: "Enter the patient's 10-digit mobile number." });
    const controller = abortOnClose(res);
    try {
      const pdf = await renderPdf(summaryPdfInput(c), { signal: controller.signal });
      await wa.sendDocument({ to, pdf, filename: `RuralCare-claim-summary-${c.summary.at.slice(0, 10)}.pdf`, language: LANGUAGES[req.body?.language] ? req.body.language : c.summary.language, signal: controller.signal });
      res.json({ sent: true, to: `+91 ••••• ${to.slice(-5)}`, from: wa.sender }); // the number is not stored or logged
    } catch (err) {
      if (controller.signal.aborted) return;
      res.status(errorStatus(err)).json({ error: err.code ?? "whatsapp_failed", message: err.message });
    }
  });

  router.post(
    "/:id/transcribe",
    (req, res, next) =>
      audioUpload.single("audio")(req, res, (err) => {
        if (err) return res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: "invalid_upload", message: err.code === "LIMIT_FILE_SIZE" ? "Recording too long." : err.message });
        next();
      }),
    async (req, res) => {
      // The voice itself goes to the speech service and cannot be masked: same consent as documents.
      if (!store().get(req.params.id).consent_at) return res.status(403).json({ error: "consent_required", message: "Customer consent is needed before using voice." });
      if (!req.file) return res.status(400).json({ error: "invalid_upload", message: "No recording received." });
      const { stt } = ai();
      if (!stt?.available) return res.status(503).json({ error: "unavailable", message: "Voice input needs GROQ_API_KEY or GEMINI_API_KEY." });
      const language = LANGUAGES[req.query.language] ? req.query.language : "en";
      const controller = abortOnClose(res);
      try {
        res.json({ text: await stt.transcribe(req.file.buffer, req.file.mimetype, { language, signal: controller.signal }) });
      } catch (err) {
        if (controller.signal.aborted) return;
        res.status(errorStatus(err)).json({ error: err.code ?? "transcribe_failed", message: errorMessage(err) });
      }
    },
  );

  router.post("/:id/speak", async (req, res) => {
    const language = LANGUAGES[req.body?.language] ? req.body.language : "en";
    const text = speakableText(String(req.body?.text ?? "").slice(0, 2000), language, store().get(req.params.id));
    if (!text) return res.status(400).json({ error: "invalid_input", message: "Nothing to read." });
    const { tts } = ai();
    if (!tts?.available) return res.status(503).json({ error: "unavailable", message: "Read aloud needs GEMINI_API_KEY (or a browser voice for this language)." });
    const controller = abortOnClose(res);
    try {
      const { audio, mimeType } = await tts.speak(text, { language, signal: controller.signal });
      res.set("content-type", mimeType).send(audio);
    } catch (err) {
      if (controller.signal.aborted) return;
      res.status(errorStatus(err)).json({ error: err.code ?? "speak_failed", message: errorMessage(err) });
    }
  });

  return router;
}
