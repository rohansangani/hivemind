import { radarSql, INDUSTRY_SEP } from "@/lib/radar/supabase";

/**
 * Filter-dropdown options for Radar Accounts/Contacts (moved out of api/radar/options so the stats cron can
 * precompute them into radar_stats_cache — see statsCache.ts OPTIONS_* keys). Every function here scans the
 * 1M+ row tables, so it must only run from the cache refresh, never per page load.
 */
// Canonical order for the clean buckets (docs/sql/2026-11-04_firmographics_clean.sql).
const EMPLOYEE_ORDER = ["1-10", "11-50", "51-200", "201-500", "501-1,000", "1,001-5,000", "5,001-10,000", "10,001+"];
const REVENUE_ORDER = ["Under $1M", "$1M-$10M", "$10M-$50M", "$50M-$100M", "$100M-$500M", "$500M-$1B", "$1B+", "Unknown"];
const MONTHLY_ORDER = ["Under $10K", "$10K-$25K", "$25K-$50K", "$50K-$100K", "$100K-$250K", "$250K-$500K", "$500K-$1M", "$1M-$5M", "$5M+", "Unknown"];


type G = { k: string; v: string | null; v2: string | null; n: number };
const ACC_DISTINCT = ["industry", "sub_industry", "account_size", "employee_range", "revenue_range", "country", "state", "hubspot_lifecycle_stage", "hubspot_lead_status", "sdr_owner", "source"];
const ACC_COUNTED = ["employee_bucket", "revenue_bucket", "monthly_revenue_bucket", "platform", "city"];
const CON_DISTINCT = ["hubspot_lifecycle_stage", "hubspot_lead_status", "sdr_owner", "source", "country"];

/**
 * One table scan returning several GROUP BYs at once (GROUPING SETS) — was ~20 separate full scans of the 1M+ row tables.
 * `distinct` columns group over every row (like the old SELECT DISTINCT); `counted` ones only over rows not marked
 * irrelevant (k = column name, v = value; the industry tree comes back as k = 'tree', v = category, v2 = subcategory).
 */
function groupingScan(table: string, distinct: string[], counted: string[], tree: boolean) {
  const keyCase = [
    ...distinct.map((c) => `WHEN GROUPING(${c}) = 0 THEN '${c}'`),
    ...counted.map((c) => `WHEN GROUPING(${c}) = 0 THEN 'live:${c}'`),
    ...(tree ? ["WHEN GROUPING(industry_category) = 0 THEN 'tree'"] : []),
  ].join(" ");
  const cols = [...distinct, ...counted, ...(tree ? ["industry_category"] : [])];
  const sets = [...distinct.map((c) => `(${c})`), ...counted.map((c) => `(live, ${c})`), ...(tree ? ["(live, industry_category, industry_subcategory)"] : [])];
  return radarSql<G & { live: boolean | null }>(`
    SELECT CASE ${keyCase} END AS k, COALESCE(${cols.map((c) => `${c}::text`).join(", ")}) AS v, ${tree ? "industry_subcategory" : "NULL::text"} AS v2, ${counted.length || tree ? "live" : "NULL::boolean"} AS live, count(*)::int AS n
    FROM (SELECT ${[...new Set([...cols, ...(tree ? ["industry_subcategory"] : [])])].join(", ")}, marked_irrelevant IS NOT TRUE AS live FROM ${table}) t
    GROUP BY GROUPING SETS (${sets.join(", ")})`);
}

/** Builds every filter option: 3 scans (accounts grouping sets, accounts installed apps, contacts grouping sets). */
export async function computeOptions() {
    const [accRows, conRows, appsRows] = await Promise.all([
      groupingScan("accounts", ACC_DISTINCT, ACC_COUNTED, true),
      groupingScan("contacts", CON_DISTINCT, [], false),
      radarSql<{ v: string; n: number }>(`SELECT btrim(app) v, count(*)::int n FROM accounts, unnest(string_to_array(installed_apps, ',')) app WHERE installed_apps IS NOT NULL AND marked_irrelevant IS NOT TRUE AND btrim(app) <> '' GROUP BY 1 ORDER BY 2 DESC LIMIT 500`),
    ]);
    const ok = (v: string | null): v is string => v != null && v !== "";
    // Distinct lists: sorted like the old `ORDER BY 1` (plain text order).
    const distinctOf = (rows: (G & { live: boolean | null })[], col: string) => rows.filter((r) => r.k === col && ok(r.v)).map((r) => r.v as string).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    // Counted lists: only non-irrelevant rows, biggest first.
    const countedOf = (col: string, max?: number) => accRows.filter((r) => r.k === `live:${col}` && r.live && ok(r.v)).map((r) => ({ v: r.v as string, n: r.n })).sort((x, y) => y.n - x.n).slice(0, max);
    const [industries, subIndustries, accountSizes, employeeRanges, revenueRanges, countries, states, accLifecycle, accLead, accSdr, accSources] =
      ACC_DISTINCT.map((c) => distinctOf(accRows, c));
    const [conLifecycle, conLead, conSdr, conSources, contactCountries] = CON_DISTINCT.map((c) => distinctOf(conRows, c));
    const tree = accRows.filter((r) => r.k === "tree" && r.live && ok(r.v)).map((r) => ({ c: r.v as string, s: r.v2 as string, n: r.n }));
    const emp = countedOf("employee_bucket"), rev = countedOf("revenue_bucket"), mon = countedOf("monthly_revenue_bucket"), plat = countedOf("platform"), cityRows = countedOf("city", 3000);
    const cats = new Map<string, { n: number; subs: { s: string; n: number }[] }>();
    for (const r of tree) {
      const e = cats.get(r.c) || { n: 0, subs: [] };
      e.n += r.n; if (r.s) e.subs.push({ s: r.s, n: r.n });
      cats.set(r.c, e);
    }
    const industryGroups: string[] = [];
    const industryGroupCounts: Record<string, number> = {};
    for (const [c, e] of [...cats.entries()].sort((a, b) => (a[0] === "Other" ? 1 : b[0] === "Other" ? -1 : b[1].n - a[1].n))) {
      industryGroups.push(c); industryGroupCounts[c] = e.n;
      for (const sub of e.subs.sort((a, b) => b.n - a.n)) { const k = `${c}${INDUSTRY_SEP}${sub.s}`; industryGroups.push(k); industryGroupCounts[k] = sub.n; }
    }
    const ordered = (rows: { v: string; n: number }[], order: string[]) => {
      const m = new Map(rows.map((r) => [r.v, r.n]));
      return { list: order.filter((v) => m.has(v)), counts: Object.fromEntries(order.filter((v) => m.has(v)).map((v) => [v, m.get(v)!])) };
    };
    const empB = ordered(emp, EMPLOYEE_ORDER), revB = ordered(rev, REVENUE_ORDER), monB = ordered(mon, MONTHLY_ORDER);
    const union = (...lists: string[][]) => [...new Set(lists.flat())].sort((a, b) => a.localeCompare(b));
    return {
      industries, subIndustries, employeeRanges, revenueRanges, countries, states,
      lifecycleStages: union(accLifecycle, conLifecycle),
      leadStatuses: union(accLead, conLead),
      sdrOwners: union(accSdr, conSdr),
      accountSources: accSources, contactSources: conSources, contactCountries,
      industryGroups, industryGroupCounts,
      employeeBuckets: empB.list, employeeBucketCounts: empB.counts,
      revenueBuckets: revB.list, revenueBucketCounts: revB.counts,
      monthlyRevenueBuckets: monB.list, monthlyRevenueBucketCounts: monB.counts,
      installedApps: appsRows.map((r) => r.v), installedAppCounts: Object.fromEntries(appsRows.map((r) => [r.v, r.n])),
      cities: cityRows.map((r) => r.v), cityCounts: Object.fromEntries(cityRows.map((r) => [r.v, r.n])),
      platforms: plat.map((r) => r.v), platformCounts: Object.fromEntries(plat.map((r) => [r.v, r.n])),
      accountSizes: accountSizes.filter((v) => /[a-z]/i.test(v)),
    };
}

/** Source + vertical lists (with counts) are relabelled/merged by SQL, so they are always read live — never stale. */
export async function liveLists() {
  const grp = (sql: string) => radarSql<{ v: string; n: number }>(sql);
  const [aSrc, cSrc, aVert, cVert] = await Promise.all([
    grp(`SELECT source v, count(*)::int n FROM accounts WHERE source IS NOT NULL AND source <> '' AND marked_irrelevant IS NOT TRUE GROUP BY 1 ORDER BY 2 DESC`),
    grp(`SELECT source v, count(*)::int n FROM contacts WHERE source IS NOT NULL AND source <> '' AND marked_irrelevant IS NOT TRUE GROUP BY 1 ORDER BY 2 DESC`),
    grp(`SELECT v, count(*)::int n FROM accounts, unnest(CASE WHEN verticals IS NULL OR cardinality(verticals) = 0 THEN ARRAY[vertical] ELSE verticals END) v WHERE v IS NOT NULL AND marked_irrelevant IS NOT TRUE GROUP BY 1`),
    grp(`SELECT v, count(*)::int n FROM contacts, unnest(verticals) v WHERE marked_irrelevant IS NOT TRUE GROUP BY 1`),
  ]);
  const obj = (rows: { v: string; n: number }[]) => Object.fromEntries(rows.map((r) => [r.v, r.n]));
  return {
    accountSources: aSrc.map((r) => r.v), accountSourceCounts: obj(aSrc),
    contactSources: cSrc.map((r) => r.v), contactSourceCounts: obj(cSrc),
    accountVerticalCounts: obj(aVert), contactVerticalCounts: obj(cVert),
  };
}

