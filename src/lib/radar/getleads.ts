/**
 * GetLeads.io (app.getleads.io) — person enrichment by LinkedIn URL. Runs in Enrich right after Blitz's email step
 * for the people Blitz had no email for. Docs: https://www.getleads.io/docs/ — POST /api/v1/enrich/from-linkedin,
 * up to 100 items per request, Bearer GETLEADS_API_KEY (unlimited plan: fair-use budget, no per-email credit).
 */
const BASE = "https://app.getleads.io";

export const getleadsKey = () => (process.env.GETLEADS_API_KEY || "").trim();
export const getleadsConfigured = () => !!getleadsKey();

/** Canonical form for joining results back to inputs (GetLeads echoes the URL without protocol / www / trailing slash). */
export function normLinkedinKey(u: string): string {
  return u.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[?#]/)[0].replace(/\/+$/, "");
}

interface FromLinkedinItem {
  linkedinUrl?: string; success?: boolean; email?: string | null;
  data?: { work_email?: string | null; email_status?: string | null; current_role_status?: string | null; linkedin_url?: string; mobile_phone?: string | null; direct_dial?: string | null } | null;
}

/**
 * Work email and phone for up to 100 LinkedIn profiles (one request). Returns normalised-LinkedIn-URL → { email, phone } for
 * matches with a CURRENT role (a former employer's mailbox / desk phone would be wrong). Phone = mobile, else direct dial.
 * Verification is left to Debounce afterwards. Throws on a rejected key / exhausted budget so the job surfaces it (same as
 * Anymail); other failures return no hits.
 */
export async function getleadsEnrichByLinkedin(urls: string[]): Promise<Map<string, { email: string | null; phone: string | null }>> {
  const out = new Map<string, { email: string | null; phone: string | null }>();
  const key = getleadsKey();
  if (!key || !urls.length) return out;
  const items = urls.slice(0, 100).map((u) => ({ linkedin_url: u }));
  let r: Response;
  try {
    r = await fetch(`${BASE}/api/v1/enrich/from-linkedin`, {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ items, limit_per_item: 1 }), signal: AbortSignal.timeout(90000),
    });
  } catch { return out; }
  if (r.status === 401) throw new Error("GetLeads rejected the API key (401) — check GETLEADS_API_KEY");
  if (r.status === 402) throw new Error("GetLeads: plan credit / fair-use budget reached (402)");
  if (r.status === 429) { const wait = Math.min(20, Number(r.headers.get("retry-after")) || 5); await new Promise((res) => setTimeout(res, wait * 1000)); return out; }
  if (!r.ok) return out;
  const j = (await r.json().catch(() => null)) as { results?: FromLinkedinItem[] } | null;
  for (const it of j?.results || []) {
    if (!it.success) continue;
    const role = it.data?.current_role_status;
    if (role && role !== "ongoing") continue;
    const e = String(it.email || it.data?.work_email || "").trim().toLowerCase();
    const email = e.includes("@") ? e : null;
    const ph = String(it.data?.mobile_phone || it.data?.direct_dial || "").trim();
    const phone = ph.replace(/\D/g, "").length >= 7 ? ph : null;
    const k = normLinkedinKey(String(it.linkedinUrl || it.data?.linkedin_url || ""));
    if (k && (email || phone)) out.set(k, { email, phone });
  }
  return out;
}

/** Work emails only (Enrich step 3b). */
export async function getleadsEmailsByLinkedin(urls: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [k, v] of await getleadsEnrichByLinkedin(urls)) if (v.email) out.set(k, v.email);
  return out;
}

/* ── Company LinkedIn page by domain (Enrich step 1, after Blitz / Snov, before Apify) ─────────────────────────── */

const hdrs = (key: string) => ({ Authorization: `Bearer ${key}`, "Content-Type": "application/json" });
const bareDomain = (d: string) => d.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#\s]/)[0];

/** Company LinkedIn page + name for up to 100 domains in ONE request (company search by domains). domain → { url, name }. */
export async function getleadsCompanyLinkedinByDomain(domains: string[]): Promise<Map<string, { url: string; name: string | null }>> {
  const out = new Map<string, { url: string; name: string | null }>();
  const key = getleadsKey();
  if (!key || !domains.length) return out;
  try {
    const r = await fetch(`${BASE}/api/v1/companies/search`, {
      method: "POST", headers: hdrs(key), signal: AbortSignal.timeout(60000),
      body: JSON.stringify({ filters: { domains: domains.slice(0, 100) }, columns: ["company_name", "company_domain", "company_linkedin_url"], limit: 100 }),
    });
    if (r.status === 401) throw new Error("GetLeads rejected the API key (401) — check GETLEADS_API_KEY");
    if (!r.ok) return out;
    const j = (await r.json().catch(() => null)) as { companies?: { co_name?: string; org_domain?: string; current_company_linkedin_url?: string }[] } | null;
    for (const c of j?.companies || []) {
      const d = bareDomain(String(c.org_domain || "")), url = String(c.current_company_linkedin_url || "").trim();
      if (d && /linkedin\.com\/company\//i.test(url)) out.set(d, { url, name: c.co_name || null });
    }
  } catch (e) {
    if (/GetLeads/.test((e as Error).message)) throw e;
  }
  return out;
}

/* ── ICP contacts for companies Blitz found nobody at (Enrich step 2b) ──────────────────────────────────────── */

export interface GetleadsPerson {
  domain: string; fullName: string | null; firstName: string | null; lastName: string | null; title: string | null;
  linkedin: string | null; email: string | null; emailStatus: string | null; country: string | null; city: string | null;
}

/**
 * People at the given company domains whose current title is one of `titles` (OR) — one request per page, all companies in
 * the batch together. `perCompany` caps people per company (GetLeads applies it before we classify, so ask for a few more
 * than needed and trim afterwards). Location filters use full English country names / exact city names.
 */
export async function getleadsContactsByDomains(
  domains: string[], titles: string[], opts: { perCompany: number; countries?: string[]; cities?: string[]; excludeTitles?: string[] },
): Promise<GetleadsPerson[]> {
  const out: GetleadsPerson[] = [];
  const key = getleadsKey();
  if (!key || !domains.length) return out;
  const filters: Record<string, unknown> = { domains: domains.slice(0, 100), job_titles: titles };
  if (opts.countries?.length) filters.countries = opts.countries;
  if (opts.cities?.length) filters.cities = opts.cities;
  if (opts.excludeTitles?.length) filters.exclude_job_titles = opts.excludeTitles;
  let offset = 0;
  for (let page = 0; page < 6; page++) {
    let r: Response;
    try {
      r = await fetch(`${BASE}/api/v1/contacts/search`, {
        method: "POST", headers: hdrs(key), signal: AbortSignal.timeout(90000),
        body: JSON.stringify({ filters, columns: ["full_name", "first_name", "last_name", "current_title", "work_email", "email_status", "linkedin_url", "company_domain", "contact_country", "contact_city"], max_per_company: Math.min(100, Math.max(1, opts.perCompany)), limit: 1000, offset }),
      });
    } catch { break; }
    if (r.status === 401) throw new Error("GetLeads rejected the API key (401) — check GETLEADS_API_KEY");
    if (r.status === 402) throw new Error("GetLeads: plan credit / fair-use budget reached (402)");
    if (r.status === 429) break;
    if (!r.ok) break;
    const j = (await r.json().catch(() => null)) as { contacts?: Record<string, unknown>[]; has_more?: boolean; next_offset?: number } | null;
    for (const c of j?.contacts || []) {
      const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
      out.push({
        domain: bareDomain(String(c.company_domain || "")), fullName: s(c.full_name), firstName: s(c.first_name), lastName: s(c.last_name), title: s(c.current_title),
        linkedin: s(c.linkedin_url), email: s(c.work_email)?.toLowerCase() || null, emailStatus: s(c.email_status), country: s(c.contact_country), city: s(c.contact_city),
      });
    }
    if (!j?.has_more || j.next_offset == null) break;
    offset = j.next_offset;
  }
  return out;
}
