// Offline tests for context selection, Tamil / Kannada, the case report, and voice (speech in / out).
// Fake AI only: no keys, no quota.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import express from "express";
import { createTextToSpeech } from "../ai.js";
import { answerQuestion, buildSystemPrompt } from "../answer.js";
import { addDocument } from "../ingest.js";
import { generateClaimSummary, speakableText, summaryPdfInput } from "../report.js";
import { createCaseChatRouter } from "../router.js";
import { selectContext } from "../search.js";
import { createCaseStore } from "../store.js";

const fakeChat = (reply, seen = []) => ({
  async stream({ system, messages, onToken }) {
    seen.push({ system, messages });
    for (let i = 0; i < reply.length; i += 5) onToken(reply.slice(i, i + 5));
    return { provider: "fake:chat" };
  },
});
const chunk = (id, kind, text, extra = {}) => ({ id, docId: `${kind}-doc`, docTitle: kind, kind, text, ...extra });

test("context: a small case is sent whole (policy first); a long policy is searched, small reports stay whole", () => {
  const small = [chunk("m1", "medical", "Bill total Rs 59,500"), chunk("p1", "policy", "ICU limit 2% of sum insured per day"), chunk("p2", "policy", "Co-pay 20% if older than 60 at entry")];
  const all = selectContext(small, { query: "icu limit" });
  assert.equal(all.mode, "all");
  assert.deepEqual(all.hits.map((h) => h.id), ["p1", "p2", "m1"]);

  const filler = Array.from({ length: 40 }, (_, i) => chunk(`f${i}`, "policy", `Clause ${i}: definitions of words used in this policy. `.repeat(12)));
  const long = [...filler, chunk("icu", "policy", "ICU charges are limited to 2% of the sum insured per day."), chunk("bill", "medical", "ICU charges 2 days x Rs 7,500")];
  const s = selectContext(long, { query: "Was the ICU charge within the ICU limit?", budget: 6000 });
  assert.equal(s.mode, "search");
  assert.equal(s.hits[0].id, "icu");
  assert.ok(s.hits.some((h) => h.id === "bill"), "small medical report always included");
  assert.ok(s.hits.reduce((n, h) => n + h.text.length, 0) <= 6000);

  // the schedule (maturity date, premium term) goes in even when the question's words are not in it
  const schedule = chunk("sched", "policy", "Annexure A Policy Schedule\nPolicy Commencement Date: 27/03/2024\nMaturity Date: 27/03/2034", { heading: "Policy Schedule" });
  const withSchedule = selectContext([...filler, schedule], { query: "when will I get my money back?", budget: 6000 });
  assert.ok(withSchedule.hits.some((h) => h.id === "sched"));
});

test("Tamil and Kannada: reply language, glossary, and product-advice refusal without an AI call", async () => {
  assert.match(buildSystemPrompt("ta"), /Reply in Tamil/);
  assert.match(buildSystemPrompt("ta"), /காத்திருப்பு காலம்/);
  assert.match(buildSystemPrompt("kn"), /Reply in Kannada/);
  assert.match(buildSystemPrompt("kn"), /ಕಾಯುವ ಅವಧಿ/);

  const store = createCaseStore();
  const c = store.create();
  const events = [];
  const boom = { stream: async () => assert.fail("LLM must not be called") };
  for (const [q, lang] of [["எந்த பாலிசி வாங்க வேண்டும்?", "ta"], ["ಯಾವ ಪಾಲಿಸಿ ಖರೀದಿಸಬೇಕು?", "kn"]]) {
    await answerQuestion({ store, caseId: c.id, message: q, language: lang, ai: { chat: boom }, emit: (e) => events.push(e) });
  }
  const texts = events.filter((e) => e.type === "token").map((e) => e.text);
  assert.match(texts[0], /பரிந்துரைக்க/);
  assert.match(texts[1], /ಶಿಫಾರಸು/);
});

test("system prompt: life policies vs hospital bills, waiting-period dates, member-specific rules", () => {
  const p = buildSystemPrompt("en");
  assert.match(p, /life, term, savings/);
  assert.match(p, /compare the policy start date with the admission\/treatment date/);
  assert.match(p, /only to the member the question or report is about/);
});

test("claim summary: short, claim-focused, built on the questions asked, masked, kept in memory not in the history", async () => {
  const store = createCaseStore();
  const c = store.create();
  await store.update(c.id, (cc) => {
    cc.policy = { fields: { insurer_or_scheme: "Demo Bharat", policy_or_card_number: "DBG/FF/2026/77812", phone: "9123456780" }, needs_review: [] };
  });
  await addDocument(store, c.id, { title: "Policy", kind: "policy", units: [{ page: 3, section: "SECTION 4. WAITING PERIODS", text: "SECTION 4. WAITING PERIODS\nJoint replacement: 24 months. Policy DBG/FF/2026/77812." }] });
  await addDocument(store, c.id, { title: "Discharge", kind: "medical", units: [{ page: 1, text: "Right total knee replacement on 06/09/2026. Call 9123456780." }] });
  await store.update(c.id, (cc) => {
    cc.history.push(
      { role: "user", text: "Is the knee replacement covered? Call me on 9123456780" }, { role: "assistant", text: "…" },
      { role: "user", text: "Which policy should I buy?", guardrail: "no_recommendations" }, { role: "assistant", text: "…", guardrail: "no_recommendations" },
    );
  });
  const seen = [];
  const events = [];
  await generateClaimSummary({ store, caseId: c.id, language: "kn", ai: { chat: fakeChat("## 1. ಪಾಲಿಸಿ\nPolicy <POLICY_1> [S1]", seen) }, emit: (e) => events.push(e) });

  for (const s of ["Policy at a glance", "Your case and questions", "Accident:", "Not covered", "Claim conditions and limits", "Documents to keep ready", "Whom to contact", "about 350 words"])
    assert.ok(seen[0].system.includes(s), s);
  assert.match(seen[0].system, /Reply in Kannada/);
  const turn = seen[0].messages.at(-1).text;
  assert.match(turn, /QUESTIONS ASKED\n- Is the knee replacement covered\? Call me on <MOBILE_1>/);
  assert.ok(!turn.includes("Which policy should I buy"), "refused product questions are left out");
  const sent = JSON.stringify(seen);
  assert.ok(!sent.includes("9123456780") && !sent.includes("DBG/FF/2026/77812"), "PII leaked to the AI");
  assert.match(sent, /Joint replacement: 24 months/);
  assert.match(sent, /knee replacement on 06\/09\/2026/);
  assert.equal(events[0].type, "sources");
  assert.equal(events.filter((e) => e.type === "token").map((e) => e.text).join(""), "## 1. ಪಾಲಿಸಿ\nPolicy DBG/FF/2026/77812 [S1]");
  assert.equal(store.get(c.id).history.length, 4); // nothing added to the chat history
  assert.equal(store.get(c.id).summary.text, "## 1. ಪಾಲಿಸಿ\nPolicy DBG/FF/2026/77812 [S1]");

  const pdf = summaryPdfInput(store.get(c.id));
  assert.equal(pdf.markdown, "## 1. ಪಾಲಿಸಿ\nPolicy DBG/FF/2026/77812"); // [S#] markers mean nothing without the passages
  assert.match(pdf.subtitle, /Demo Bharat · DBG\/FF\/2026\/77812 · Made on/);
  assert.match(pdf.footer, /Not saved anywhere/);
});

test("read aloud: no citations or markdown, and numbers are not sent to the speech service", () => {
  const c = { pii_map: {}, policy: { fields: { policy_or_card_number: "DBG/FF/2026/77812" } } };
  const t = speakableText("## Policy\n- **Policy** DBG/FF/2026/77812 [S1], call 91234 56780 [S2, S3].", "te", c);
  assert.equal(t, "Policy\nPolicy తెరపై చూపిన నంబర్, call తెరపై చూపిన నంబర్.");
});

test("TTS: raw PCM from the service is wrapped as WAV; a failing model falls back to the next", async () => {
  const pcm = Buffer.alloc(480);
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes("first")) return { ok: false, status: 503, json: async () => ({ error: { message: "overloaded" } }) };
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcm.toString("base64") } }] } }] }) };
  };
  const tts = createTextToSpeech({ apiKey: "k", models: ["first", "second"], fetchImpl });
  const { audio, mimeType } = await tts.speak("hello", { language: "en" });
  assert.equal(calls.length, 2);
  assert.equal(mimeType, "audio/wav");
  assert.equal(audio.subarray(0, 4).toString(), "RIFF");
  assert.equal(audio.readUInt32LE(24), 24000);
  assert.equal(audio.length, 44 + pcm.length);
});

// ---------- HTTP: report, voice in, voice out ----------
let server;
let base;
const heard = [];
const spoken = [];
const rendered = [];
before(async () => {
  const app = express();
  app.use(express.json());
  const ai = {
    embedder: null,
    chat: fakeChat("## 1. Policy at a glance\n- Sum insured Rs 3,00,000 [S1]"),
    stt: { available: true, transcribe: async (buf, mime, opts) => (heard.push({ bytes: buf.length, mime, ...opts }), "ಯಾವುದು ಕವರ್ ಆಗುವುದಿಲ್ಲ?") },
    tts: { available: true, speak: async (text, opts) => (spoken.push({ text, ...opts }), { audio: Buffer.from("RIFFfake"), mimeType: "audio/wav" }) },
  };
  const ocr = async () => ({ source: "pdf_text", pages: 1, policy_or_card_number: "DBG/FF/2026/77812", needs_review: [], full_text_chunks: [{ page: 1, section: "Benefits", text: "Sum insured Rs 3,00,000 for the family." }] });
  const renderPdf = async (input) => (rendered.push(input), Buffer.from("%PDF-1.7 fake"));
  app.use("/api/sessions", createCaseChatRouter({ deps: { store: createCaseStore(), ocr, ai, renderPdf } }));
  await new Promise((r) => (server = app.listen(0, "127.0.0.1", r)));
  base = `http://127.0.0.1:${server.address().port}/api/sessions`;
});
after(() => server.close());
const json = { "content-type": "application/json" };

test("HTTP: claim summary streams and downloads as PDF; voice needs consent, is transcribed in the chosen language; speak returns audio", async () => {
  const { id } = await (await fetch(base, { method: "POST", headers: json, body: "{}" })).json();
  const audio = () => {
    const fd = new FormData();
    fd.append("audio", new Blob([Buffer.alloc(4000)], { type: "audio/webm" }), "q.webm");
    return fd;
  };
  assert.equal((await fetch(`${base}/${id}/transcribe?language=kn`, { method: "POST", body: audio() })).status, 403); // no consent yet
  await fetch(`${base}/${id}/consent`, { method: "POST", headers: json, body: JSON.stringify({ agreed: true }) });

  const empty = await (await fetch(`${base}/${id}/summary`, { method: "POST", headers: json, body: "{}" })).text();
  assert.match(empty, /event: error[\s\S]*Upload the policy/);
  assert.equal((await fetch(`${base}/${id}/summary.pdf`)).status, 404); // no summary made yet

  const fd = new FormData();
  fd.append("files", new Blob([Buffer.from("%PDF-1.4 fake")], { type: "application/pdf" }), "policy.pdf");
  assert.equal((await fetch(`${base}/${id}/documents?kind=policy`, { method: "POST", body: fd })).status, 201);
  const report = await (await fetch(`${base}/${id}/summary`, { method: "POST", headers: json, body: JSON.stringify({ language: "en" }) })).text();
  const tokens = [...report.matchAll(/^event: token\ndata: (.*)$/gm)].map((m) => JSON.parse(m[1]).text).join("");
  assert.match(report, /^event: sources/);
  assert.equal(tokens, "## 1. Policy at a glance\n- Sum insured Rs 3,00,000 [S1]");
  assert.match(report, /event: done/);
  const pdf = await fetch(`${base}/${id}/summary.pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get("content-type"), "application/pdf");
  assert.match(pdf.headers.get("content-disposition"), /attachment; filename="RuralCare-claim-summary-\d{4}-\d{2}-\d{2}\.pdf"/);
  assert.equal(rendered[0].markdown, "## 1. Policy at a glance\n- Sum insured Rs 3,00,000");

  const t = await fetch(`${base}/${id}/transcribe?language=kn`, { method: "POST", body: audio() });
  assert.equal(t.status, 200);
  assert.equal((await t.json()).text, "ಯಾವುದು ಕವರ್ ಆಗುವುದಿಲ್ಲ?");
  assert.equal(heard[0].language, "kn");
  assert.equal(heard[0].mime, "audio/webm");
  const notAudio = new FormData();
  notAudio.append("audio", new Blob(["x"], { type: "text/plain" }), "x.txt");
  assert.equal((await fetch(`${base}/${id}/transcribe`, { method: "POST", body: notAudio })).status, 400);

  const s = await fetch(`${base}/${id}/speak`, { method: "POST", headers: json, body: JSON.stringify({ text: "Policy DBG/FF/2026/77812 is active [S1].", language: "ta" }) });
  assert.equal(s.status, 200);
  assert.equal(s.headers.get("content-type"), "audio/wav");
  assert.equal(spoken[0].language, "ta");
  assert.ok(!spoken[0].text.includes("77812") && !spoken[0].text.includes("[S1]"));
  assert.equal((await fetch(`${base}/${id}/speak`, { method: "POST", headers: json, body: JSON.stringify({ text: " " }) })).status, 400);
});

test("chat chain: a model that hangs without sending anything is abandoned and the next one answers", async () => {
  const { createChatChain } = await import("../ai.js");
  const hang = { name: "gemini", model: "stuck", async *stream({ signal }) { await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))); } };
  const backup = { name: "groq", model: "ok", async *stream() { yield "answer"; } };
  let out = "";
  const t0 = Date.now();
  const r = await createChatChain([hang, backup], { firstTokenTimeoutMs: 50 }).stream({ system: "", messages: [], onToken: (t) => (out += t) });
  assert.equal(r.provider, "groq:ok");
  assert.equal(out, "answer");
  assert.ok(Date.now() - t0 < 1000, "no retry of a hung model");
});

test("chat chain: an answer that breaks off midway is thrown away and written again by the next model", async () => {
  const { createChatChain } = await import("../ai.js");
  const flaky = { name: "gemini", model: "busy", async *stream() { yield "Half an ans"; throw Object.assign(new Error("high demand"), { status: 503 }); } };
  const backup = { name: "gemini", model: "lite", async *stream() { yield "Full answer."; } };
  let out = "";
  let resets = 0;
  const r = await createChatChain([flaky, backup]).stream({ system: "", messages: [], onToken: (t) => (out += t), onReset: () => ((out = ""), resets++) });
  assert.equal(r.provider, "gemini:lite");
  assert.equal(out, "Full answer.");
  assert.equal(resets, 1);
  await assert.rejects(createChatChain([flaky, backup]).stream({ system: "", messages: [], onToken: () => {} }), /high demand/); // no onReset: error as before
});
