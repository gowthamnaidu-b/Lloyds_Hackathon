#!/usr/bin/env node
// Run policy research from the terminal (needs keys in the repo-root .env):
//   npm run research -w apps/api -- --provider "Star Health" --policy "P/1234/2026/000001" --mobile 9876543210 --plan "Family Health Optima"
// Progress goes to stderr, the result JSON to stdout (pipe to a file with > out.json).

import { parseArgs } from "node:util";
import { researchPolicy, ResearchInputError } from "./index.js";

const { values } = parseArgs({
  options: {
    provider: { type: "string" },
    policy: { type: "string" },
    mobile: { type: "string" },
    plan: { type: "string" },
    type: { type: "string" },
    steps: { type: "string" },
  },
});

const icons = { start: "▶", discover: "🌐", site: "🏢", step: "·", search: "🔎", fetch: "📄", finding: "✓", portal: "🔗", fallback: "↪", retry: "⏳", blocked: "⛔", warning: "!", done: "■" };

function describe(e) {
  switch (e.type) {
    case "start": return `research ${e.provider}${e.plan ? ` / ${e.plan}` : ""}`;
    case "discover": return e.stage === "search" ? `finding official site of ${e.name}` : e.stage === "verify" ? `checking ${e.sites.join(", ")}` : `looking for download-policy page on ${e.site}`;
    case "site": return `official site: ${e.site} (${e.confidence})`;
    case "step": return `step ${e.step}/${e.of} via ${e.llm}`;
    case "search": return `search: ${e.query}`;
    case "fetch": return `read: ${e.url}`;
    case "finding": return `${e.key} = ${e.value}${e.official ? "" : " (non-official source)"}${e.evidenceVerified ? "" : " (quote not verified)"}`;
    case "portal": return `portal: ${e.url}`;
    case "fallback": return `LLM ${e.from} → ${e.to} (${e.reason})`;
    case "retry": return `${e.provider} busy (${e.reason}), retry ${e.attempt} in ${Math.round(e.waitMs / 1000)}s`;
    case "blocked": return `blocked ${e.what}: ${e.reason.join(", ")}`;
    case "warning": return `${e.tool}: ${e.message}`;
    case "done": return `${e.status}: ${e.terms} terms, ${e.sources} sources`;
    default: return JSON.stringify(e);
  }
}

try {
  const result = await researchPolicy(
    { provider: values.provider, policyNumber: values.policy, mobile: values.mobile, planName: values.plan, policyType: values.type },
    { maxSteps: values.steps ? Number(values.steps) : undefined, emit: (e) => process.stderr.write(`${icons[e.type] ?? "-"} ${describe(e)}\n`) },
  );
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} catch (err) {
  if (err instanceof ResearchInputError) {
    for (const e of err.errors) process.stderr.write(`✗ ${e.field}: ${e.message}\n`);
    process.exit(2);
  }
  process.stderr.write(`✗ ${err.message}\n`);
  if (err.cause) process.stderr.write(`  cause: ${err.cause.status ?? ""} ${String(err.cause.message ?? err.cause).slice(0, 400)}\n`);
  process.exit(1);
}
