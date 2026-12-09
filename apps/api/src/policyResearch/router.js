// Mounted at /api/policy-research (staff only — FR-CHAT-2, FR-POL-5):
//   app.use("/api/policy-research", requireAuth, requireRole("staff","supervisor","admin"), createPolicyResearchRouter());
//
// POST /                          body { provider, planName?, policyType?, policyNumber?, mobile? }
//                                 JSON by default; `Accept: text/event-stream` (or ?stream=1) streams
//                                 `event: progress` (many) then `event: result` or `event: error`.
// GET  /portal?provider=<any name> find the provider's official site + "get my policy" page
//                                 (cached after the first lookup; first time takes ~5–15 s, no LLM)
// GET  /portal/:site/open          302 to that page. Open in a NEW TAB: insurer sites refuse to
//                                 load inside our page (X-Frame-Options).
// POST /portal/confirm             body { provider, site } — staff pick the site when unsure
// POST /portal/:site/verify        body { url, steps?, needs? } — staff confirm the page works
// GET  /providers                  providers looked up so far (for the picker)
// POST /from-document              multipart "files" (PDF/JPG/PNG of ONE policy) → OCR service
//                                 (vishnu-ocr-with-pdfplumber-for-pdf) → extracted fields for review
//                                 + the provider's official site / portal page. Nothing is saved.

import { Router } from "express";
import multer from "multer";
import { getProviderDirectory } from "./directory.js";
import { fetchPage as defaultFetchPage } from "./fetchPage.js";
import { AllProvidersBusyError, researchPolicy, ResearchInputError, validateInput } from "./index.js";
import { extractWithOcrService, OcrServiceError, researchInputFromExtraction, reviewView } from "./ocrClient.js";
import { createSearchFromEnv } from "./search.js";

const ACCEPTED_TYPES = new Set(["application/pdf", "image/jpeg", "image/png"]);
const upload = multer({
  storage: multer.memoryStorage(), // never written to disk here; the OCR service deletes its temp copy too
  limits: { fileSize: 20 * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, cb) => cb(null, ACCEPTED_TYPES.has(file.mimetype)),
});

function errorBody(err) {
  if (err instanceof ResearchInputError) return [400, { error: err.code, message: err.message, details: err.errors }];
  if (err instanceof AllProvidersBusyError) return [503, { error: err.code, message: err.message, retry_after_s: 60 }];
  return [500, { error: "research_failed", message: "Policy research failed. You can still enter the details by hand." }];
}

export function createPolicyResearchRouter(options = {}) {
  const router = Router();
  const directory = () => options.deps?.providerDirectory ?? getProviderDirectory();
  let search;
  const tools = () => ({
    search: options.deps?.search ?? (search ??= createSearchFromEnv(options.env ?? process.env)),
    fetchPage: options.deps?.fetchPage ?? defaultFetchPage,
  });

  router.get("/providers", (_req, res) => res.json(directory().list()));

  router.post("/from-document", (req, res, next) => {
    upload.array("files", 10)(req, res, (err) => {
      if (err) return res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: "invalid_upload", message: err.code === "LIMIT_FILE_SIZE" ? "Each file must be under 20 MB." : err.message });
      next();
    });
  }, async (req, res) => {
    const files = req.files ?? [];
    if (!files.length) return res.status(400).json({ error: "invalid_upload", message: "Upload a PDF, JPG or PNG of the policy." });
    const controller = new AbortController();
    res.on("close", () => !res.writableEnded && controller.abort());
    try {
      const ocr = options.deps?.extractDocument ?? extractWithOcrService;
      const extraction = await ocr(files, { signal: controller.signal, noCache: req.query.no_cache === "true" });
      const input = researchInputFromExtraction(extraction);
      let portal = null;
      if (input.provider) {
        try {
          const entry = await directory().resolve(input.provider, { ...tools(), signal: controller.signal });
          portal = entry ? directory().view(entry, input.provider) : null;
        } catch (err) {
          if (controller.signal.aborted) return;
          console.error("[policy-research/from-document] site lookup", err.message);
        }
      }
      res.json({ review: reviewView(extraction), research_input: input, portal });
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof OcrServiceError) return res.status(err.status).json({ error: err.code, message: err.message });
      console.error("[policy-research/from-document]", err);
      res.status(500).json({ error: "ocr_failed", message: "Could not read the document. You can type the provider name instead." });
    }
  });

  router.get("/portal", async (req, res) => {
    const name = String(req.query.provider ?? "").trim();
    if (!name) return res.status(400).json({ error: "invalid_input", message: "Enter the provider / scheme name." });
    const controller = new AbortController();
    res.on("close", () => !res.writableEnded && controller.abort());
    try {
      const entry = await directory().resolve(name, { ...tools(), signal: controller.signal, refresh: req.query.refresh === "1" });
      if (!entry) return res.status(404).json({ error: "not_found", message: `Could not find an official website for "${name}". Check the spelling or ask the beneficiary for the insurer's helpline.` });
      res.json(directory().view(entry, name));
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err.code === "pii_in_provider") return res.status(400).json({ error: "invalid_input", message: "The provider field must not contain phone or ID numbers." });
      console.error("[policy-research/portal]", err);
      res.status(502).json({ error: "lookup_failed", message: "Website lookup failed. Try again in a minute." });
    }
  });

  router.post("/portal/confirm", (req, res) => {
    const out = directory().confirmSite(String(req.body?.provider ?? ""), String(req.body?.site ?? ""));
    if (!out.ok) return res.status(400).json({ error: "invalid_site", message: out.error });
    res.json(directory().view(out.entry, req.body.provider));
  });

  router.get("/portal/:site/open", (req, res) => {
    const url = directory().redirectUrl(req.params.site);
    if (!url) return res.status(404).json({ error: "not_available", message: "No confirmed official page for this provider yet." });
    // No referrer: the insurer should not learn which RuralCare page (or beneficiary) sent the user.
    res.set({ "referrer-policy": "no-referrer", "cache-control": "no-store" });
    res.redirect(302, url);
  });

  router.post("/portal/:site/verify", (req, res) => {
    const out = directory().verifyPortal(req.params.site, req.body ?? {}, req.user?.id ?? null);
    if (!out.ok) return res.status(400).json({ error: "invalid_portal", message: out.error });
    res.json(directory().view(directory().get(req.params.site)));
  });

  router.post("/", async (req, res) => {
    const check = validateInput(req.body ?? {});
    if (!check.ok) return res.status(400).json({ error: "invalid_input", message: "Invalid input.", details: check.errors });

    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    const stream = (req.get("accept") ?? "").includes("text/event-stream") || req.query.stream === "1";
    if (!stream) {
      try {
        return res.json(await researchPolicy(req.body, { ...options, signal: controller.signal }));
      } catch (err) {
        if (controller.signal.aborted) return;
        if (!(err instanceof ResearchInputError)) console.error("[policy-research]", err);
        const [status, body] = errorBody(err);
        return res.status(status).json(body);
      }
    }

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const keepAlive = setInterval(() => res.write(": ping\n\n"), 15000);
    try {
      const result = await researchPolicy(req.body, { ...options, signal: controller.signal, emit: (e) => send("progress", e) });
      send("result", result);
    } catch (err) {
      if (!controller.signal.aborted) {
        if (!(err instanceof ResearchInputError)) console.error("[policy-research]", err);
        send("error", errorBody(err)[1]);
      }
    } finally {
      clearInterval(keepAlive);
      res.end();
    }
  });

  return router;
}
