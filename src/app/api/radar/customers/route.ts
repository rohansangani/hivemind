import { NextRequest, NextResponse } from "next/server";
import { radarSql, requireRadarAccess } from "@/lib/radar/supabase";

/**
 * Radar → Customers tab. One row per parent customer (expandable to its brands), built from radar_customer_map
 * (docs/sql/2026-12-18_radar_customers.sql) plus every account HubSpot has made a customer that no list has mapped yet.
 *
 *   ?view=all | new (became a customer in the last 30 days) | unmapped (customer in Radar/HubSpot, not in any customer list)
 *   &q=search (name / domain / brand slug)  &page=1  &pageSize=50  &format=csv (every matching brand, no paging)
 */
export const maxDuration = 60;

const esc = (s: string) => s.replace(/'/g, "''");

interface CustomerRow {
  account_id: string | null; domain: string | null; name: string | null; brand_count: number; stage: string | null;
  customer_since: string | null; customer_source: string | null; vertical: string | null; mapped: boolean;
  contacts: number; brands: { slug: string; domain: string; kind: string; stage: string | null }[]; total: number;
}

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

export async function GET(req: NextRequest) {
  const access = await requireRadarAccess(req);
  if (access instanceof NextResponse) return access;
  const sp = req.nextUrl.searchParams;
  const view = ["all", "new", "unmapped"].includes(sp.get("view") || "") ? (sp.get("view") as string) : "all";
  const q = (sp.get("q") || "").trim().toLowerCase().slice(0, 80);
  const csv = sp.get("format") === "csv";
  const pageSize = csv ? 5000 : Math.min(200, Math.max(10, Number(sp.get("pageSize")) || 50));
  const page = Math.max(1, Number(sp.get("page")) || 1);

  const where: string[] = [];
  if (view === "new") where.push(`u.customer_since >= now() - interval '30 days'`);
  if (view === "unmapped") where.push(`NOT u.mapped`);
  if (q) where.push(`u.hay LIKE '%${esc(q).replace(/[%_]/g, "")}%'`);

  try {
    const rows = await radarSql<CustomerRow>(`
      WITH par AS (
        SELECT m.parent_account_id AS account_id, lower(m.parent_domain) AS domain, coalesce(pa.name, max(m.parent_name)) AS name,
               count(*)::int AS brand_count, pa.hubspot_lifecycle_stage AS stage, pa.customer_since, pa.customer_source, pa.vertical, true AS mapped,
               jsonb_agg(jsonb_build_object('slug', m.brand_slug, 'domain', m.brand_domain, 'kind', m.kind, 'stage', ba.hubspot_lifecycle_stage) ORDER BY m.brand_slug) AS brands,
               lower(concat_ws(' ', pa.name, max(m.parent_name), lower(m.parent_domain), string_agg(m.brand_slug || ' ' || m.brand_domain, ' '))) AS hay
        FROM radar_customer_map m
        LEFT JOIN accounts pa ON pa.id = m.parent_account_id
        LEFT JOIN accounts ba ON ba.id = m.account_id
        GROUP BY m.parent_account_id, lower(m.parent_domain), pa.name, pa.hubspot_lifecycle_stage, pa.customer_since, pa.customer_source, pa.vertical
      ), un AS (
        SELECT a.id AS account_id, a.domain, a.name, 0 AS brand_count, a.hubspot_lifecycle_stage AS stage, a.customer_since, a.customer_source, a.vertical, false AS mapped,
               '[]'::jsonb AS brands, lower(concat_ws(' ', a.name, a.domain)) AS hay
        FROM accounts a
        WHERE a.customer AND NOT EXISTS (SELECT 1 FROM radar_customer_map m WHERE m.account_id = a.id OR m.parent_account_id = a.id)
      ), u AS (SELECT * FROM par UNION ALL SELECT * FROM un),
      f AS (
        SELECT u.*, count(*) OVER () AS total FROM u
        ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY u.customer_since DESC NULLS LAST, lower(u.name)
        LIMIT ${pageSize} OFFSET ${csv ? 0 : (page - 1) * pageSize}
      )
      -- two index-friendly counts (an OR across them would seq-scan ~1M contacts per row)
      SELECT f.*, ((SELECT count(*) FROM contacts c WHERE c.account_id = f.account_id)
                 + (SELECT count(*) FROM contacts c WHERE c.account_id IN (SELECT m.account_id FROM radar_customer_map m WHERE m.parent_account_id = f.account_id AND m.account_id <> f.account_id)))::int AS contacts
      FROM f`);

    if (csv) {
      const head = ["Parent", "Parent domain", "Brand", "Brand domain", "Kind", "HubSpot stage", "Customer since", "Customer source", "Vertical", "Contacts"];
      const lines = [head.map(csvCell).join(",")];
      for (const r of rows) {
        const base = [r.name, r.domain];
        const tail = [r.customer_since ? String(r.customer_since).slice(0, 10) : "", r.customer_source || "", r.vertical || "", r.contacts];
        if (!r.brands?.length) lines.push([...base, "", "", r.mapped ? "" : "not mapped yet", r.stage || "", ...tail].map(csvCell).join(","));
        for (const b of r.brands || []) lines.push([...base, b.slug, b.domain, b.kind, b.stage || r.stage || "", ...tail].map(csvCell).join(","));
      }
      return new NextResponse(lines.join("\n"), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="radar-customers-${new Date().toISOString().slice(0, 10)}.csv"` } });
    }

    const [counts] = await radarSql<{ parents: number; brands: number; unmapped: number; new30: number }>(`
      SELECT (SELECT count(DISTINCT lower(parent_domain)) FROM radar_customer_map)::int AS parents,
             (SELECT count(*) FROM radar_customer_map)::int AS brands,
             (SELECT count(*) FROM accounts a WHERE a.customer AND NOT EXISTS (SELECT 1 FROM radar_customer_map m WHERE m.account_id = a.id OR m.parent_account_id = a.id))::int AS unmapped,
             (SELECT count(*) FROM accounts WHERE customer AND customer_since >= now() - interval '30 days')::int AS new30`);
    return NextResponse.json({ rows, total: Number(rows[0]?.total || 0), page, pageSize, summary: counts }, { headers: { "Cache-Control": "private, max-age=30" } });
  } catch (err) {
    console.error("Radar customers error:", err);
    return NextResponse.json({ error: "Failed to load customers" }, { status: 502 });
  }
}
