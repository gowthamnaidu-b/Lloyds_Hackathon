// Provider directory: what we have learned about each provider's official site and its
// "get my policy" page. Nothing is pre-loaded — entries are created by discoverProvider()
// the first time a name is typed, improved by the research agent, and confirmed by staff.
// Persisted to a small JSON file for the hackathon; move to Postgres with the KB (FR-KB-1).
//
// Redirect safety: a redirect only ever goes to the entry's own site (or, for government
// schemes, another .gov.in/.nic.in host), and never while the site is "low" confidence and
// unconfirmed. So the /open endpoint cannot be used as an open redirect or phishing link.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverProvider, isAllowedForSite } from "./discover.js";
import { isGovHost, nameKey } from "./sites.js";

const DEFAULT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../data/providers.json");
const REDISCOVER_AFTER_MS = 30 * 24 * 3600 * 1000;

const steps = (kind, label) => {
  const open =
    kind === "homepage"
      ? "Open the official website (new tab). Look for 'Download policy', 'Policy copy', 'e-card', 'Customer portal' or 'Login'."
      : `Open the official page${label ? ` "${label}"` : ""} (new tab).`;
  return [
    open,
    "Enter the policy number and registered mobile number (from the policy card or SMS).",
    "The beneficiary reads out the OTP sent to their phone. Enter it only on the insurer's website, never in RuralCare.",
    "Download the policy schedule / e-card PDF, come back and upload it here.",
  ];
};

export function createProviderDirectory({ filePath = DEFAULT_PATH, persist = true } = {}) {
  let data = { sites: {}, names: {} };
  if (persist && fs.existsSync(filePath)) {
    try {
      data = { sites: {}, names: {}, ...JSON.parse(fs.readFileSync(filePath, "utf8")) };
    } catch {
      // Corrupt file: start fresh; entries are re-discovered on demand.
    }
  }
  const save = () => {
    if (!persist) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n");
  };
  const inflight = new Map();

  const lookup = (name) => {
    const site = data.names[nameKey(name)];
    return site ? data.sites[site] : null;
  };
  const canRedirect = (e) => Boolean(e?.site) && (e.confidence !== "low" || e.confirmed_by_staff);

  function view(e, typedName) {
    if (!e) return null;
    const p = e.portal;
    const usePortal = p?.url && isAllowedForSite(p.url, e.site);
    const kind = usePortal ? p.kind : "homepage";
    return {
      key: e.site,
      provider_name: typedName ?? e.display_name,
      site: e.site,
      homepage: e.homepage,
      site_title: e.site_title,
      url: usePortal ? p.url : e.homepage,
      page_label: usePortal ? p.label ?? null : null,
      kind, // staff_verified | agent_found | discovered_page | homepage
      confidence: e.confirmed_by_staff ? "staff_confirmed" : e.confidence,
      reasons: e.reasons ?? [],
      candidates: canRedirect(e) ? [] : e.candidates ?? [],
      steps: usePortal && p.steps?.length ? p.steps : steps(kind, usePortal ? p.label : null),
      needs: (usePortal && p.needs?.length && p.needs) || ["policy number", "registered mobile", "OTP"],
      source_url: usePortal ? p.source_url ?? null : null,
      open_path: canRedirect(e) ? `portal/${encodeURIComponent(e.site)}/open` : null,
      updated_at: e.updated_at,
    };
  }

  function store(name, found) {
    const site = found.site;
    const prev = data.sites[site] ?? {};
    const entry = {
      ...prev,
      site,
      homepage: found.homepage,
      site_title: found.site_title,
      display_name: prev.display_name ?? name,
      names: [...new Set([...(prev.names ?? []), name])],
      confidence: found.confidence,
      reasons: found.reasons,
      candidates: found.candidates,
      updated_at: new Date().toISOString(),
    };
    // Never replace a portal staff verified or the agent found with a weaker guess.
    if (found.portal && (!prev.portal || prev.portal.kind === "discovered_page"))
      entry.portal = { url: found.portal.url, label: found.portal.label, kind: "discovered_page", source_url: null };
    data.sites[site] = entry;
    data.names[nameKey(name)] = site;
    save();
    return entry;
  }

  return {
    view,
    get: (site) => data.sites[site] ?? null,
    lookup,
    list: () => Object.values(data.sites).map((e) => ({ key: e.site, name: e.display_name, site: e.site, confidence: e.confirmed_by_staff ? "staff_confirmed" : e.confidence })),

    /** Cached entry for this name, or discover it now. Returns the entry (possibly low confidence) or null. */
    async resolve(name, { search, fetchPage, signal, emit, refresh = false } = {}) {
      const typed = String(name ?? "").trim();
      if (!typed) return null;
      const cached = lookup(typed);
      const fresh = cached && Date.now() - Date.parse(cached.updated_at) < REDISCOVER_AFTER_MS;
      if (cached && !refresh && (fresh || cached.confirmed_by_staff)) return cached;

      const key = nameKey(typed);
      if (!inflight.has(key)) {
        inflight.set(
          key,
          (async () => {
            try {
              const found = await discoverProvider(typed, { search, fetchPage, signal, emit });
              if (!found?.site) return cached ?? null;
              if (cached?.confirmed_by_staff && found.site !== cached.site) return cached; // staff choice wins
              return store(typed, found);
            } finally {
              inflight.delete(key);
            }
          })(),
        );
      }
      return inflight.get(key);
    },

    /** Staff pick the right site from the candidates of a low-confidence lookup. */
    confirmSite(name, site) {
      const e = lookup(name);
      const cand = e?.candidates?.find((c) => c.site === site) ?? (e?.site === site ? e : null);
      if (!cand) return { ok: false, error: "Choose one of the websites found for this provider." };
      const prev = data.sites[site] ?? {};
      data.sites[site] = {
        ...prev,
        site,
        homepage: cand.homepage,
        site_title: cand.title ?? cand.site_title ?? prev.site_title,
        display_name: prev.display_name ?? name,
        names: [...new Set([...(prev.names ?? []), name])],
        confidence: e.confidence,
        reasons: [...(prev.reasons ?? e.reasons ?? []), "confirmed by staff"],
        candidates: e.candidates,
        portal: prev.portal ?? null,
        confirmed_by_staff: true,
        updated_at: new Date().toISOString(),
      };
      data.names[nameKey(name)] = site;
      save();
      return { ok: true, entry: data.sites[site] };
    },

    /** Save a portal page found by the research agent, unless staff already verified one. */
    savePortal(site, portal) {
      const e = data.sites[site];
      if (!e || !portal?.official_url || !isAllowedForSite(portal.official_url, site)) return false;
      if (e.portal?.kind === "staff_verified") return false;
      e.portal = { url: portal.official_url, label: portal.label ?? null, kind: "agent_found", steps: portal.steps ?? [], needs: portal.needs ?? [], source_url: portal.source_url ?? null };
      e.updated_at = new Date().toISOString();
      save();
      return true;
    },

    /** Staff confirm (or correct) the page after trying it with a beneficiary. */
    verifyPortal(site, { url, steps: s, needs }, staffId = null) {
      const e = data.sites[site];
      if (!e) return { ok: false, error: "Unknown provider site." };
      if (!isAllowedForSite(url, site)) return { ok: false, error: `The page must be on ${site}${isGovHost(site) ? " or another .gov.in site" : ""}.` };
      const prev = e.portal ?? {};
      e.portal = {
        url,
        label: prev.url === url ? prev.label ?? null : null,
        kind: "staff_verified",
        steps: Array.isArray(s) && s.length ? s.map(String).slice(0, 10) : prev.steps ?? [],
        needs: Array.isArray(needs) && needs.length ? needs.map(String).slice(0, 8) : prev.needs ?? [],
        source_url: prev.source_url ?? null,
        verified_by: staffId,
      };
      e.confirmed_by_staff = true;
      e.updated_at = new Date().toISOString();
      save();
      return { ok: true };
    },

    /** Where /open may send the user, or null. */
    redirectUrl(site) {
      const e = data.sites[site];
      if (!canRedirect(e)) return null;
      const v = view(e);
      return isAllowedForSite(v.url, site) ? v.url : null;
    },
  };
}

let shared;
export function getProviderDirectory() {
  shared ??= createProviderDirectory({ filePath: process.env.PROVIDER_DIRECTORY_PATH || DEFAULT_PATH });
  return shared;
}
