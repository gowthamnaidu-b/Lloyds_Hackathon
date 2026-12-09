// Policy research: policy number + provider + registered mobile
//   -> public plan terms (with sources) + how to fetch the policy copy from the official portal.
// See README.md in this folder for the design, privacy rules and keys.

import { runResearchAgent } from "./agent.js";
import { fetchPage as defaultFetchPage } from "./fetchPage.js";
import { maskTail, validateInput } from "./input.js";
import { createLLMFromEnv } from "./llm.js";
import { isAllowedForSite } from "./discover.js";
import { getProviderDirectory } from "./directory.js";
import { createPiiGuard } from "./privacy.js";
import { GENERAL_OFFICIAL_DOMAINS, isGovHost } from "./sites.js";
import { createSearchFromEnv } from "./search.js";
import { coerceValue, TERM_KEYS } from "./terms.js";
import { createToolbox } from "./tools.js";

export { validateInput } from "./input.js";
export { AllProvidersBusyError } from "./llm.js";

export const DISCLAIMER =
  "These are general terms of the plan from public sources. This customer's policy schedule may differ (sum insured, members, dates, add-ons). Staff must check and confirm before saving.";

export class ResearchInputError extends Error {
  constructor(errors) {
    super("Invalid input.");
    this.code = "invalid_input";
    this.errors = errors;
  }
}

const squash = (s) => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const rank = (f) => (f.official_source ? 2 : 0) + (f.evidence_verified ? 1 : 0) + f.confidence;

function buildTerms(findings) {
  const byKey = new Map();
  for (const f of findings) {
    const value = coerceValue(f.key, f.value);
    if (value === undefined) continue;
    const entry = {
      value,
      raw: f.value,
      provenance: "web_lookup",
      source_url: f.source_url,
      source_title: f.source_title,
      official_source: f.official_source,
      evidence: f.evidence,
      evidence_from: f.evidence_from,
      evidence_verified: f.evidence_verified,
      confidence: f.confidence,
    };
    if (!byKey.has(f.key)) byKey.set(f.key, []);
    byKey.get(f.key).push(entry);
  }

  const terms = {};
  for (const [key, entries] of byKey) {
    if (TERM_KEYS[key].kind === "list") {
      const seen = new Map();
      for (const e of entries) {
        const k = squash(e.value);
        if (!seen.has(k) || rank(e) > rank(seen.get(k))) seen.set(k, e);
      }
      terms[key] = { items: [...seen.values()] };
    } else {
      const best = [...entries].sort((a, b) => rank(b) - rank(a))[0];
      const conflicts = entries.filter((e) => squash(e.value) !== squash(best.value));
      terms[key] = conflicts.length ? { ...best, conflicting_values: conflicts.map((c) => ({ value: c.value, source_url: c.source_url })) } : best;
    }
  }
  return terms;
}

function nextSteps(portal, providerName) {
  const steps = [];
  if (portal) {
    steps.push(
      portal.kind === "homepage"
        ? `Open the official ${providerName} website (${portal.official_url}) with the beneficiary and look for "Download policy" or "Policy copy".`
        : `Open ${portal.official_url} with the beneficiary${portal.official ? "" : ` (check it is the real ${providerName} site first)`}.`,
    );
    steps.push("Type the policy number and registered mobile on the insurer's page. The beneficiary reads out the OTP from their phone; enter it only on the insurer's site, never in RuralCare.");
  } else {
    steps.push(`Call the ${providerName} helpline or visit the branch to get a copy of the policy schedule.`);
  }
  steps.push("Download the policy schedule / e-card PDF and upload it in RuralCare to read the customer's own details (sum insured, members, dates).");
  steps.push("Review the plan terms below and confirm the ones that match before saving.");
  return steps;
}

/**
 * @param {object} rawInput  { policyNumber, provider, mobile, planName?, policyType? }
 * @param {object} [options] { env, emit(event), signal, maxSteps, deps: { llm, search, fetchPage, providerDirectory } }
 */
export async function researchPolicy(rawInput, options = {}) {
  const { env = process.env, emit = () => {}, signal, deps = {} } = options;
  const maxSteps = options.maxSteps ?? (Number(env.RESEARCH_MAX_STEPS) || 12);
  const startedAt = new Date();

  const { ok, errors, value: input } = validateInput(rawInput);
  if (!ok) throw new ResearchInputError(errors);

  const piiGuard = createPiiGuard({ policyNumber: input.policyNumber, mobile: input.mobile });
  if (input.planName && piiGuard.check(input.planName).length)
    throw new ResearchInputError([{ field: "planName", message: "Plan name must not contain the policy number or a phone number." }]);

  const llm =
    deps.llm ?? createLLMFromEnv(env, { onFallback: (e) => emit({ type: "fallback", ...e }), onRetry: (e) => emit({ type: "retry", ...e }) });
  const search = deps.search ?? createSearchFromEnv(env);
  const fetchPage = deps.fetchPage ?? defaultFetchPage;
  const directory = deps.providerDirectory ?? getProviderDirectory();
  emit({ type: "start", provider: input.providerName, plan: input.planName });

  // 1. Find the provider's official site from its name (cached after the first time).
  let site = null;
  try {
    site = await directory.resolve(input.providerInput, { search, fetchPage, signal, emit });
  } catch (err) {
    if (signal?.aborted) throw err;
    emit({ type: "warning", tool: "discover", message: err.message });
  }
  const trusted = site && (site.confidence !== "low" || site.confirmed_by_staff);
  if (site) emit({ type: "site", site: site.site, confidence: site.confirmed_by_staff ? "staff_confirmed" : site.confidence });

  // 2. Research the plan terms, preferring that site and regulator / government sources.
  const officialDomains = [
    ...new Set([...(trusted ? [site.site] : []), ...(trusted && isGovHost(site.site) ? ["gov.in", "nic.in"] : []), ...GENERAL_OFFICIAL_DOMAINS]),
  ];
  const excerptChars = Number(env.RESEARCH_EXCERPT_CHARS) || 6000;
  const toolbox = createToolbox({ search, fetchPage, piiGuard, officialDomains, emit, signal, excerptChars });

  // Only non-personal fields go to the agent (FR-POL-5): provider, plan name, type.
  const target = { providerName: input.providerName, planName: input.planName, policyType: input.policyType, officialDomains };

  const run = await runResearchAgent({ target, llm, toolbox, maxSteps, emit, signal });
  const s = toolbox.state;
  // Out of quota before anything useful was found: surface it as "busy" (503) rather than an empty result.
  if (run.stopReason === "ai_busy" && !s.findings.length && !s.portal) throw run.error;
  const warnings = [];
  if (run.stopReason === "ai_busy") warnings.push("AI quota ran out before the research finished. Results are partial; try again later for more.");
  if (run.stopReason === "step_budget") warnings.push("Step limit reached before the research finished. Results are partial.");

  const sources = [];
  const seen = new Set();
  for (const p of s.pages.values()) {
    if (seen.has(p.url)) continue;
    seen.add(p.url);
    sources.push({ url: p.url, title: p.title, official: p.official, type: p.contentType, used: s.findings.some((f) => f.source_url === p.url) });
  }
  for (const p of s.snippets.values()) {
    if (seen.has(p.url) || !s.findings.some((f) => f.source_url === p.url)) continue;
    seen.add(p.url);
    sources.push({ url: p.url, title: p.title, official: p.official, type: "search_snippet", used: true });
  }

  // 3. Portal: staff-verified > found by the agent now > found earlier > provider homepage.
  //    Only pages on the provider's own site are kept or redirected to.
  let portal = null;
  if (site) {
    if (s.portal && trusted) directory.savePortal(site.site, s.portal);
    const v = directory.view(directory.get(site.site), input.providerName);
    portal = { ...v, official_url: v.url, official: Boolean(trusted) };
  }
  if (s.portal && !(site && isAllowedForSite(s.portal.official_url, site.site)))
    warnings.push(`A portal page was found outside the provider's site (${s.portal.official_url}); it was not used.`);
  if (site && !trusted) warnings.push("Not sure which website is the provider's official one. Staff should choose from the candidates.");
  if (!site) warnings.push("Could not find the provider's official website. Check the provider name or ask the beneficiary for the helpline.");

  const terms = buildTerms(s.findings);
  const result = {
    status: run.finished ? "complete" : "partial",
    stop_reason: run.stopReason,
    warnings,
    requires_staff_confirmation: true,
    disclaimer: DISCLAIMER,
    lookup: {
      provider_input: input.providerInput,
      provider_name: input.providerName,
      provider_site: site?.site ?? null,
      provider_site_confidence: site ? (site.confirmed_by_staff ? "staff_confirmed" : site.confidence) : null,
      plan_name: input.planName,
      policy_type: input.policyType,
      policy_number_masked: input.policyNumber ? maskTail(input.policyNumber) : null,
      mobile_masked: input.mobile ? maskTail(input.mobile) : null,
    },
    summary: s.summary || (Object.keys(terms).length ? "" : "No plan terms could be confirmed from official sources."),
    terms,
    not_found: s.notFound,
    portal_access: portal,
    next_steps: nextSteps(portal, input.providerName),
    sources,
    rejected_findings: s.rejected,
    meta: {
      started_at: startedAt.toISOString(),
      duration_ms: Date.now() - startedAt.getTime(),
      steps: run.steps,
      max_steps: maxSteps,
      llm: llm.used ?? [],
      search_provider: s.searchProvider,
      queries: s.queries,
    },
  };
  emit({ type: "done", status: result.status, terms: Object.keys(terms).length, sources: sources.length });
  return result;
}
