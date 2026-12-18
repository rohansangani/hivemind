import { radarSql } from "@/lib/radar/supabase";

/** One row per parent customer (brands nested) + every customer account no list has mapped yet. Heavy (~10 s), so it is
 * precomputed into radar_stats_cache under the "customers" key and filtered / paged in memory by /api/radar/customers. */
export interface CustomerRow {
  account_id: string | null; domain: string | null; name: string | null; brand_count: number; stage: string | null;
  customer_since: string | null; customer_source: string | null; vertical: string | null; mapped: boolean;
  contacts: number; brands: { slug: string; domain: string; kind: string; stage: string | null }[]; hay: string;
}
export interface CustomersPayload { rows: CustomerRow[]; summary: { parents: number; brands: number; unmapped: number; new30: number } }

export async function computeCustomers(): Promise<CustomersPayload> {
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
    -- contact counts for every involved account in ONE indexed pass (correlated per-row counts took over a minute)
    ids AS (SELECT account_id AS id FROM u WHERE account_id IS NOT NULL UNION SELECT account_id FROM radar_customer_map WHERE account_id IS NOT NULL),
    cc AS MATERIALIZED (SELECT c.account_id, count(*)::int AS n FROM contacts c WHERE c.account_id IN (SELECT id FROM ids) GROUP BY c.account_id),
    kids AS (SELECT m.parent_account_id AS pid, sum(cc.n)::int AS n FROM radar_customer_map m JOIN cc ON cc.account_id = m.account_id WHERE m.account_id <> m.parent_account_id GROUP BY m.parent_account_id)
    SELECT u.*, (coalesce((SELECT n FROM cc WHERE cc.account_id = u.account_id), 0) + coalesce((SELECT n FROM kids WHERE kids.pid = u.account_id), 0))::int AS contacts
    FROM u ORDER BY u.customer_since DESC NULLS LAST, lower(u.name)`);
  const mappedRows = rows.filter((r) => r.mapped);
  return {
    rows,
    summary: {
      parents: mappedRows.length,
      brands: mappedRows.reduce((n, r) => n + r.brand_count, 0),
      unmapped: rows.length - mappedRows.length,
      new30: rows.filter((r) => r.customer_since && Date.now() - new Date(r.customer_since).getTime() < 30 * 86_400_000).length,
    },
  };
}
