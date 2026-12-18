import { NextRequest, NextResponse } from "next/server";
import { requireRadarAccess, radarSql } from "@/lib/radar/supabase";

/**
 * Radar DB disk usage vs the 8 GB disk (spend cap on → it can't autoscale; Supabase goes read-only at 95%).
 * Reviewer-only; drives the warning banner at the top of Radar. Two catalog reads, cached 10 min per instance.
 */
const DISK_GB = 8;
const WARN_PCT = 80;
let cache: { at: number; data: { usedGb: number; dbGb: number; walGb: number; diskGb: number; pct: number; warn: boolean } } | null = null;

export async function GET(req: NextRequest) {
  const access = await requireRadarAccess(req);
  if (access instanceof NextResponse) return access;
  if (!access.isReviewer) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    if (!cache || Date.now() - cache.at > 10 * 60_000) {
      const [r] = await radarSql<{ db: number; wal: number }>(`SELECT pg_database_size(current_database())::float8 AS db, (SELECT COALESCE(sum(size), 0) FROM pg_ls_waldir())::float8 AS wal`);
      const gb = (b: number) => Math.round((Number(b) / 1024 ** 3) * 100) / 100;
      const dbGb = gb(r.db), walGb = gb(r.wal), usedGb = Math.round((dbGb + walGb + 0.2) * 100) / 100; // +0.2 GB system files
      const pct = Math.round((usedGb / DISK_GB) * 100);
      cache = { at: Date.now(), data: { usedGb, dbGb, walGb, diskGb: DISK_GB, pct, warn: pct >= WARN_PCT } };
    }
    return NextResponse.json(cache.data);
  } catch (err) {
    console.error("Radar disk error:", err);
    return NextResponse.json({ error: "Failed to read disk usage" }, { status: 502 });
  }
}
