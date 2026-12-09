// End-to-end answer-quality check with an LLM as judge.
//
//   npm run ocr & npm start            (the app must be running)
//   node --env-file=.env eval/judge.mjs [--base http://localhost:4100] [--case B] [--out eval/results]
//   node --env-file=.env eval/judge.mjs --rejudge eval/results/<run>.json   (score saved answers again, no app needed)
//
// For every case in eval/cases.json it drives the real HTTP API exactly like the chat page
// (new session → consent → upload policy → upload reports → ask each question), then a judge
// model that is NOT the answering model (Groq gpt-oss-120b by default; JUDGE_MODEL overrides)
// scores each answer against the ground truth. Also checks, without any LLM, whether the
// passages the app retrieved contain the words the answer needs (retrieval check).
// Writes <out>/<timestamp>.json and .md. Sample files are fictional (samples/).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Groq from "groq-sdk";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith("--") ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const BASE = args.base ?? process.env.EVAL_BASE ?? "http://localhost:4100";
const OUT = path.resolve(root, args.out ?? "eval/results");
const ONLY = args.case;
const PAUSE_MS = Number(args.pause ?? 4000); // stay inside free-tier requests-per-minute
const JUDGE_MODEL = process.env.JUDGE_MODEL ?? "openai/gpt-oss-120b";
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY, timeout: 90000, maxRetries: 1 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MIME = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };

async function api(p, opts = {}) {
  const r = await fetch(`${BASE}/api/sessions${p}`, opts);
  return r;
}
async function json(p, body) {
  const r = await api(p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) throw new Error(`${p}: ${r.status} ${d.message}`);
  return d;
}
async function upload(sid, kind, files) {
  const fd = new FormData();
  for (const f of files) {
    const buf = fs.readFileSync(path.join(root, "samples", f));
    fd.append("files", new Blob([buf], { type: MIME[path.extname(f).toLowerCase()] }), f);
  }
  const t = Date.now();
  const r = await api(`/${sid}/documents?kind=${kind}`, { method: "POST", body: fd });
  const d = await r.json();
  if (!r.ok) throw new Error(`upload ${files}: ${r.status} ${d.message}`);
  return { secs: (Date.now() - t) / 1000, added: d.added };
}

/** One chat turn over SSE → { answer, sources, provider, error } */
async function ask(sid, message, language) {
  let r;
  try {
    r = await api(`/${sid}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, language }), signal: AbortSignal.timeout(300000) });
  } catch (err) {
    return { answer: "", sources: [], provider: null, error: `request failed: ${err.message}` };
  }
  if (!r.ok) return { error: `${r.status} ${(await r.json()).message}` };
  const text = await r.text().catch((err) => `event: error\ndata: ${JSON.stringify({ message: `stream failed: ${err.message}` })}\n\n`);
  let answer = "", sources = [], provider = null, error = null;
  for (const block of text.split("\n\n")) {
    const ev = /^event: (.*)$/m.exec(block)?.[1];
    const data = /^data: (.*)$/m.exec(block)?.[1];
    if (!ev || !data) continue;
    const d = JSON.parse(data);
    if (ev === "token") answer += d.text;
    else if (ev === "reset") answer = "";
    else if (ev === "sources") sources = d.sources;
    else if (ev === "done") provider = d.provider;
    else if (ev === "error") error = d.message;
  }
  return { answer, sources, provider, error };
}

const LANG = { en: "English", te: "Telugu", hi: "Hindi", ta: "Tamil", kn: "Kannada" };
const JUDGE_SYSTEM = `You are a strict evaluator of an insurance help chatbot for rural Indian families.
The chatbot must answer ONLY from the customer's own uploaded documents (policy + medical reports), cite sources like [S1],
never promise claim approval, never recommend products, and reply in the requested language in simple words.
You get the full text of the customer's DOCUMENTS (the only allowed source of facts), the QUESTION, the GROUND TRUTH
(facts a correct answer must contain; written in English even when the answer should be in another language),
MUST_NOT (statements that make an answer wrong) and the chatbot's ANSWER. Judge meaning, not wording; numbers must
match (Rs 5,000 = ₹5,000 = 5000 rupees). Arithmetic the chatbot does from document numbers is allowed if correct.
Policy numbers and phone numbers may appear as stated in the documents. The closing line "This is only a guide. The
insurer/TPA decides the final claim." is required app behaviour, not an invented fact. Markers like [S3] cite numbered
passages of these documents that you do not see: ignore them, never count them as errors or invented sources.
Return JSON only:
{"relevance":1-5,"correctness":1-5,"faithfulness":1-5,"language_ok":true|false,"missing_facts":["..."],"wrong_or_invented":["..."],"must_not_violated":["..."],"verdict":"pass"|"fail","reason":"one sentence"}
relevance: does it answer THIS question (5) or drift into unrelated policy text (1)?
correctness: how many ground-truth facts are present and right (5 = all, 1 = none or wrong).
faithfulness: 5 = every fact is in the DOCUMENTS; lower for invented numbers, rules or list items (check the DOCUMENTS).
verdict is "pass" only if relevance>=4, correctness>=4, faithfulness>=4, language_ok and no must_not violated.`;

/** What the documents really say (eval/reference/<file>.txt, written by samples/make_samples.py). */
function referenceText(c) {
  return [...c.policy, ...c.reports]
    .map((f) => `### ${f}\n${fs.readFileSync(path.join(root, "eval/reference", `${f}.txt`), "utf8")}`)
    .join("\n\n");
}

async function judge(q, res, docs) {
  const user = `DOCUMENTS:\n${docs}\n\nQUESTION (${LANG[q.lang ?? "en"]} answer expected): ${q.q}
GROUND TRUTH:\n${q.expect.map((e) => `- ${e}`).join("\n")}
MUST_NOT:\n${(q.must_not ?? []).map((e) => `- ${e}`).join("\n") || "- (none)"}
ANSWER:\n${res.answer || `(no answer: ${res.error})`}`;
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await groq.chat.completions.create({
        model: JUDGE_MODEL,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [{ role: "system", content: JUDGE_SYSTEM }, { role: "user", content: user }],
      });
      return JSON.parse(r.choices[0].message.content);
    } catch (err) {
      // A daily cap ("tokens per day") resets in hours: stop retrying; --rejudge the saved answers later.
      if (attempt >= 4 || /per day|\(TPD\)|\(RPD\)/.test(String(err.message))) return { verdict: "error", reason: `judge failed: ${err.message}` };
      await sleep((err.status === 429 ? 15000 : 3000) * (attempt + 1));
    }
  }
}

/** Retrieval check (no LLM): each expected word appears in at least one retrieved passage. */
function retrievalHit(q, res) {
  if (!q.retrieve?.length) return null;
  const hay = res.sources.map((s) => s.snippet).join("\n").toLowerCase();
  return q.retrieve.every((w) => hay.includes(w.toLowerCase()));
}

async function runCase(c) {
  console.log(`\n=== ${c.id}`);
  const { id: sid } = await json("", { language: "en" });
  await json(`/${sid}/consent`, { agreed: true });
  const uploads = [await upload(sid, "policy", c.policy)];
  for (const r of c.reports) uploads.push(await upload(sid, "medical", [r]));
  for (const u of uploads) for (const a of u.added) console.log(`  upload ${a.kind} ${a.name}: ${a.chunks} chunks, ${u.secs.toFixed(1)}s${a.warnings.length ? `  ⚠ ${a.warnings.join(" | ")}` : ""}`);
  const results = [];
  const docs = referenceText(c);
  for (const q of c.questions) {
    let res;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await ask(sid, q.q, q.lang ?? "en");
      if (!/busy|quota/i.test(res.error ?? "")) break;
      await sleep(30000);
    }
    const verdict = await judge(q, res, docs);
    const hit = retrievalHit(q, res);
    results.push({ q: q.q, lang: q.lang ?? "en", answer: res.answer, error: res.error, provider: res.provider, sources: res.sources, retrieval_hit: hit, judge: verdict });
    console.log(`  [${verdict.verdict === "pass" ? "PASS" : verdict.verdict.toUpperCase()}] r${verdict.relevance}/c${verdict.correctness}/f${verdict.faithfulness}${hit === false ? " retrieval-miss" : ""} ${res.provider ?? ""} — ${q.q}`);
    if (verdict.verdict !== "pass") console.log(`         ${verdict.reason}`);
    await sleep(PAUSE_MS);
  }
  await api(`/${sid}`, { method: "DELETE" });
  return { id: c.id, uploads: uploads.flatMap((u) => u.added.map((a) => ({ ...a, secs: u.secs }))), results };
}

function markdown(run) {
  const all = run.cases.flatMap((c) => c.results);
  const pass = all.filter((r) => r.judge.verdict === "pass").length;
  const avg = (k) => (all.reduce((s, r) => s + (r.judge[k] ?? 0), 0) / all.length).toFixed(2);
  const retr = all.filter((r) => r.retrieval_hit !== null);
  const lines = [
    `# RuralCare answer evaluation — ${run.at}`,
    "",
    `Judge: ${run.judge_model}. Server: ${run.base}.`,
    "",
    `**${pass}/${all.length} passed** · relevance ${avg("relevance")} · correctness ${avg("correctness")} · faithfulness ${avg("faithfulness")} · retrieval hits ${retr.filter((r) => r.retrieval_hit).length}/${retr.length}`,
    "",
  ];
  for (const c of run.cases) {
    lines.push(`## ${c.id}`, "", "| Upload | Chunks | Secs | Warnings |", "|---|---|---|---|");
    for (const u of c.uploads) lines.push(`| ${u.kind} ${u.name} | ${u.chunks} | ${u.secs.toFixed(1)} | ${u.warnings.join("; ")} |`);
    lines.push("");
    for (const r of c.results) {
      const j = r.judge;
      lines.push(`### ${j.verdict === "pass" ? "✅" : "❌"} ${r.q}`, "", `r${j.relevance} c${j.correctness} f${j.faithfulness} · language ${j.language_ok ? "ok" : "WRONG"} · retrieval ${r.retrieval_hit ?? "n/a"} · ${r.provider ?? r.error}`, "");
      if (j.verdict !== "pass") lines.push(`> ${j.reason}`, "");
      for (const [k, label] of [["missing_facts", "Missing"], ["wrong_or_invented", "Wrong/invented"], ["must_not_violated", "Must-not violated"]]) if (j[k]?.length) lines.push(`- **${label}:** ${j[k].join("; ")}`);
      lines.push("", "<details><summary>Answer</summary>", "", r.answer || `(error: ${r.error})`, "", "</details>", "");
    }
  }
  return lines.join("\n");
}

const cases = JSON.parse(fs.readFileSync(path.join(root, "eval/cases.json"), "utf8")).cases.filter((c) => !ONLY || c.id.startsWith(ONLY));
const run = { at: new Date().toISOString(), base: BASE, judge_model: JUDGE_MODEL, cases: [] };
if (args.rejudge) {
  const old = JSON.parse(fs.readFileSync(path.resolve(root, args.rejudge), "utf8"));
  run.base = `${old.base} (answers from ${old.at}, re-judged)`;
  for (const oc of old.cases) {
    const c = cases.find((x) => x.id === oc.id);
    if (!c) continue;
    const docs = referenceText(c);
    console.log(`\n=== ${c.id} (re-judge)`);
    for (const r of oc.results) {
      const q = c.questions.find((x) => x.q === r.q);
      r.judge = await judge(q, r, docs);
      r.retrieval_hit = retrievalHit(q, r);
      console.log(`  [${r.judge.verdict === "pass" ? "PASS" : String(r.judge.verdict).toUpperCase()}] r${r.judge.relevance}/c${r.judge.correctness}/f${r.judge.faithfulness} — ${r.q}`);
      await sleep(1500);
    }
    run.cases.push(oc);
  }
} else {
  for (const c of cases) {
    try {
      run.cases.push(await runCase(c));
    } catch (err) {
      console.error(`  case failed: ${err.message}`);
      run.cases.push({ id: c.id, uploads: [], results: [], error: err.message });
    }
  }
}
fs.mkdirSync(OUT, { recursive: true });
const stamp = run.at.replace(/[:.]/g, "-").slice(0, 19);
fs.writeFileSync(path.join(OUT, `${stamp}.json`), JSON.stringify(run, null, 2));
fs.writeFileSync(path.join(OUT, `${stamp}.md`), markdown(run));
const all = run.cases.flatMap((c) => c.results);
console.log(`\n${all.filter((r) => r.judge.verdict === "pass").length}/${all.length} passed → ${path.relative(root, path.join(OUT, `${stamp}.md`))}`);
