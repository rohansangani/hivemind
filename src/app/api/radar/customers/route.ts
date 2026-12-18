import { NextRequest, NextResponse, after } from "next/server";
import { requireRadarAccess } from "@/lib/radar/supabase";
import { cachedOrCompute, CUSTOMERS_KEY } from "@/lib/radar/statsCache";
import type { CustomersPayload } from "@/lib/radar/customersData";

/**
 * Radar → Customers tab. One row per parent customer (expandable to its brands), built from radar_customer_map
 * (docs/sql/2026-12-18_radar_customers.sql) plus every account HubSpot has made a customer that no list has mapped yet.
 * The heavy query (src/lib/radar/customersData.ts) is precomputed into radar_stats_cache by the stats-refresh cron (every 10 min);
 * this route filters and pages that snapshot in memory.
 *
 *   ?view=all | new (became a customer in the last 30 days) | unmapped (customer in Radar/HubSpot, not in any customer list)
 *   &q=search (name / domain / brand slug)  &page=1  &pageSize=50  &format=csv (every matching brand, no paging)  &fresh=1 (recompute now)
 */
export const maxDuration = 60;

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

export async function GET(req: NextRequest) {
  const access = await requireRadarAccess(req);
  if (access instanceof NextResponse) return access;
  const sp = req.nextUrl.searchParams;
  const view = ["all", "new", "unmapped"].includes(sp.get("view") || "") ? (sp.get("view") as string) : "all";
  const q = (sp.get("q") || "").trim().toLowerCase().slice(0, 80);
  const csv = sp.get("format") === "csv";
  const pageSize = Math.min(200, Math.max(10, Number(sp.get("pageSize")) || 50));
  const page = Math.max(1, Number(sp.get("page")) || 1);

  try {
    const { data, updatedAt } = await cachedOrCompute<CustomersPayload>(CUSTOMERS_KEY, {
      force: sp.get("fresh") === "1",
      onStale: (run) => after(() => run().catch(() => {})),
    });
    const cutoff = Date.now() - 30 * 86_400_000;
    const all = data.rows.filter((r) =>
      (view === "all" || (view === "new" ? !!r.customer_since && new Date(r.customer_since).getTime() >= cutoff : !r.mapped)) && (!q || r.hay.includes(q)));

    if (csv) {
      const head = ["Parent", "Parent domain", "Brand", "Brand domain", "Kind", "HubSpot stage", "Customer since", "Customer source", "Vertical", "Contacts"];
      const lines = [head.map(csvCell).join(",")];
      for (const r of all) {
        const base = [r.name, r.domain];
        const tail = [r.customer_since ? String(r.customer_since).slice(0, 10) : "", r.customer_source || "", r.vertical || "", r.contacts];
        if (!r.brands?.length) lines.push([...base, "", "", r.mapped ? "" : "not mapped yet", r.stage || "", ...tail].map(csvCell).join(","));
        for (const b of r.brands || []) lines.push([...base, b.slug, b.domain, b.kind, b.stage || r.stage || "", ...tail].map(csvCell).join(","));
      }
      return new NextResponse(lines.join("\n"), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="radar-customers-${new Date().toISOString().slice(0, 10)}.csv"` } });
    }

    const rows = all.slice((page - 1) * pageSize, page * pageSize).map(({ hay: _hay, ...r }) => r);
    return NextResponse.json({ rows, total: all.length, page, pageSize, summary: data.summary }, { headers: { "Cache-Control": "private, max-age=30", "X-Stats-Updated": new Date(updatedAt).toISOString() } });
  } catch (err) {
    console.error("Radar customers error:", err);
    return NextResponse.json({ error: "Failed to load customers" }, { status: 502 });
  }
}
