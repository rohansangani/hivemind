import { NextRequest, NextResponse } from "next/server";
import { requireRadarAccess, radarSql } from "@/lib/radar/supabase";

/**
 * Radar DB disk usage vs the real provisioned disk (Supabase Mgmt API `config/disk/util`). With the spend cap on the
 * disk can't autoscale past 8 GB and Supabase makes the DB read-only at 95%. Reviewer-only; drives the warning
 * banner at the top of Radar. Cached 10 min per instance.
 */
const WARN_PCT = 80;
type Disk = { usedGb: number; diskGb: number; pct: number; dbGb: number; walGb: number; warn: boolean };
let cache: { at: number; data: Disk } | null = null;
const gb = (b: number) => Math.round((Number(b) / 1024 ** 3) * 100) / 100;

export async function GET(req: NextRequest) {
  const access = await requireRadarAccess(req);
  if (access instanceof NextResponse) return access;
  if (!access.isReviewer) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    if (!cache || Date.now() - cache.at > 10 * 60_000) {
      const [util, [sizes]] = await Promise.all([
        fetch(`https://api.supabase.com/v1/projects/${process.env.RADAR_SUPABASE_PROJECT_REF}/config/disk/util`, {
          headers: { Authorization: `Bearer ${process.env.RADAR_SUPABASE_ACCESS_TOKEN}` },
        }).then((r) => (r.ok ? r.json() : null)).catch(() => null) as Promise<{ metrics?: { fs_size_bytes: number; fs_used_bytes: number } } | null>,
        radarSql<{ db: number; wal: number }>(`SELECT pg_database_size(current_database())::float8 AS db, (SELECT COALESCE(sum(size), 0) FROM pg_ls_waldir())::float8 AS wal`),
      ]);
      // No disk metrics → say nothing rather than guess the disk size (a wrong guess raised a false 98% alarm).
      if (!util?.metrics?.fs_size_bytes) return NextResponse.json({ warn: false });
      const diskGb = gb(util.metrics.fs_size_bytes), usedGb = gb(util.metrics.fs_used_bytes);
      const pct = Math.round((util.metrics.fs_used_bytes / util.metrics.fs_size_bytes) * 100);
      cache = { at: Date.now(), data: { usedGb, diskGb, pct, dbGb: gb(sizes.db), walGb: gb(sizes.wal), warn: pct >= WARN_PCT } };
    }
    return NextResponse.json(cache.data);
  } catch (err) {
    console.error("Radar disk error:", err);
    return NextResponse.json({ error: "Failed to read disk usage" }, { status: 502 });
  }
}
