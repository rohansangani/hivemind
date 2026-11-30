import { radarSql, rpc } from "@/lib/radar/supabase";

/** Builds the whole Radar overview payload (a few seconds of aggregation). Used by the stats route + the refresh cron. */
interface GrowthRow {
  out_snapshot_date: string;
  out_vertical: string;
  out_contacts: number;
  out_nonempty_domains: number;
  out_avg_per_domain: number | null;
  out_verified: number;
  out_validated: number;
  out_total_accounts: number;
}

export async function computeStats() {
    // Counts: ONE accounts scan and ONE contacts scan (was 16 separate PostgREST counts fired in parallel, which
    // contended with each other and pushed the whole dashboard past its time limit).
    const V = ["B2B", "D2C", "US", "Crossborder", "EU", "Global"];
    const ne = "hubspot_excluded IS NOT TRUE";
    const blank = `(email IS NULL OR email = '') AND ${ne}`;
    const [accRows, accTotalRows, conRows, statusMatrix, domainStats, accountCoverage, growthRaw] = await Promise.all([
      // An account counts under every vertical on its list (one row can carry several).
      radarSql<{ vertical: string | null; n: number }>("SELECT v AS vertical, count(*)::int n FROM accounts, LATERAL unnest(CASE WHEN verticals IS NULL OR cardinality(verticals) = 0 THEN ARRAY[vertical] ELSE verticals END) v GROUP BY v"),
      radarSql<{ n: number; assigned: number }>("SELECT count(*)::int n, count(*) FILTER (WHERE cardinality(verticals) > 0)::int assigned FROM accounts"),
      radarSql<Record<string, number>>(`SELECT count(*) FILTER (WHERE ${ne})::int total, count(*) FILTER (WHERE ${blank})::int blank, count(*) FILTER (WHERE vertical IS NULL AND ${blank})::int blank_unassigned, ${
        V.map((v) => `count(*) FILTER (WHERE '${v}' = ANY(verticals) AND ${ne})::int c_${v}, count(*) FILTER (WHERE '${v}' = ANY(verticals) AND ${blank})::int b_${v}`).join(", ")
      } FROM contacts`),
      rpc("get_contact_status_matrix"),
      rpc("get_contact_domain_stats"),
      rpc("get_account_coverage"),
      rpc<GrowthRow>("read_growth_snapshots"),
    ]);
    const accBy = (v: string) => accRows.find((r) => r.vertical === v)?.n ?? 0;
    const totalAccounts = accTotalRows[0]?.n ?? 0;
    const c = conRows[0] || {};
    const totalContacts = c.total ?? 0, blankEmailContacts = c.blank ?? 0, blankUnassigned = c.blank_unassigned ?? 0;
    const [b2bAccounts, d2cAccounts, usAccounts, cbAccounts, euAccounts, globalAccounts] = V.map(accBy);
    const [b2bContacts, d2cContacts, usContacts, cbContacts, euContacts, globalContacts] = V.map((v) => c[`c_${v.toLowerCase()}`] ?? 0);
    const [blankB2B, blankD2C, blankUS, blankCB, blankEU, blankGlobal] = V.map((v) => c[`b_${v.toLowerCase()}`] ?? 0);

    const growth = growthRaw.map((r) => ({
      snapshot_date: r.out_snapshot_date,
      vertical: r.out_vertical,
      contacts: r.out_contacts,
      nonempty_domains: r.out_nonempty_domains,
      avg_per_domain: r.out_avg_per_domain,
      verified: r.out_verified,
      validated: r.out_validated,
      total_accounts: r.out_total_accounts,
    }));

    return {
      growth,
      account_coverage: accountCoverage,
      total_accounts: totalAccounts,
      // Distinct accounts with at least one vertical (the per-vertical counts overlap: one row can carry several).
      accounts_assigned: accTotalRows[0]?.assigned ?? 0,
      total_contacts: totalContacts,
      blank_email_contacts: blankEmailContacts,
      blank_email_verticals: { B2B: blankB2B, D2C: blankD2C, US: blankUS, Crossborder: blankCB, EU: blankEU, Global: blankGlobal, unassigned: blankUnassigned },
      verticals: { B2B: b2bAccounts, D2C: d2cAccounts, US: usAccounts, Crossborder: cbAccounts, EU: euAccounts, Global: globalAccounts },
      contact_verticals: { B2B: b2bContacts, D2C: d2cContacts, US: usContacts, Crossborder: cbContacts, EU: euContacts, Global: globalContacts },
      contact_status_matrix: statusMatrix,
      contact_domain_stats: domainStats,
    };
}

