// Session chatbot API (mount at /api/sessions, behind staff auth). Everything lives in memory
// for the length of one customer's session; see store.js.
//
// POST   /                                    { language? }  → new session { id }
// GET    /:id                                 documents in this session (no text)
// DELETE /:id   ·   POST /:id/end             end the session now (POST is for navigator.sendBeacon)
// POST   /:id/consent                         { agreed: true } — required before any upload (NFR-SEC-4a, DPDP);
//                                             held in session memory only, like everything else
// POST   /:id/documents?kind=policy|medical   multipart "files" → added to the session's knowledge base
//                                             (policy: all files are ONE policy; medical: one document per file)
// POST   /:id/chat                            { message, language? }  SSE: sources, token…, done | error
//
// Finding the policy online is the policy-research API: GET /api/policy-research/portal?provider=…

import { Router } from "express";
import multer from "multer";
import { createAiFromEnv } from "./ai.js";
import { answerQuestion, LANGUAGES } from "./answer.js";
import { addDocument, readPolicy, readReport } from "./ingest.js";
import { getCaseStore, isCaseId } from "./store.js";

const ACCEPTED = new Set(["application/pdf", "image/jpeg", "image/png"]);
const upload = multer({
  storage: multer.memoryStorage(), // read, extracted and dropped; never written to disk
  limits: { fileSize: 20 * 1024 * 1024, files: 10 },
  fileFilter: (_req, f, cb) => cb(null, ACCEPTED.has(f.mimetype)),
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
      res.status(201).json({ id: store().create({ language }).id });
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

  router.post("/:id/chat", async (req, res) => {
    const message = String(req.body?.message ?? "").trim();
    if (!message) return res.status(400).json({ error: "invalid_input", message: "Type a question." });
    const controller = abortOnClose(res);
    const out = sse(res);
    try {
      await answerQuestion({ store: store(), caseId: req.params.id, message, language: req.body?.language, ai: ai(), signal: controller.signal, emit: (e) => out.send(e.type, e) });
    } catch (err) {
      if (!controller.signal.aborted) {
        if (errorStatus(err) >= 500 && err.code !== "ai_busy") console.error("[sessions/chat]", err.message);
        out.send("error", { error: err.code ?? "chat_failed", message: errorMessage(err) });
      }
    } finally {
      out.end();
    }
  });

  return router;
}
