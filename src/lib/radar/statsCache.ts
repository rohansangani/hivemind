import { radarSql } from "@/lib/radar/supabase";
import { computeStats } from "@/lib/radar/overviewStats";
import { segmentStats, type Segment } from "@/lib/radar/segmentStats";
import { computeCustomers } from "@/lib/radar/customersData";
import { computeOptions, liveLists } from "@/lib/radar/optionsData";

/**
 * Dashboard numbers are precomputed into `radar_stats_cache` (docs/sql/2026-11-30_radar_stats_cache.sql) by the
 * /api/radar/stats-refresh cron, so opening a tab is one tiny row read instead of a multi-second (StoreLeads India: ~1 min)
 * aggregation over 1M+ rows. Pages serve whatever is stored; a missing row is computed live once and stored.
 */
export interface CacheEntry<T = unknown> { data: T; updatedAt: number }

export const OVERVIEW_KEY = "overview";
export const CUSTOMERS_KEY = "customers";
/** Filter-dropdown options (api/radar/options): the full set and the quick source/vertical lists. */
export const OPTIONS_KEY = "options:full";
export const OPTIONS_LIVE_KEY = "options:live";
/** Stored row-churn signature (pg_stat inserts+deletes on accounts+contacts) the options were last built at. */
const OPTIONS_SIG_KEY = "options:sig";
const SEGMENTS: Array<{ segment: Segment; sub: string }> = [
  { segment: "india", sub: "all" }, { segment: "india", sub: "D2C" }, { segment: "india", sub: "B2B" },
  { segment: "us", sub: "all" }, { segment: "eu", sub: "all" }, { segment: "crossborder", sub: "all" }, { segment: "global", sub: "all" },
  { segment: "tam", sub: "all" }, { segment: "dtc", sub: "all" }, { segment: "slus", sub: "all" }, { segment: "slca", sub: "all" },
];
export const segKey = (segment: Segment, sub: string) => `seg:${segment}:${segment === "india" && ["D2C", "B2B"].includes(sub) ? sub : "all"}`;
/** How stale each may get before the cron recomputes it. */
export const OVERVIEW_TTL_MS = 24 * 60 * 60_000;
export const SEGMENT_TTL_MS = 24 * 60 * 60_000;
/** Older than this and a page open also triggers a background recompute (cron normally keeps it far fresher). */
export const REQUEST_STALE_MS = 26 * 60 * 60_000;
/** Options: rebuilt daily, or sooner once ≥ OPTIONS_CHURN rows were inserted/deleted (an import or enrich run) — at most hourly. */
const OPTIONS_TTL_MS = 24 * 60 * 60_000;
const OPTIONS_MIN_GAP_MS = 60 * 60_000;
const OPTIONS_CHURN = 1000;

const q = (s: string) => s.replace(/'/g, "''");

export async function readCache<T>(key: string): Promise<CacheEntry<T> | null> {
  const rows = await radarSql<{ data: T; ts: number }>(`SELECT data, (extract(epoch FROM updated_at) * 1000)::float8 AS ts FROM radar_stats_cache WHERE key = '${q(key)}'`);
  return rows[0] ? { data: rows[0].data, updatedAt: Number(rows[0].ts) } : null;
}

export async function writeCache(key: string, data: unknown, computeMs: number) {
  const json = JSON.stringify(data).replace(/\$j\$/g, "");
  await radarSql(`INSERT INTO radar_stats_cache (key, data, updated_at, compute_ms) VALUES ('${q(key)}', $j$${json}$j$::jsonb, now(), ${Math.round(computeMs)})
    ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now(), compute_ms = EXCLUDED.compute_ms`);
}

async function compute(key: string): Promise<unknown> {
  if (key === OVERVIEW_KEY) return computeStats();
  if (key === CUSTOMERS_KEY) return computeCustomers();
  if (key === OPTIONS_KEY) return computeOptions();
  if (key === OPTIONS_LIVE_KEY) return liveLists();
  const [, segment, sub] = key.split(":");
  return segmentStats(segment as Segment, sub);
}

const inflight = new Map<string, Promise<unknown>>();
/** Compute + store one key (shared across concurrent callers on this instance). */
export function refreshKey(key: string): Promise<unknown> {
  let p = inflight.get(key);
  if (!p) {
    const t = Date.now();
    p = compute(key).then(async (data) => { await writeCache(key, data, Date.now() - t); return data; }).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

/** Cached read: returns the stored payload, computing it live only when nothing is stored yet (or `force`). */
export async function cachedOrCompute<T>(key: string, opts: { force?: boolean; onStale?: (run: () => Promise<unknown>) => void } = {}): Promise<{ data: T; updatedAt: number }> {
  if (!opts.force) {
    let hit: CacheEntry<T> | null = null;
    try { hit = await readCache<T>(key); } catch { /* table unreachable → fall through to a live compute */ }
    if (hit) {
      if (Date.now() - hit.updatedAt > REQUEST_STALE_MS) opts.onStale?.(() => refreshKey(key));
      return hit;
    }
  }
  const data = (await refreshKey(key)) as T;
  return { data, updatedAt: Date.now() };
}

/** Cron: recompute whatever is past its TTL, stalest first, while time remains. */
export async function refreshDue(budgetMs: number, force = false) {
  const started = Date.now();
  const targets = [{ key: OVERVIEW_KEY, ttl: OVERVIEW_TTL_MS }, { key: CUSTOMERS_KEY, ttl: OVERVIEW_TTL_MS }, ...SEGMENTS.map((s) => ({ key: segKey(s.segment, s.sub), ttl: SEGMENT_TTL_MS }))];
  const ages = await radarSql<{ key: string; age: number }>(`SELECT key, extract(epoch FROM now() - updated_at)::float8 * 1000 AS age FROM radar_stats_cache`).catch(() => []);
  const ageOf = new Map(ages.map((r) => [r.key, Number(r.age)]));
  // Options: daily, or early (≥1 h apart) when rows were added/removed since they were built. pg_stat counters cost nothing to read.
  const churnSig = await radarSql<{ n: number }>(`SELECT COALESCE(sum(n_tup_ins + n_tup_del), 0)::float8 AS n FROM pg_stat_user_tables WHERE relname IN ('accounts', 'contacts')`).then((r) => Number(r[0]?.n ?? 0)).catch(() => null);
  const lastSig = await readCache<{ n: number }>(OPTIONS_SIG_KEY).then((h) => (h ? Number(h.data.n) : null)).catch(() => null);
  const optAge = Math.max(ageOf.get(OPTIONS_KEY) ?? Infinity, ageOf.get(OPTIONS_LIVE_KEY) ?? Infinity);
  const churned = churnSig != null && (lastSig == null || churnSig < lastSig || churnSig - lastSig >= OPTIONS_CHURN);
  const optionsDue = force || optAge >= OPTIONS_TTL_MS || (churned && optAge >= OPTIONS_MIN_GAP_MS);
  const due = targets
    .map((t) => ({ ...t, age: ageOf.get(t.key) ?? Infinity }))
    .filter((t) => force || t.age >= t.ttl)
    .sort((a, b) => b.age - a.age);
  // Options go first: opening Filters depends on them, and they're cheaper than the segment views.
  if (optionsDue) due.unshift({ key: OPTIONS_LIVE_KEY, ttl: OPTIONS_TTL_MS, age: optAge }, { key: OPTIONS_KEY, ttl: OPTIONS_TTL_MS, age: optAge });
  const done: Array<{ key: string; ms: number; error?: string }> = [];
  for (const t of due) {
    // Slow views (StoreLeads India ~1-2 min) need real headroom; don't start one we can't finish.
    if (budgetMs - (Date.now() - started) < (t.key === "seg:tam:all" ? 150_000 : 60_000)) break;
    const t0 = Date.now();
    try { await refreshKey(t.key); done.push({ key: t.key, ms: Date.now() - t0 }); }
    catch (e) { done.push({ key: t.key, ms: Date.now() - t0, error: String((e as Error)?.message || e).slice(0, 160) }); }
  }
  if (optionsDue && churnSig != null && done.some((d) => d.key === OPTIONS_KEY && !d.error)) await writeCache(OPTIONS_SIG_KEY, { n: churnSig }, 0).catch(() => {});
  return { due: due.length, done };
}
