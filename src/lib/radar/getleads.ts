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
  data?: { work_email?: string | null; email_status?: string | null; current_role_status?: string | null; linkedin_url?: string } | null;
}

/**
 * Work emails for up to 100 LinkedIn profiles. Returns normalised-LinkedIn-URL → email, only for matches that have a
 * work email and a current role (a former employer's mailbox would bounce). Verification is left to Debounce afterwards.
 * Throws on a rejected key / exhausted budget so the job surfaces it (same as Anymail); other failures return no hits.
 */
export async function getleadsEmailsByLinkedin(urls: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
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
    const email = String(it.email || it.data?.work_email || "").trim().toLowerCase();
    if (!it.success || !email || !email.includes("@")) continue;
    const role = it.data?.current_role_status;
    if (role && role !== "ongoing") continue;
    const k = normLinkedinKey(String(it.linkedinUrl || it.data?.linkedin_url || ""));
    if (k) out.set(k, email);
  }
  return out;
}
