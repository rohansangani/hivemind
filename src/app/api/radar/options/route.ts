import { NextRequest, NextResponse, after } from "next/server";
import { requireRadarAccess } from "@/lib/radar/supabase";
import { cachedOrCompute, OPTIONS_KEY, OPTIONS_LIVE_KEY } from "@/lib/radar/statsCache";

/**
 * Radar filter options — complete distinct values (with counts) for the Accounts/Contacts filter dropdowns.
 * Built by lib/radar/optionsData.ts and precomputed into radar_stats_cache by the stats-refresh cron (daily, or
 * within the hour after an import/enrich adds or removes rows), so a page load is one tiny row read instead of
 * ~20 scans of the 1M+ row tables. Owner/admin gated.
 */
export const maxDuration = 300;

// Each server instance also keeps the last read for a few minutes, so repeat opens don't even hit the cache table.
const MEM_MS = 5 * 60_000;
const mem = new Map<string, { at: number; data: unknown }>();
async function read(key: string) {
  const hit = mem.get(key);
  if (hit && Date.now() - hit.at < MEM_MS) return hit.data;
  const { data } = await cachedOrCompute<Record<string, unknown>>(key, { onStale: (run) => after(() => run().catch(() => {})) });
  mem.set(key, { at: Date.now(), data });
  return data;
}

export async function GET(req: NextRequest) {
  const access = await requireRadarAccess(req);
  if (access instanceof NextResponse) return access;

  try {
    const headers = { "Cache-Control": "private, no-cache" };
    // ?live=1 → just the source/vertical lists. The page asks for these separately (kept for compatibility).
    if (new URL(req.url).searchParams.get("live")) return NextResponse.json(await read(OPTIONS_LIVE_KEY), { headers });
    const [full, live] = await Promise.all([read(OPTIONS_KEY), read(OPTIONS_LIVE_KEY)]);
    return NextResponse.json({ ...(full as object), ...(live as object) }, { headers });
  } catch (err) {
    console.error("Radar options error:", err);
    return NextResponse.json({ error: "Failed to load filter options" }, { status: 502 });
  }
}
