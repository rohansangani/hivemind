import { createHash, randomBytes } from "crypto";
/**
 * Radar Supabase access (server-side only).
 *
 * Radar's data lives in its own Supabase project, separate from hivemind's
 * Neon/Prisma database. We talk to it via the Supabase REST API with plain
 * fetch — the same approach radar itself uses — so no extra SDK dependency.
 *
 * All radar env vars are namespaced with a RADAR_ prefix so they never collide
 * with hivemind's own keys (ANTHROPIC, TAVILY, etc.).
 */

import { NextRequest, NextResponse } from "next/server";
import jwt from "jsonwebtoken";
import pg from "pg";
import { db } from "@/lib/db";
import { getEffectivePermissions, hasModuleAccess } from "@/lib/modules";

const RADAR_SUPABASE_URL = process.env.RADAR_SUPABASE_URL;
const RADAR_SUPABASE_ANON_KEY = process.env.RADAR_SUPABASE_ANON_KEY;
const RADAR_SUPABASE_SERVICE_KEY = process.env.RADAR_SUPABASE_SERVICE_KEY;

/** Standard headers for anon (read-only) Supabase REST calls. */
function anonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: RADAR_SUPABASE_ANON_KEY ?? "",
    Authorization: `Bearer ${RADAR_SUPABASE_ANON_KEY ?? ""}`,
    ...extra,
  };
}

/** Headers for the service-role key — used only for read aggregations (dashboard RPCs, counts on
 * columns anon can't filter) that radar itself computes with this key. Never used for writes here. */
function serviceHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: RADAR_SUPABASE_SERVICE_KEY ?? "",
    Authorization: `Bearer ${RADAR_SUPABASE_SERVICE_KEY ?? ""}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

/** Escape hatch for REST calls the higher-level helpers (selectFrom/insertRows/patchByFilter)
 * don't cover — arbitrary select= shaping on a POST/PATCH, custom Prefer combos, etc. Prepends the
 * Radar Supabase URL and service-role headers so callers never touch the raw URL/key directly. */
export async function radarFetch(path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
  if (!RADAR_SUPABASE_URL || !RADAR_SUPABASE_SERVICE_KEY) {
    throw new Error("Radar Supabase service key is not configured");
  }
  return fetch(`${RADAR_SUPABASE_URL}/rest/v1/${path}`, {
    method: opts.method,
    body: opts.body,
    headers: serviceHeaders(opts.headers),
  });
}

/** Exact row count via the service key, for filters anon can't express safely. */
export async function countOfService(table: string, col = "id", filter = ""): Promise<number> {
  if (!RADAR_SUPABASE_URL || !RADAR_SUPABASE_SERVICE_KEY) {
    throw new Error("Radar Supabase service key is not configured");
  }
  const url = `${RADAR_SUPABASE_URL}/rest/v1/${table}?select=${col}${filter}`;
  const r = await fetch(url, { headers: serviceHeaders({ Prefer: "count=exact", Range: "0-0" }) });
  if (!r.ok) throw new Error(`Radar Supabase count failed (${r.status}) for ${table}`);
  const cr = r.headers.get("content-range") || "";
  return parseInt(cr.split("/")[1] || "0", 10);
}

/** Call a Postgres RPC function (SECURITY DEFINER aggregation, or a write like
 * save_enrich_batch) via PostgREST. `args` becomes the function's named parameters. */
export async function rpc<T = Record<string, unknown>>(fn: string, args: Record<string, unknown> = {}): Promise<T[]> {
  if (!RADAR_SUPABASE_URL || !RADAR_SUPABASE_SERVICE_KEY) {
    throw new Error("Radar Supabase service key is not configured");
  }
  const r = await fetch(`${RADAR_SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: serviceHeaders(),
    body: JSON.stringify(args),
  });
  const d = await r.json().catch(() => null);
  if (!r.ok) {
    throw new Error((d && (d as { message?: string }).message) || `Radar RPC ${fn} failed (${r.status})`);
  }
  return Array.isArray(d) ? (d as T[]) : [];
}

/** Inserts rows into a table via PostgREST, with `Prefer: return=representation` so the
 * inserted/upserted rows come back. Pass `onConflict` + `merge: true` for an upsert (matches
 * `?on_conflict=...&Prefer: resolution=merge-duplicates,...`). */
export async function insertRows<T = Record<string, unknown>>(
  table: string,
  rows: Record<string, unknown>[],
  opts: { onConflict?: string; merge?: boolean; ignoreDuplicates?: boolean; returnMinimal?: boolean } = {},
): Promise<T[]> {
  if (!RADAR_SUPABASE_URL || !RADAR_SUPABASE_SERVICE_KEY) {
    throw new Error("Radar Supabase service key is not configured");
  }
  // PostgREST bulk insert needs one identical key set per request (else 400 PGRST102 "All object keys must match").
  // Rows that skip a column can't be padded with null (that would overwrite on merge), so split by shape.
  if (rows.length > 1) {
    const groups = new Map<string, Record<string, unknown>[]>();
    for (const r of rows) { const k = Object.keys(r).sort().join(","); const g = groups.get(k); if (g) g.push(r); else groups.set(k, [r]); }
    if (groups.size > 1) {
      const out: T[] = [];
      for (const g of groups.values()) out.push(...(await insertRows<T>(table, g, opts)));
      return out;
    }
  }
  const qs = opts.onConflict ? `?on_conflict=${encodeURIComponent(opts.onConflict)}` : "";
  const resolution = opts.ignoreDuplicates ? "resolution=ignore-duplicates" : opts.merge ? "resolution=merge-duplicates" : "";
  const ret = opts.returnMinimal ? "return=minimal" : "return=representation";
  const prefer = resolution ? `${resolution},${ret}` : ret;
  // Lock contention is transient: another upload's linking pass (or the HubSpot match) briefly
  // holds row locks and this insert gets "canceling statement due to lock timeout" (55P03, HTTP
  // 500) — confirmed live when two uploads overlapped. Wait and retry (~15s total) instead of
  // failing the chunk; deadlocks (40P01) get the same treatment.
  let r: Response | undefined;
  let body = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    r = await fetch(`${RADAR_SUPABASE_URL}/rest/v1/${table}${qs}`, {
      method: "POST",
      headers: serviceHeaders({ Prefer: prefer }),
      body: JSON.stringify(rows),
    });
    if (r.ok) break;
    body = await r.text().catch(() => "");
    const lockIssue = /55P03|40P01|lock timeout|deadlock detected|could not obtain lock/i.test(body);
    if (!lockIssue || attempt === 4) break;
    await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
  }
  if (!r || !r.ok) {
    throw new Error(`Radar Supabase insert failed (${r?.status}): ${body || "no details"}`);
  }
  if (opts.returnMinimal) return [];
  const d = (await r.json().catch(() => [])) as T[];
  return Array.isArray(d) ? d : [];
}

/**
 * Exact row count for a table via the Content-Range header (mirrors radar's
 * stats endpoint). `filter` is an already-encoded query string fragment such
 * as "&vertical=eq.B2B".
 */
export async function countOf(table: string, col = "id", filter = ""): Promise<number> {
  if (!RADAR_SUPABASE_URL || !RADAR_SUPABASE_ANON_KEY) {
    throw new Error("Radar Supabase env vars are not configured");
  }
  const url = `${RADAR_SUPABASE_URL}/rest/v1/${table}?select=${col}${filter}`;
  const r = await fetch(url, { headers: anonHeaders({ Prefer: "count=exact", Range: "0-0" }) });
  if (!r.ok) throw new Error(`Radar Supabase count failed (${r.status}) for ${table}`);
  const cr = r.headers.get("content-range") || "";
  return parseInt(cr.split("/")[1] || "0", 10);
}

/**
 * Fetch rows from a Supabase table/view. `query` is an already-encoded query
 * string fragment (e.g. "select=*&order=first_name.asc"). Returns parsed JSON
 * plus the total count from Content-Range when requested.
 */
export async function selectFrom(
  table: string,
  query: string,
  range?: { from: number; to: number },
  attempt = 0,
  /** Use the service key: no 3-second anon statement timeout, which exact counts over 300k+ accounts can exceed. Callers are already access-checked. */
  useService = false,
  /** "estimated" = the planner's row estimate (instant) instead of counting every row — for unfiltered browses of the 1.18M-row tables.
   *  For a filter, PostgREST counts exactly up to max-rows (1000) and uses the planner's estimate above that. */
  countMode: "exact" | "estimated" = "exact",
): Promise<{ rows: unknown[]; total: number }> {
  if (!RADAR_SUPABASE_URL || !RADAR_SUPABASE_ANON_KEY) {
    throw new Error("Radar Supabase env vars are not configured");
  }
  const extra: Record<string, string> = { Prefer: `count=${countMode}` };
  if (range) extra.Range = `${range.from}-${range.to}`;
  const r = await fetch(`${RADAR_SUPABASE_URL}/rest/v1/${table}?${query}`, { headers: useService && RADAR_SUPABASE_SERVICE_KEY ? serviceHeaders(extra) : anonHeaders(extra) });
  if (!r.ok) {
    // Temporary — surfacing PostgREST's actual error body (was previously swallowed) to diagnose
    // the check-db 500 on large LinkedIn-URL OR'd-ILIKE queries. Remove once root-caused.
    const bodyText = await r.text().catch(() => "");
    console.error(`[selectFrom] ${table} failed (${r.status}): ${bodyText.slice(0, 1000)} | query length=${query.length}`);
    // A 5xx is Supabase/PostgREST's own side failing (confirmed live: connection-pooler contention
    // under concurrent load produces exactly this, same class of issue already fixed for CSV
    // exports) — retry once with backoff instead of failing every caller (e.g. Validate's
    // load_contacts, which had no retry of its own) on what's often a one-off blip. A 4xx is a real
    // request problem (bad filter, bad table) and retrying it would just fail identically.
    // …but never a statement timeout (57014): the same query would just burn the same disk IO again, two more times.
    if (r.status >= 500 && attempt < 2 && !/57014|statement timeout/i.test(bodyText)) {
      await new Promise((res) => setTimeout(res, 500 + Math.random() * 500));
      return selectFrom(table, query, range, attempt + 1, useService, countMode);
    }
    throw new Error(`Radar Supabase select failed (${r.status}) for ${table}`);
  }
  const rows = (await r.json()) as unknown[];
  const cr = r.headers.get("content-range") || "";
  const total = parseInt(cr.split("/")[1] || "", 10);
  return { rows, total: Number.isFinite(total) ? total : rows.length };
}

const RADAR_SUPABASE_REF = process.env.RADAR_SUPABASE_PROJECT_REF;
const RADAR_SUPABASE_ACCESS_TOKEN = process.env.RADAR_SUPABASE_ACCESS_TOKEN;

/**
 * Run read SQL via Supabase's Management API. Used for things PostgREST can't
 * express (DISTINCT, aggregates). Retries the transient Redis "OOM" error the
 * Management API occasionally throws (same behaviour as radar's own helper).
 */
/** Clean firmographic filters — the generated accounts columns from docs/sql/2026-11-04_firmographics_clean.sql
 * (also on contacts_view). industryGroup is "Category" or "Category › Subcategory". */
export const INDUSTRY_SEP = " › ";
/** Filter values may be multi-select: an array, or one string joined with MULTI_SEP. */
export const MULTI_SEP = "||";
/** "Safe to send" and "Verified" (rescued from Risky/Unknown by a real test send) are one deliverable bucket: asking for either returns both (so the API's emailStatus "verified" and "safe to send" are the same thing). */
export function expandEmailStatuses(statuses: string[]): string[] {
  const out = [...statuses];
  if (out.includes("safe to send") && !out.includes("verified")) out.push("verified");
  if (out.includes("verified") && !out.includes("safe to send")) out.push("safe to send");
  return out;
}
export function multiValues(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (v == null || v === "" || typeof v === "boolean") return [];
  return String(v).split(MULTI_SEP).map((x) => x.trim()).filter(Boolean);
}
const pgQuote = (v: string) => encodeURIComponent(`"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
/** `col = v` for one value, `col IN (…)` for several (values quoted — commas/parens/& are safe). */
export function inFilter(col: string, v: unknown): string {
  const vals = multiValues(v);
  if (!vals.length) return "";
  return vals.length === 1 ? `&${col}=eq.${encodeURIComponent(vals[0])}` : `&${col}=in.(${vals.map(pgQuote).join(",")})`;
}

export function firmographicFilters(f: Record<string, unknown>): string {
  let q = "";
  // Industry: each value is a whole category or one "Category › Sub" — OR'd together.
  const terms = multiValues(f.industryGroup).map((g) => {
    const [cat, sub] = g.split(INDUSTRY_SEP);
    return sub ? `and(industry_category.eq.${pgQuote(cat)},industry_subcategory.eq.${pgQuote(sub)})` : `industry_category.eq.${pgQuote(cat)}`;
  });
  if (terms.length) q += `&or=(${terms.join(",")})`;
  q += inFilter("employee_bucket", f.employeeBucket);
  q += inFilter("revenue_bucket", f.revenueBucket);
  q += inFilter("monthly_revenue_bucket", f.monthlyRevenueBucket);
  q += inFilter("platform", f.platform);
  return q;
}

/** PostgREST filter on contacts.verticals — every vertical a contact counts under (its own, plus
 * Crossborder when its company domain has a Crossborder account; see docs/sql/2026-11-04_crossborder_overlay.sql).
 * One value → contains; several → overlaps. Use this, not `vertical=eq.`, when pulling contacts BY vertical. */
export function verticalsFilter(value: string | string[]): string {
  const vals = (Array.isArray(value) ? value : [value]).map((v) => String(v).trim()).filter(Boolean);
  if (!vals.length) return "";
  const arr = `%7B${vals.map((v) => encodeURIComponent(`"${v}"`)).join(",")}%7D`;
  return vals.length === 1 ? `&verticals=cs.${arr}` : `&verticals=ov.${arr}`;
}

export async function radarSql<T = Record<string, unknown>>(query: string, attempt = 0): Promise<T[]> {
  if (!RADAR_SUPABASE_REF || !RADAR_SUPABASE_ACCESS_TOKEN) {
    throw new Error("Radar Supabase Management API env vars are not configured");
  }
  const r = await fetch(`https://api.supabase.com/v1/projects/${RADAR_SUPABASE_REF}/database/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${RADAR_SUPABASE_ACCESS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  // Confirmed live: this occasionally comes back as an HTML error page (a transient Supabase
  // Management API blip) instead of JSON — r.json() threw uncaught ("Unexpected token '<'") and
  // crashed the whole caller (e.g. pattern generation) instead of retrying like the `d?.message`
  // case below already does. Treat a non-JSON body the same way: retry with backoff.
  let d: unknown;
  try {
    d = await r.json();
  } catch {
    if (attempt < 3) {
      await new Promise((res) => setTimeout(res, 500 * (attempt + 1)));
      return radarSql<T>(query, attempt + 1);
    }
    throw new Error(`Radar SQL query failed (non-JSON response, status ${r.status})`);
  }
  if (!Array.isArray(d)) {
    // Confirmed live (2026-10-06): the Management API intermittently answers 500 "FGA Authentication
    // Error. Unauthorized" for minutes at a time even though the token is valid (prod's token
    // fingerprint matched a known-good one, same token worked 30/30 from a laptop, Supabase status
    // clean). Their own auth backend flapping — 3 quick retries (~3s total) weren't enough to ride
    // it out, so this specific transient gets a longer exponential window (~15s over 6 retries).
    const m = (d as { message?: string })?.message || "";
    const isAuthFlap = /FGA Authentication|ThrottlerException|Too Many Requests/i.test(m);
    const maxAttempts = isAuthFlap ? 6 : 3;
    if (m && attempt < maxAttempts) {
      const wait = isAuthFlap ? Math.min(500 * 2 ** attempt, 4000) : 500 * (attempt + 1);
      await new Promise((res) => setTimeout(res, wait));
      return radarSql<T>(query, attempt + 1);
    }
    // Diagnostic for the intermittent "FGA Authentication Error. Unauthorized" seen from Vercel
    // (2026-10-06) while the same token works from a laptop 30/30: log a one-way fingerprint of
    // the token (never the token itself) + status so prod's value can be compared to a known-good
    // one. Remove once root-caused.
    const msg = (d as { message?: string })?.message || "";
    if (/FGA|Unauthorized|JWT/i.test(msg)) {
      const fp = createHash("sha256").update(RADAR_SUPABASE_ACCESS_TOKEN || "").digest("hex").slice(0, 10);
      console.error(`[radarSql] auth failure status=${r.status} msg="${msg.slice(0, 80)}" tokenFp=${fp} tokenLen=${(RADAR_SUPABASE_ACCESS_TOKEN || "").length} refLen=${(RADAR_SUPABASE_REF || "").length} attempt=${attempt}`);
    }
    throw new Error(msg || "Radar SQL query failed");
  }
  return d as T[];
}

/** Logs a unit of external-API usage (Debounce/Apify/Tavily calls) for the Usage page's
 * per-member cost breakdown. Best-effort — a logging failure should never fail the caller's
 * actual work. */
export async function logRadarUsage(userEmail: string | null | undefined, actionType: string, count: number): Promise<void> {
  if (!userEmail || !count || count < 1) return;
  try {
    await radarSql(`INSERT INTO api_usage_logs (user_email, action, count) VALUES ('${userEmail.replace(/'/g, "''")}', '${actionType}', ${count})`);
  } catch { /* non-critical */ }
}

/**
 * Complete sorted distinct values of a column, via SELECT DISTINCT. Correct
 * across the whole table (PostgREST caps REST reads at 1000 rows, so a REST
 * scan would silently miss values).
 */
export async function distinctValues(table: string, column: string, opts: { limit?: number; search?: string } = {}): Promise<string[]> {
  const { limit, search } = opts;
  const searchClause = search ? ` AND ${column} ILIKE '%${search.replace(/'/g, "''").replace(/%/g, "")}%'` : "";
  const rows = await radarSql<Record<string, string>>(
    `SELECT DISTINCT ${column} AS v FROM ${table} WHERE ${column} IS NOT NULL AND ${column} <> ''${searchClause} ORDER BY 1${limit ? ` LIMIT ${limit}` : ""}`,
  );
  return rows.map((r) => r.v).filter(Boolean);
}

/** Look up a user's per-module permission overrides (same table the Team page edits). */
async function getCustomPermissions(userId: string): Promise<Record<string, string> | null> {
  try {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const res = await pool.query(`SELECT permissions FROM "UserPermission" WHERE "userId" = $1`, [userId]);
      return res.rows[0]?.permissions ?? null;
    } finally {
      await pool.end();
    }
  } catch {
    return null; // table may not exist yet — no custom overrides for anyone
  }
}

/** A user's role may be a custom org role (e.g. "market_research") with its own
 * module permissions set via the Roles admin UI, separate from the hardcoded
 * ROLE_DEFAULT_PERMISSIONS for built-in roles. */
async function getCustomRolePermissions(organizationId: string, roleSlug: string): Promise<Record<string, string> | null> {
  try {
    const role = await db.customRole.findUnique({
      where: { organizationId_slug: { organizationId, slug: roleSlug } },
      select: { permissions: true },
    });
    return (role?.permissions as Record<string, string>) ?? null;
  } catch {
    return null;
  }
}

/**
 * A user's EFFECTIVE radar permission — their role's default (owner/admin get
 * it automatically; everyone else defaults to none) merged with any personal
 * override an owner/admin granted from their Team profile, or a custom org
 * role's own permissions. Shared by requireRadarAccess (API route gate) and
 * Ask Halo (gates whether the Radar contacts tools are even offered to a
 * given user — see src/app/api/assistant/route.ts).
 */
export async function getRadarAccessLevel(userId: string, role: string, organizationId: string): Promise<"none" | "view" | "edit"> {
  const [customPermissions, customRolePermissions] = await Promise.all([
    getCustomPermissions(userId),
    getCustomRolePermissions(organizationId, role),
  ]);
  const effective = getEffectivePermissions(
    role,
    customPermissions,
    customRolePermissions ? { [role]: customRolePermissions } : undefined,
  );
  return (effective.radar as "none" | "view" | "edit" | undefined) ?? "none";
}

/**
 * Guard for radar API routes. Verifies the hivemind JWT, then checks the
 * user's EFFECTIVE radar permission via getRadarAccessLevel. Returns the
 * actor on success, or a NextResponse to return immediately on failure.
 *
 * `minLevel` defaults to "view". Radar's "view" tier is intentionally
 * restricted to just the Dashboard + Export tabs (see radar/page.tsx) — so
 * routes behind Accounts/Contacts/Validate/Upload/Enrich/ICP pass "edit"
 * explicitly to keep those out of reach of a view-only grant.
 */
// ── Radar API keys ────────────────────────────────────────────────────────────────────────────
// A key ("rk_…") lets a script/integration call every Radar endpoint WITHOUT a browser login. It
// acts as the HiveMind user who created it — same role, same Radar permission level, re-checked
// live on every request — so it can never do more than that user can, and demoting/removing the
// user instantly limits/kills the key too. Only a SHA-256 hash is stored; the plaintext is shown
// once at creation. Sent as `Authorization: Bearer rk_…` (or `x-radar-api-key: rk_…`).
export const RADAR_API_KEY_PREFIX = "rk_";
export const hashRadarApiKey = (key: string) => createHash("sha256").update(key).digest("hex");
export function generateRadarApiKey(): string {
  return RADAR_API_KEY_PREFIX + randomBytes(32).toString("base64url");
}

let apiKeysTableReady = false;
export async function ensureRadarApiKeysTable(): Promise<void> {
  if (apiKeysTableReady) return;
  await radarSql(`CREATE TABLE IF NOT EXISTS radar_api_keys (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL,
    key_hash text NOT NULL UNIQUE,
    key_prefix text NOT NULL,
    user_id text NOT NULL,
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz,
    last_used_at timestamptz,
    revoked_at timestamptz
  )`);
  apiKeysTableReady = true;
}

/** Extracts an rk_ key from the request headers, if any. A plain `Bearer <CRON_SECRET>` is NOT a
 * Radar key (wrong prefix) so cron-authenticated paths are unaffected. */
function readRadarApiKey(req: NextRequest): string | null {
  const auth = req.headers.get("authorization") || "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const k = bearer || (req.headers.get("x-radar-api-key") || "").trim();
  return k.startsWith(RADAR_API_KEY_PREFIX) ? k : null;
}

// Short per-instance cache so every API call doesn't pay a Management-API round trip. Revocation
// therefore takes effect within API_KEY_CACHE_MS on warm instances.
const API_KEY_CACHE_MS = 60_000;
const apiKeyCache = new Map<string, { userId: string | null; at: number }>();

async function userIdForRadarApiKey(key: string): Promise<string | null> {
  const h = hashRadarApiKey(key);
  const hit = apiKeyCache.get(h);
  if (hit && Date.now() - hit.at < API_KEY_CACHE_MS) return hit.userId;
  await ensureRadarApiKeysTable();
  const rows = await radarSql<{ user_id: string }>(
    `UPDATE radar_api_keys SET last_used_at = now()
     WHERE key_hash = '${h}' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
     RETURNING user_id`
  );
  const userId = rows[0]?.user_id ?? null;
  apiKeyCache.set(h, { userId, at: Date.now() });
  return userId;
}

/** Resolves the acting HiveMind user from EITHER the browser session cookie or a Radar API key. */
export async function resolveRadarActor(req: NextRequest): Promise<{ userId: string; orgIdHint?: string; via: "session" | "api_key" } | NextResponse> {
  const token = req.cookies.get("hm-token")?.value;
  if (token) {
    try {
      const decoded = jwt.verify(token, process.env.NEXTAUTH_SECRET || "fallback-secret") as { userId: string; orgId: string };
      return { userId: decoded.userId, orgIdHint: decoded.orgId, via: "session" };
    } catch {
      // fall through to an API key if one was also sent; otherwise report the bad session below
      if (!readRadarApiKey(req)) return NextResponse.json({ error: "Invalid or expired token" }, { status: 401 });
    }
  }
  const key = readRadarApiKey(req);
  if (key) {
    const userId = await userIdForRadarApiKey(key);
    if (!userId) return NextResponse.json({ error: "Invalid, expired or revoked API key" }, { status: 401 });
    return { userId, via: "api_key" };
  }
  return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
}

export async function requireRadarAccess(
  req: NextRequest,
  minLevel: "view" | "edit" = "view",
): Promise<{ userId: string; orgId: string; role: string; via: "session" | "api_key"; isReviewer: boolean } | NextResponse> {
  const who = await resolveRadarActor(req);
  if (who instanceof NextResponse) return who;

  const actor = await db.user.findUnique({
    where: { id: who.userId },
    select: { role: true, organizationId: true, email: true },
  });
  if (!actor) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const orgId = actor.organizationId ?? who.orgIdHint ?? "";
  const level = await getRadarAccessLevel(who.userId, actor.role, orgId);
  if (!hasModuleAccess({ radar: level }, "radar", minLevel)) {
    return NextResponse.json({ error: "You don't have access to Radar" }, { status: 403 });
  }

  // Reviewer = the one person who sees irrelevant records, the Logs / API Keys tabs, and can delete permanently.
  return { userId: who.userId, orgId, role: actor.role, via: who.via, isReviewer: (actor.email || "").toLowerCase() === RADAR_DELETE_EMAIL };
}

/**
 * Column allowlists for direct record editing — never trust a client-supplied
 * column name. `id`/`created_at`/`updated_at` and any auto-managed timestamp
 * fields (validated_at, linkedin_checked_at, upload_job_id) are deliberately
 * excluded; those are only ever written by automated pipelines (validate,
 * enrich, upload), not by hand.
 */
export const EDITABLE_COLUMNS: Record<"accounts" | "contacts", string[]> = {
  accounts: [
    "name", "domain", "vertical", "industry", "sub_industry", "account_size",
    "employee_range", "revenue_range", "company_location", "country", "linkedin_url",
    "sdr_owner", "parent_company", "no_of_stores",
    "platform", "alt_names", "source",
  ],
  contacts: [
    "account_id", "first_name", "last_name", "full_name", "title", "company_name", "email",
    "email_status", "phone", "phone2", "location", "country", "linkedin_url", "vertical",
    "domain", "validated_company", "parent_company", "sdr_owner", "seniority_level",
    "functional_level", "personal_email", "headline", "hubspot_excluded", "source",
  ],
};

/**
 * Updates a single row by id, restricted to EDITABLE_COLUMNS for that table.
 * Uses the service-role key (writes bypass anon-key RLS the same way every
 * other write in this codebase already does). Throws on any disallowed
 * column name instead of silently dropping it — a typo should fail loud, not
 * quietly save nothing.
 */
export async function updateRow(
  table: "accounts" | "contacts",
  id: string,
  fields: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!RADAR_SUPABASE_URL || !RADAR_SUPABASE_SERVICE_KEY) {
    throw new Error("Radar Supabase service key is not configured");
  }
  const allowed = EDITABLE_COLUMNS[table];
  const keys = Object.keys(fields);
  const bad = keys.filter((k) => !allowed.includes(k));
  if (bad.length) throw new Error(`Not editable: ${bad.join(", ")}`);
  if (!keys.length) throw new Error("No fields to update");

  const r = await fetch(`${RADAR_SUPABASE_URL}/rest/v1/${table}?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: serviceHeaders({ Prefer: "return=representation" }),
    body: JSON.stringify(fields),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    throw new Error(`Radar Supabase update failed (${r.status}): ${body || "no details"}`);
  }
  const rows = (await r.json()) as Record<string, unknown>[];
  if (!rows.length) throw new Error("Record not found");
  return rows[0];
}

/** Patches rows matching an arbitrary already-encoded filter fragment (e.g. `email=eq.x@y.com`)
 * instead of by id — for callers whose only handle on a row is a natural key like an email. */
export async function patchByFilter(
  table: string,
  filterQuery: string,
  fields: Record<string, unknown>,
): Promise<void> {
  if (!RADAR_SUPABASE_URL || !RADAR_SUPABASE_SERVICE_KEY) {
    throw new Error("Radar Supabase service key is not configured");
  }
  const r = await fetch(`${RADAR_SUPABASE_URL}/rest/v1/${table}?${filterQuery}`, {
    method: "PATCH",
    headers: serviceHeaders({ Prefer: "return=minimal" }),
    body: JSON.stringify(fields),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    throw new Error(`Radar Supabase patch failed (${r.status}): ${body || "no details"}`);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Filters a client-supplied id list down to well-formed UUIDs, so it's safe to splice into a
 * PostgREST `id=in.(...)` filter without any of them containing filter-breaking characters. */
function sanitizeIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  return ids.filter((id): id is string => typeof id === "string" && UUID_RE.test(id));
}

/**
 * Bulk soft-delete: flags rows as "marked_irrelevant" instead of actually
 * deleting them. This is the only "delete" a radar:edit user (who isn't an
 * owner/admin) ever gets — real removal is a separate, admin-only step (see
 * `deleteMarkedIrrelevant`). Flagged rows are excluded from every normal
 * browse/export query by default.
 */
export async function setMarkedIrrelevant(
  table: "accounts" | "contacts",
  ids: unknown,
  irrelevant: boolean,
  actorEmail: string,
): Promise<number> {
  if (!RADAR_SUPABASE_URL || !RADAR_SUPABASE_SERVICE_KEY) {
    throw new Error("Radar Supabase service key is not configured");
  }
  const safeIds = sanitizeIds(ids);
  if (!safeIds.length) throw new Error("No valid record ids provided");

  const fields = irrelevant
    ? { marked_irrelevant: true, marked_irrelevant_by: actorEmail, marked_irrelevant_at: new Date().toISOString() }
    : { marked_irrelevant: false, marked_irrelevant_by: null, marked_irrelevant_at: null };

  const filter = `id=in.(${safeIds.join(",")})`;
  const r = await fetch(`${RADAR_SUPABASE_URL}/rest/v1/${table}?${filter}`, {
    method: "PATCH",
    headers: serviceHeaders({ Prefer: "return=representation" }),
    body: JSON.stringify(fields),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    throw new Error(`Radar Supabase bulk update failed (${r.status}): ${body || "no details"}`);
  }
  const rows = (await r.json()) as Record<string, unknown>[];
  return rows.length;
}

/**
 * Resolves every id matching a filter fragment, paginating past PostgREST's
 * ~1000-row page cap. Used for "select all N matching your filters" bulk
 * actions — `table` can be a read view (e.g. `contacts_view`, which exposes
 * joined account fields the base `contacts` table doesn't have) since this
 * only ever reads `id`; the caller then applies the actual mutation against
 * the correct writable table via the existing id-based functions. Capped at
 * 20,000 ids as a sanity backstop.
 */
export async function fetchAllIds(table: string, filterQuery: string, max = 20000): Promise<string[]> {
  const pageSize = Math.min(1000, max);
  const maxPages = Math.ceil(max / pageSize);
  const ids: string[] = [];
  for (let page = 0; page < maxPages; page++) {
    const offset = page * pageSize;
    // A "Has contacts" filter targets the embedded account_contact_counts, which PostgREST only allows when it is selected.
    const sel = filterQuery.includes("account_contact_counts=") ? "id,account_contact_counts(contact_count)" : "id";
    const { rows } = await selectFrom(table, `select=${sel}&${filterQuery}`, { from: offset, to: offset + pageSize - 1 });
    ids.push(...(rows as { id: string }[]).map((r) => r.id));
    if (rows.length < pageSize) break;
  }
  return ids;
}

/**
 * Permanent delete — owner/admin only (enforced by the caller checking
 * `access.role`, not just the radar edit level, since a regular radar:edit
 * grant should never reach this). Only ever deletes rows already flagged
 * `marked_irrelevant = true`, so this can't be used to bypass the soft-delete
 * step even if a route forgot to gate on role.
 */
export async function deleteMarkedIrrelevant(table: "accounts" | "contacts", ids: unknown): Promise<number> {
  if (!RADAR_SUPABASE_URL || !RADAR_SUPABASE_SERVICE_KEY) {
    throw new Error("Radar Supabase service key is not configured");
  }
  const safeIds = sanitizeIds(ids);
  if (!safeIds.length) throw new Error("No valid record ids provided");

  const filter = `id=in.(${safeIds.join(",")})&marked_irrelevant=eq.true`;
  const r = await fetch(`${RADAR_SUPABASE_URL}/rest/v1/${table}?${filter}`, {
    method: "DELETE",
    headers: serviceHeaders({ Prefer: "return=representation" }),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    throw new Error(`Radar Supabase delete failed (${r.status}): ${body || "no details"}`);
  }
  const rows = (await r.json()) as Record<string, unknown>[];
  return rows.length;
}

/** Only this person may PERMANENTLY delete irrelevant records. Everyone with Radar access can mark/unmark them. */
export const RADAR_DELETE_EMAIL = "sushant.mohan@clickpost.ai";
export async function canDeleteIrrelevant(userId: string): Promise<boolean> {
  const u = await db.user.findUnique({ where: { id: userId }, select: { email: true } });
  return (u?.email || "").toLowerCase() === RADAR_DELETE_EMAIL;
}
