// Find a provider's official website and its "download policy / customer portal" page
// from just the name the user typed — no hard-coded provider list.
//
// Because we redirect people to the result, a fake or look-alike site is the main risk.
// A site is only trusted ("high"/"medium") when several independent signals agree:
//   - it ranks for "<name> official website" (aggregators, news, social sites excluded)
//   - its domain matches the name (exact label beats "contains")
//   - its homepage shows an IRDAI registration (every Indian insurer must) or it is a .gov.in site
// Otherwise it comes back "low" with candidates for staff to choose from.

import { createPiiGuard } from "./privacy.js";
import { compactNames, hostOf, isGovHost, NOT_PROVIDER_SITES, siteOf } from "./sites.js";

const IRDAI_RE = /\birdai?\b[^.\n]{0,60}?\b(reg(?:istration|n|d)?\.?|registered)\b|\b(reg(?:istration|n|d)?\.?)\s*(no|number|code)\.?\s*[:\-]?\s*\d{2,4}\b[^.\n]{0,60}?\birdai?\b/i;

// What a "get my policy" page looks like, strongest first.
// \b matters: without it "insurancE Policy" reads as "e-policy".
const PORTAL_PATTERNS = [
  [/\bdownload\W*(your\W*|my\W*)?(e\W?)?polic|\bpolic(y|ies)\W*(copy|download|document|pdf|soft\W*copy)\b|\be\W?polic(y|ies)\b|\bduplicate\W*policy|\breprint\b/i, 50],
  [/\b(download|get|print)\W*(your\W*|my\W*)?(e\W?|health\W*|ayushman\W*|abha\W*)?card\b|\be\W?card\b/i, 45],
  [/policy\W*status|track\W*(your\W*)?policy|policy\W*details|view\W*policy|policy\W*enquiry/i, 30],
  [/self\W*service|customer\W*portal|my\W*account|customer\W*login|policy\W*holder|policyholder|e\W?services|online\W*services|beneficiary/i, 22],
  [/\blog\W*in\b|sign\W*in/i, 10],
  [/customer\W*(service|care|support)|service\W*request|help\W*desk/i, 5],
];
const NOT_PORTAL = /buy|quote|premium\W*calculator|career|job|blog|news|press|investor|agent\W*login|advisor|partner|vendor|hospital|provider\W*login|tpa\W*login|claim\W*intimation|empanel/i;
// Company policy documents ("Privacy policy", "Grievance redressal policy") are not policy downloads.
const COMPANY_POLICY_DOC = /(privacy|cookie|grievance|redressal|refund|cancellation|underwriting|investment|board|cyber|security|whistle|anti\W*\w+|csr|dividend|remuneration|disclosure|stewardship|outsourcing|moratorium)\W*polic/i;

export function portalScore(text, url) {
  if (/\.pdf(\?|#|$)/i.test(String(url ?? ""))) return 0; // a portal is a page you log in to, not a document
  const s = `${text ?? ""} ${decodeURIComponent(String(url ?? "")).replace(/[-_/]/g, " ")}`;
  if (COMPANY_POLICY_DOC.test(s)) return 0;
  let score = 0;
  for (const [re, w] of PORTAL_PATTERNS) if (re.test(s)) score = Math.max(score, w);
  if (score && NOT_PORTAL.test(s)) score -= 15;
  return score;
}

const resultHost = (r) => {
  const h = hostOf(r.url);
  // Gemini grounding returns redirect URLs whose title is the real domain.
  if (h === "vertexaisearch.cloud.google.com") return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(r.title ?? "") ? r.title.toLowerCase().replace(/^www\./, "") : "";
  return h;
};

/** Is `url` somewhere we may send people for a provider whose site is `site`? */
export function isAllowedForSite(url, site) {
  const host = hostOf(url);
  if (!host || !site) return false;
  if (siteOf(host) === site || host === site || host.endsWith(`.${site}`)) return true;
  // Government schemes often split across gov.in hosts (pmjay.gov.in vs beneficiary.nha.gov.in);
  // gov.in / nic.in can only be registered by government bodies.
  return isGovHost(site) && isGovHost(host);
}

function nameMatch(label, names) {
  if (!label) return 0;
  if (label === names.full || label === names.core) return 40;
  for (const n of [names.full, names.core]) if (n.length >= 3 && label.includes(n)) return label.startsWith(n) ? 25 : 18;
  if (label.length >= 4 && (names.full.includes(label) || names.core.includes(label))) return 20;
  return 0;
}

/**
 * Does the text name THIS provider? The whole brand must appear (spaces/punctuation ignored):
 * "IndiaFirst Life" matches "indiafirstlife" but LIC's page, which merely contains the words
 * "India", "first" and "life", does not.
 */
function textMatchesName(text, names) {
  const squashed = String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  return [names.full, names.core].some((n) => n.length >= 3 && squashed.includes(n));
}

/**
 * @returns {Promise<null | { site, homepage, site_title, confidence: "high"|"medium"|"low", reasons: string[],
 *           candidates: object[], portal: { url, label, score, source } | null }>}
 */
export async function discoverProvider(name, { search, fetchPage, signal, emit = () => {} }) {
  const typed = String(name ?? "").trim().slice(0, 120);
  const names = compactNames(typed);
  if (!names.full) return null;
  // The provider field must not carry identifiers into a search engine.
  if (createPiiGuard({}).check(typed).length) throw Object.assign(new Error("Provider name contains a phone or ID number."), { code: "pii_in_provider" });

  emit({ type: "discover", stage: "search", name: typed });
  const { results } = await search.search(`${typed} official website`, { maxResults: 10, signal });

  const cands = new Map();
  results.forEach((r, i) => {
    const host = resultHost(r);
    const site = siteOf(host);
    if (!site || NOT_PROVIDER_SITES.has(site)) return;
    const c = cands.get(site) ?? { site, hosts: new Map(), rank: 0, best: i, titles: [] };
    c.hosts.set(host, (c.hosts.get(host) ?? 0) + 1);
    c.rank += Math.max(1, 10 - i);
    c.best = Math.min(c.best, i);
    if (r.title) c.titles.push(r.title);
    cands.set(site, c);
  });
  if (!cands.size) return { site: null, homepage: null, site_title: "", confidence: "low", reasons: ["No candidate websites found."], candidates: [], portal: null };

  const scored = [...cands.values()].map((c) => {
    const label = c.site.split(".")[0];
    const nm = nameMatch(label, names);
    const titleHit = c.titles.some((t) => textMatchesName(t, names));
    // Indian providers: an Indian domain beats a same-name foreign one (starhealth.in vs starhealth.sa).
    const tld = c.site.split(".").slice(1).join(".");
    const region = /(^|\.)in$/.test(tld) ? 10 : /^(com|org|net|co)$/.test(tld) ? 0 : -10;
    return { ...c, nameScore: nm, titleHit, score: c.rank + nm + (titleHit ? 8 : 0) + region };
  });
  scored.sort((a, b) => b.score - a.score);

  // Verify the top candidates by reading their homepages (in parallel).
  const top = scored.slice(0, 3);
  emit({ type: "discover", stage: "verify", sites: top.map((c) => c.site) });
  await Promise.all(
    top.map(async (c) => {
      // Most-seen host for this site; bare domains get "www." (the server redirects if needed).
      const host = [...c.hosts.keys()].sort((a, b) => c.hosts.get(b) - c.hosts.get(a))[0];
      c.homepage = `https://${host === c.site && !isGovHost(host) ? `www.${host}` : host}/`;
      c.reasons = [];
      try {
        const page = await fetchPage(c.homepage, { signal, timeoutMs: 10000 });
        if (isAllowedForSite(page.url, c.site)) c.homepage = page.url;
        c.page = page;
        c.siteTitle = page.title;
        c.irdai = IRDAI_RE.test(page.text);
        c.pageNameHit = textMatchesName(`${page.title} ${page.text.slice(0, 4000)}`, names);
        c.fetched = true;
      } catch (err) {
        c.fetched = false;
        c.reasons.push(`homepage not readable (${err.message})`);
      }
      c.gov = isGovHost(c.site);
      // Brokers and banks also show IRDAI registrations, so it only counts on a site carrying the provider's name.
      if (c.irdai && (c.nameScore >= 18 || c.pageNameHit)) c.score += 30;
      if (c.gov) c.score += 20;
      if (c.pageNameHit) c.score += 12;
    }),
  );
  top.sort((a, b) => b.score - a.score);
  const best = top[0];

  // The site must carry this provider's name (domain or homepage) AND have a second signal.
  const namesProvider = best.nameScore >= 18 || best.pageNameHit;
  const trustedOwner = (best.irdai && namesProvider) || best.gov;
  const rival = top.slice(1).find((c) => c.nameScore >= 18 && c.score >= best.score - 10);
  // Without IRDAI / government proof, only trust mainstream endings (no .xyz, .top, …).
  const mainstream = /\.(in|com|org|net)$/.test(best.site);
  let confidence = "low";
  if (namesProvider && trustedOwner) confidence = "high";
  else if (mainstream && best.nameScore >= 40 && !rival) confidence = "medium"; // exact domain, no look-alike competing
  else if (mainstream && best.nameScore >= 25 && (best.best <= 2 || best.titleHit) && !rival) confidence = "medium";
  // Two different sites that both look right: let staff choose.
  if (rival && confidence !== "high") confidence = "low";

  const reasons = [
    `ranked #${best.best + 1} for "${typed} official website"`,
    best.nameScore >= 40 ? "domain matches the name" : best.nameScore >= 18 ? "domain contains the name" : null,
    best.irdai && namesProvider ? "homepage shows an IRDAI registration" : null,
    best.gov ? "government (.gov.in / .nic.in) site" : null,
    best.pageNameHit ? "homepage mentions the provider name" : null,
    ...(best.reasons ?? []),
  ].filter(Boolean);

  const result = {
    site: best.site,
    homepage: best.homepage,
    site_title: best.siteTitle ?? best.titles[0] ?? "",
    confidence,
    reasons,
    candidates: top.map((c) => ({
      site: c.site,
      homepage: c.homepage,
      title: c.siteTitle ?? c.titles[0] ?? "",
      irdai: Boolean(c.irdai),
      gov: Boolean(c.gov),
      name_match: c.nameScore,
      score: c.score,
    })),
    portal: null,
  };
  if (confidence !== "low") result.portal = await findPortalPage(typed, best, { search, signal, emit });
  return result;
}

async function findPortalPage(typed, best, { search, signal, emit }) {
  emit({ type: "discover", stage: "portal", site: best.site });
  const options = (best.page?.allLinks ?? []).map((l) => ({ url: l.url, label: l.text, source: "homepage link" }));
  try {
    const q = best.gov ? `${typed} download card beneficiary login` : `${typed} download policy copy customer portal`;
    // Government schemes attract look-alike "beneficiary portal" sites, so search only gov.in / nic.in.
    const { results } = await search.search(q, { maxResults: 8, signal, restrictDomains: best.gov ? ["gov.in", "nic.in"] : [best.site] });
    for (const r of results) options.push({ url: r.url, label: r.title, source: "site search" });
  } catch {
    // Homepage links alone are fine.
  }
  let pick = null;
  for (const o of options) {
    if (!isAllowedForSite(o.url, best.site)) continue;
    const score = portalScore(o.label, o.url) + (o.source === "homepage link" ? 3 : 0);
    if (score >= 20 && (!pick || score > pick.score)) pick = { ...o, score };
  }
  return pick;
}
