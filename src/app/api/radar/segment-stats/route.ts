import { NextRequest, NextResponse, after } from "next/server";
import { requireRadarAccess } from "@/lib/radar/supabase";
import { segmentStats, type Segment } from "@/lib/radar/segmentStats";

// The StoreLeads India (tam) view joins ~43k domains to 1.2M accounts + contacts and can take 1-2 min when the DB is busy.
export const maxDuration = 300;

// Per-instance cache: fresh 10 min, served stale up to 60 min while a refresh runs in the background; in-flight loads are shared.
const FRESH_MS = 10 * 60_000, STALE_MS = 60 * 60_000;
const cache = new Map<string, { at: number; data: Awaited<ReturnType<typeof segmentStats>> }>();
const inflight = new Map<string, Promise<Awaited<ReturnType<typeof segmentStats>>>>();
function load(segment: Segment, sub: string) {
  const key = `${segment}:${sub}`;
  let p = inflight.get(key);
  if (!p) {
    p = segmentStats(segment, sub).then((data) => { cache.set(key, { at: Date.now(), data }); return data; }).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

/** Dashboard tab data: ?segment=india|us|eu|crossborder|global|tam|dtc|slus|slca (india also takes &sub=all|D2C|B2B|Crossborder). */
export async function GET(req: NextRequest) {
  const access = await requireRadarAccess(req);
  if (access instanceof NextResponse) return access;
  const q = req.nextUrl.searchParams;
  const segment = q.get("segment") as Segment;
  if (!["india", "us", "eu", "crossborder", "global", "tam", "dtc", "slus", "slca"].includes(segment)) return NextResponse.json({ error: "Unknown segment" }, { status: 400 });
  try {
    const sub = q.get("sub") || "all", key = `${segment}:${sub}`, hit = cache.get(key), age = hit ? Date.now() - hit.at : Infinity;
    if (hit && age < FRESH_MS) return NextResponse.json(hit.data);
    if (hit && age < STALE_MS) { after(() => load(segment, sub).then(() => {}, () => {})); return NextResponse.json(hit.data); }
    return NextResponse.json(await load(segment, sub));
  } catch (err) {
    console.error("Radar segment stats error:", err);
    return NextResponse.json({ error: "Failed to load segment stats" }, { status: 502 });
  }
}
