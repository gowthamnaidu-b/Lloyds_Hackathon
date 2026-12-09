// RuralCare server: the session chatbot page + its APIs. Session-only — nothing is stored.
//   /                     chat page (find policy, upload policy + medical reports, ask)
//   /api/sessions         in-memory chat sessions (caseChat)
//   /api/policy-research  official-site search used by "Find policy" (policyResearch)
// Run: npm start  (needs the OCR service: npm run ocr). No login: keep it on localhost
// or behind the Trust's network.

import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createCaseChatRouter } from "./caseChat/router.js";
import { createPolicyResearchRouter } from "./policyResearch/router.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT) || 4100;
const host = process.env.HOST || "127.0.0.1";

const app = express();
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.set({ "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "cache-control": "no-store" });
  next();
});
app.use(express.json({ limit: "20kb" }));
app.use("/api/policy-research", createPolicyResearchRouter());
app.use("/api/sessions", createCaseChatRouter());
app.get("/", (_req, res) => res.sendFile(path.join(here, "caseChat/ui/chat.html")));

app.listen(port, host, () => console.log(`RuralCare: http://localhost:${port}`));
