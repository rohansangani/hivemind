import { NextRequest, NextResponse } from "next/server";
import { refreshDue } from "@/lib/radar/statsCache";

export const maxDuration = 300;

/** Vercel cron (every 10 min): recomputes any dashboard numbers past their TTL into radar_stats_cache. `?force=1` recomputes everything. */
export async function GET(req: NextRequest) {
  const auth = req.headers.get("authorization");
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const out = await refreshDue(270_000, req.nextUrl.searchParams.get("force") === "1");
  return NextResponse.json(out);
}
