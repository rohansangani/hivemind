import { NextRequest, NextResponse, after } from "next/server";
import { requireRadarAccess } from "@/lib/radar/supabase";
import type { Segment } from "@/lib/radar/segmentStats";
import { cachedOrCompute, segKey } from "@/lib/radar/statsCache";

// A cache miss computes live; the StoreLeads India (tam) view can take 1-2 min when the DB is busy.
export const maxDuration = 300;

/**
 * Dashboard tab data: ?segment=india|us|eu|crossborder|global|tam|dtc|slus|slca (india also takes &sub=all|D2C|B2B).
 * Served from radar_stats_cache, which the /api/radar/stats-refresh cron keeps ~45 min fresh; `&fresh=1` recomputes on the spot.
 */
export async function GET(req: NextRequest) {
  const access = await requireRadarAccess(req);
  if (access instanceof NextResponse) return access;
  const q = req.nextUrl.searchParams;
  const segment = q.get("segment") as Segment;
  if (!["india", "us", "eu", "crossborder", "global", "tam", "dtc", "slus", "slca"].includes(segment)) return NextResponse.json({ error: "Unknown segment" }, { status: 400 });
  try {
    const { data, updatedAt } = await cachedOrCompute(segKey(segment, q.get("sub") || "all"), {
      force: q.get("fresh") === "1",
      onStale: (run) => after(() => run().catch(() => {})),
    });
    return NextResponse.json(data, { headers: { "Cache-Control": "private, max-age=30", "X-Stats-Updated": new Date(updatedAt).toISOString() } });
  } catch (err) {
    console.error("Radar segment stats error:", err);
    return NextResponse.json({ error: "Failed to load segment stats" }, { status: 502 });
  }
}
