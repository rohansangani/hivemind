import { NextRequest, NextResponse, after } from "next/server";
import { rpc, requireRadarAccess } from "@/lib/radar/supabase";
import { cachedOrCompute, OVERVIEW_KEY } from "@/lib/radar/statsCache";
import type { computeStats } from "@/lib/radar/overviewStats";

/**
 * Radar dashboard stats — matches radar's own /api/stats response shape exactly (totals, vertical breakdowns,
 * blank-email counts, contact status matrix, per-vertical domain stats, account coverage). Owner/admin gated.
 *
 * The payload (src/lib/radar/overviewStats.ts) is precomputed into radar_stats_cache by the /api/radar/stats-refresh
 * cron (every 10 min), so this is a single row read; `?fresh=1` recomputes on the spot.
 */
export const maxDuration = 60;

// get_growth_snapshots() recomputes + upserts today's row (slow — tens of seconds), so it never runs on the request path:
// the dashboard reads rows via read_growth_snapshots() and today's row is refreshed in the background, at most every 30 min.
let lastGrowthRefresh = 0;
async function refreshGrowthSnapshot() {
  if (Date.now() - lastGrowthRefresh < 30 * 60_000) return;
  lastGrowthRefresh = Date.now();
  try { await rpc("get_growth_snapshots"); } catch { lastGrowthRefresh = 0; }
}

export async function GET(req: NextRequest) {
  const access = await requireRadarAccess(req);
  if (access instanceof NextResponse) return access;

  try {
    after(() => refreshGrowthSnapshot());
    const { data, updatedAt } = await cachedOrCompute<Awaited<ReturnType<typeof computeStats>>>(OVERVIEW_KEY, {
      force: req.nextUrl.searchParams.get("fresh") === "1",
      onStale: (run) => after(() => run().catch(() => {})),
    });
    return NextResponse.json(data, { headers: { "Cache-Control": "private, max-age=30", "X-Stats-Updated": new Date(updatedAt).toISOString() } });
  } catch (err) {
    console.error("Radar stats error:", err);
    return NextResponse.json({ error: "Failed to load radar stats" }, { status: 502 });
  }
}
