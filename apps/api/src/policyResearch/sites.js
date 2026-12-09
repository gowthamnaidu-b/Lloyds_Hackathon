// Website / name helpers. There is no hard-coded list of providers: official sites are
// discovered from the provider name the user types (discover.js) and remembered in the
// provider directory (directory.js).

// Regulator / government sites that are authoritative for any provider.
export const GENERAL_OFFICIAL_DOMAINS = ["irdai.gov.in", "policyholder.gov.in", "financialservices.gov.in", "india.gov.in"];

// Sites that talk ABOUT insurers but are never the insurer's own site: aggregators, brokers,
// news, encyclopaedias, social networks, company-data sites, app stores, the regulator.
export const NOT_PROVIDER_SITES = new Set([
  "wikipedia.org", "wikiwand.com", "policybazaar.com", "coverfox.com", "insurancedekho.com", "bankbazaar.com", "paisabazaar.com",
  "beshak.org", "joinditto.in", "turtlemint.com", "renewbuy.com", "policyx.com", "cleartax.in", "groww.in", "indiatimes.com",
  "moneycontrol.com", "livemint.com", "business-standard.com", "financialexpress.com", "ndtv.com", "thehindu.com",
  "hindustantimes.com", "zeebiz.com", "news18.com", "outlookmoney.com", "linkedin.com", "facebook.com", "x.com", "twitter.com",
  "instagram.com", "youtube.com", "quora.com", "reddit.com", "glassdoor.com", "glassdoor.co.in", "ambitionbox.com", "justdial.com",
  "google.com", "apple.com", "crunchbase.com", "zaubacorp.com", "tofler.in", "tracxn.com", "medium.com", "scribd.com",
  "slideshare.net", "mouthshut.com", "trustpilot.com", "sulekha.com", "indeed.com", "naukri.com", "irdai.gov.in",
  "policyholder.gov.in", "india.gov.in", "vertexaisearch.cloud.google.com", "tavily.com", "wikidata.org", "dnb.com",
  "zoominfo.com", "bloomberg.com", "reuters.com", "economictimes.com",
]);

const SECOND_LEVEL_SUFFIXES = new Set(["co.in", "org.in", "net.in", "firm.in", "gen.in", "ind.in", "ac.in", "edu.in", "res.in", "co.uk", "org.uk", "com.au"]);

export function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

export const isGovHost = (host) => /(^|\.)(gov|nic)\.in$/.test(host);

/**
 * The "site" a host belongs to (registrable domain): www.manipalcigna.com -> manipalcigna.com,
 * customer.abc.co.in -> abc.co.in. Government hosts are kept whole (pmjay.gov.in), because
 * gov.in itself is shared by every department.
 */
export function siteOf(hostOrUrl) {
  const host = String(hostOrUrl).includes("/") ? hostOf(hostOrUrl) : String(hostOrUrl).toLowerCase().replace(/^www\./, "");
  if (!host || isGovHost(host)) return host;
  const labels = host.split(".");
  if (labels.length <= 2) return host;
  const last2 = labels.slice(-2).join(".");
  return SECOND_LEVEL_SUFFIXES.has(last2) ? labels.slice(-3).join(".") : last2;
}

export function isOfficialUrl(url, domains) {
  const host = hostOf(url);
  if (!host) return false;
  return domains.some((d) => host === d || host.endsWith(`.${d}`));
}

// Words that say nothing about which company it is.
const CORPORATE_FILLER = new Set(["the", "of", "and", "co", "company", "corp", "corporation", "ltd", "limited", "pvt", "private", "insurance", "assurance", "india", "indian"]);
const PRODUCT_WORDS = new Set(["life", "health", "general", "allied", "plan", "policy", "scheme", "yojana", "card"]);

export function nameTokens(name) {
  return String(name ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
}

/**
 * Compact forms of a provider name used to match domain labels:
 *   full: drops corporate filler ("IndiaFirst Life Insurance Co" -> "indiafirstlife")
 *   core: also drops product words ("ManipalCigna Health Insurance" -> "manipalcigna")
 * "india" is kept when it is part of the brand (first token), e.g. IndiaFirst.
 */
export function compactNames(name) {
  const tokens = nameTokens(name);
  const keep = (t, i) => !CORPORATE_FILLER.has(t) || (t === "india" && i === 0) || (t === "indian" && i === 0);
  const full = tokens.filter(keep).join("");
  const core = tokens.filter((t, i) => keep(t, i) && !PRODUCT_WORDS.has(t)).join("");
  return { full, core: core || full };
}

/** Stable cache key for a typed provider name. */
export const nameKey = (name) => compactNames(name).full || nameTokens(name).join("");
