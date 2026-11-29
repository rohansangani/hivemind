/**
 * Shared contact-search/export logic — used by both the manual Export tab
 * (src/app/api/radar/export/route.ts) and Ask Halo's search_radar_contacts /
 * export_radar_contacts_csv tools (src/app/api/assistant/route.ts). Keeping
 * this in one place means both paths filter/export identically; the manual
 * Export route is a thin wrapper around these same functions.
 */

import { selectFrom, radarFetch, verticalsFilter, firmographicFilters, expandEmailStatuses } from "@/lib/radar/supabase";

export const DEFAULT_EMAIL_STATUSES = ["safe to send", "verified"];

// Confirmed live: a title value containing a comma ("CEO, Founder") broke the query with "failed
// to parse logic tree"/"unexpected '*'" even though it WAS correctly percent-encoded (%2C).
// That's because standard URL decoding happens once, universally, before PostgREST's OWN embedded
// filter/logic-tree parser (or=(...), and=(...)) ever sees the string — a percent-encoded comma
// and a literal one are indistinguishable to PostgREST by the time it parses, since both decode to
// the same "," beforehand. Percent-encoding solves URL-transport ambiguity, not PostgREST's own
// mini-language ambiguity. The actual fix is PostgREST's own documented convention: a value
// containing one of its reserved structural characters (, . : ( ) ") must be wrapped in literal
// double quotes so its parser treats the whole thing as one atomic string instead of splitting on
// the comma/parens inside it. Applied BEFORE encodeURIComponent, which then just transports the
// quote characters safely (they round-trip back to literal quotes via normal URL decoding, so
// PostgREST still sees them as its own quoting syntax on the other end).
export function encodeFilterValue(v: string): string {
  const needsQuoting = /[,.:()"]/.test(v);
  const quoted = needsQuoting ? `"${v.replace(/"/g, '\\"')}"` : v;
  return encodeURIComponent(quoted);
}

/** Same idea as encodeFilterValue, but for ilike's `*value*` wildcard shorthand — confirmed live
 * that quoting only the INNER value (`*"CEO, Founder"*`) still 400s, since PostgREST's quote
 * detection only recognizes a quote as the very first character of the value token, not one
 * nested after a leading `*`. Quoting the WHOLE wildcarded string instead (`"*CEO, Founder*"`)
 * parses correctly — confirmed against the live DB. */
export function encodeIlikeValue(v: string): string {
  const wildcarded = `*${v}*`;
  const needsQuoting = /[,.:()"]/.test(v);
  return encodeURIComponent(needsQuoting ? `"${wildcarded.replace(/"/g, '\\"')}"` : wildcarded);
}

/** A field value may arrive as a single string or an array of strings — the array form lets one
 * query cover several DB-side variants of the "same" value (e.g. industry stored inconsistently
 * as "Ecommerce"/"E-commerce"/"D2C - Ecommerce") in a single request/single CSV, via PostgREST's
 * `in.()` for exact-match fields. Returns "" when there's nothing to filter on. */
// A request to "also include blanks" (e.g. employee_range not set) had no way to express itself
// through the array-of-values filter shape at all — eq./in. can only ever match a real stored
// value, never SQL NULL. Confirmed live: Ask Halo stalled indefinitely on a request combining this
// with several other filters, repeatedly announcing "let me run the search" without ever actually
// calling the tool — plausibly because there was no way to faithfully honor the "include blanks"
// part of the request. Reserved sentinel the tool schema tells Claude to use for this.
export const BLANK_VALUE_SENTINEL = "__BLANK__";

export function buildInFilter(column: string, value: unknown): string {
  const values = Array.isArray(value) ? value : [value];
  const includeBlanks = values.some((v) => String(v).trim() === BLANK_VALUE_SENTINEL);
  const clean = values.map((v) => String(v).trim()).filter((v) => v && v !== BLANK_VALUE_SENTINEL);
  if (!clean.length) return includeBlanks ? `&${column}=is.null` : "";
  const valueFilter = clean.length === 1 ? `${column}.eq.${encodeFilterValue(clean[0])}` : `${column}.in.(${clean.map(encodeFilterValue).join(",")})`;
  if (includeBlanks) return `&or=(${column}.is.null,${valueFilter})`;
  return clean.length === 1 ? `&${column}=eq.${encodeFilterValue(clean[0])}` : `&${column}=in.(${clean.map(encodeFilterValue).join(",")})`;
}

/** Same idea as buildInFilter but for partial/ilike match columns (title, company) — OR's the
 * ilike clauses together instead of using `in.()`, which only does exact matches. */
export function buildIlikeOrFilter(column: string, value: unknown): string {
  const values = Array.isArray(value) ? value : [value];
  const clean = values.map((v) => String(v).trim()).filter(Boolean);
  if (!clean.length) return "";
  if (clean.length === 1) return `&${column}=ilike.${encodeIlikeValue(clean[0])}`;
  return `&or=(${clean.map((v) => `${column}.ilike.${encodeIlikeValue(v)}`).join(",")})`;
}

/** Any filter column's value can be a single string OR an array of any length — this makes an
 * arbitrarily long array of values on ANY column safe to query, not just title. Every field is
 * combined with AND as usual; only the VALUES within one field are OR'd/IN'd together.
 *
 * OR'ing (or IN'ing) too many values into one query can overflow PostgREST's filter parser or the
 * outbound URL length entirely — confirmed live: a combined-filters Ask Halo request with 10+ real
 * stored title variants 400'd with "failed to parse logic tree"/"unexpected '*'", and every retry
 * hit the exact same failure, looping forever. `kind: "ilike"` fields (free-text, OR'd, one clause
 * per value — title/company) get a much lower chunk size than `kind: "in"` fields (exact-match,
 * PostgREST's compact in.() syntax — vertical/industry/employeeRange/country), which stay cheap at
 * a far higher count. */
export interface ArrayFieldConfig { key: string; chunkSize: number; }

const CONTACT_ARRAY_FIELDS: ArrayFieldConfig[] = [
  { key: "vertical", chunkSize: 40 },
  { key: "industry", chunkSize: 40 },
  { key: "employeeRange", chunkSize: 40 },
  { key: "country", chunkSize: 40 },
  { key: "company", chunkSize: 8 },
  { key: "title", chunkSize: 8 },
];

/** Splits `filters` into one or more filter variants such that no single query ever OR's/IN's more
 * values for one field than `chunkSize` allows — returns the cross product across every currently-
 * oversized field (each combination gets run as its own query and later merged+deduped by id).
 * Capped at MAX_COMBOS as a sanity backstop against several fields all being huge at once; a
 * single field being huge (the realistic case) never comes close to that cap. */
export function splitFilterCombos(filters: Record<string, unknown>, fields: ArrayFieldConfig[]): Record<string, unknown>[] {
  const MAX_COMBOS = 60;
  let combos: Record<string, unknown>[] = [filters];
  for (const { key, chunkSize } of fields) {
    const raw = filters[key];
    const values = (Array.isArray(raw) ? raw : raw != null ? [raw] : []).map((v) => String(v).trim()).filter(Boolean);
    if (values.length <= chunkSize) continue; // not oversized for this field — leave combos as-is
    const valueChunks: string[][] = [];
    for (let i = 0; i < values.length; i += chunkSize) valueChunks.push(values.slice(i, i + chunkSize));
    const next: Record<string, unknown>[] = [];
    outer: for (const combo of combos) {
      for (const chunk of valueChunks) {
        if (next.length >= MAX_COMBOS) break outer;
        next.push({ ...combo, [key]: chunk });
      }
    }
    combos = next;
  }
  return combos;
}

function contactFilterCombos(filters: Record<string, unknown>): Record<string, unknown>[] {
  return splitFilterCombos(filters, CONTACT_ARRAY_FIELDS);
}

/** Fetches every contacts_view row matching `filters`, transparently chunking any oversized filter
 * array across multiple queries (see splitFilterCombos) and deduping the merged result by id — a
 * contact matching more than one chunk's clause would otherwise be double-counted. */
async function fetchContactRows(filters: Record<string, unknown>): Promise<{ rows: Record<string, unknown>[]; truncated: boolean }> {
  const combos = contactFilterCombos(filters);
  // Combos run with BOUNDED concurrency, not fully sequential or fully parallel — confirmed live
  // both extremes fail: sequential (one combo waiting on the previous) was a real contributor to
  // Ask Halo's CSV export 504ing on a combined multi-filter request, but firing every combo at once
  // (a title filter alone can split into a dozen-plus leading-wildcard ILIKE chunks) overloaded
  // Supabase's connection pooler and came back as a flat 500 instead. See mapWithConcurrency.
  const results = await mapWithConcurrency(combos, 5, (f) => fetchAllPages("contacts_view", buildContactQuery(f)));
  const byId = new Map<string, Record<string, unknown>>();
  let truncated = false;
  for (const { rows, truncated: t } of results) {
    if (t) truncated = true;
    for (const row of rows) byId.set(String(row.id), row);
  }
  return { rows: [...byId.values()], truncated };
}

export function buildContactQuery(filters: Record<string, unknown>): string {
  let q = "select=*&order=id.asc";
  // Every column below now accepts a single string OR an array of any length (see
  // splitFilterCombos above for how a large array stays safe) — not just industry/title.
  // Vertical = every vertical the contact counts under (own + Crossborder overlay), not just its own.
  if (filters.vertical) {
    const vs = (Array.isArray(filters.vertical) ? filters.vertical : [filters.vertical]).map((v) => String(v).trim());
    const real = vs.filter((v) => v && v !== BLANK_VALUE_SENTINEL);
    if (vs.includes(BLANK_VALUE_SENTINEL)) q += real.length ? `&or=(verticals.eq.%7B%7D,verticals.ov.%7B${real.map((v) => encodeURIComponent(`"${v}"`)).join(",")}%7D)` : `&verticals=eq.%7B%7D`;
    else q += verticalsFilter(real);
  }
  if (filters.industry) q += buildInFilter("industry", filters.industry);
  if (filters.employeeRange) q += buildInFilter("employee_range", filters.employeeRange);
  if (filters.country) q += buildInFilter("country", filters.country);
  q += firmographicFilters(filters);
  if (filters.company) q += buildIlikeOrFilter("company_name", filters.company);
  // title may be a single string or an array of strings (multiple job-title buckets in one
  // combined export, e.g. ["Founder", "Co-Founder", "Operations"]) — OR'd together so one query/
  // one CSV covers all of them instead of needing a separate call per title.
  if (filters.title) q += buildIlikeOrFilter("title", filters.title);
  if (filters.search) {
    const s = encodeIlikeValue(String(filters.search));
    q += `&or=(email.ilike.${s},first_name.ilike.${s},last_name.ilike.${s})`;
  }
  // Only contacts with a non-blank email are exportable — unless the caller explicitly asked for
  // EVERYTHING (filters.includeNoEmail, the Export tab's "Include everything" option), in which
  // case rows with no email come through too.
  if (filters.includeNoEmail !== true) q += `&email=not.is.null&email=neq.`;
  // Records flagged as irrelevant are never included in an export.
  q += `&marked_irrelevant=eq.false`;
  return q;
}

// Same "unvalidated means email_status IS NULL" convention used everywhere else in radar.
export function contactStatusFilter(rawStatuses: string[]): string {
  const wantsUnvalidated = rawStatuses.includes("unvalidated");
  const rest = rawStatuses.filter((s) => s !== "unvalidated").map((s) => s.toLowerCase().trim());
  if (wantsUnvalidated && rest.length) return `&or=(email_status.is.null,email_status.in.(${rest.map(encodeFilterValue).join(",")}))`;
  if (wantsUnvalidated) return `&email_status=is.null`;
  if (rest.length) return `&email_status=in.(${rest.map(encodeFilterValue).join(",")})`;
  return "";
}

export function csvCell(v: unknown): string {
  return `"${(v ?? "").toString().replace(/"/g, '""')}"`;
}

export async function fetchAllPages(table: string, query: string): Promise<{ rows: Record<string, unknown>[]; truncated: boolean }> {
  const pageSize = 1000;
  const maxPages = 60; // cap ~60k rows to stay within the function time budget
  const all: Record<string, unknown>[] = [];
  let truncated = false;
  for (let page = 0; page < maxPages; page++) {
    const offset = page * pageSize;
    // A single flaky 500 from Supabase's connection pooler (confirmed live under concurrent load —
    // see mapWithConcurrency below) shouldn't kill an otherwise-fine export. One retry after a short
    // backoff before actually giving up on this page.
    let result: { rows: unknown[]; total: number } | undefined;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        result = await selectFrom(table, query, { from: offset, to: offset + pageSize - 1 });
        break;
      } catch (e) {
        lastErr = e;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 500 + Math.random() * 500));
      }
    }
    if (!result) throw lastErr;
    if (!result.rows.length) break;
    all.push(...(result.rows as Record<string, unknown>[]));
    if (result.rows.length < pageSize) break;
    if (page === maxPages - 1) truncated = true;
  }
  return { rows: all, truncated };
}

/** Runs `items` through `fn` with at most `limit` in flight at once — confirmed live that firing
 * every chunked filter combo at Supabase simultaneously (a title filter alone can split into a
 * dozen-plus leading-wildcard ILIKE chunks, none of which can use an index) can overload Supabase's
 * connection pooler and come back as a flat 500, not a timeout — full sequential was too slow
 * (the original 504 cause) but full-parallel traded one failure mode for another. This keeps
 * meaningful concurrency without hammering the pooler with 15+ simultaneous heavy scans. */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Normalizes a possibly-absent, possibly-not-actually-an-array emailStatuses input down to a
 * real string array, falling back to the default safe-to-send/verified set. */
function normalizeEmailStatuses(emailStatuses: unknown): string[] {
  return expandEmailStatuses(Array.isArray(emailStatuses) && emailStatuses.length ? (emailStatuses as string[]) : DEFAULT_EMAIL_STATUSES);
}

/**
 * General-purpose list-hygiene rule — "no more than N per account/domain/company", "just one
 * per X" — rather than a single hardcoded "max per account" flag. Ask Halo populates `field`
 * dynamically from whatever grouping the user actually describes in plain language, so this one
 * primitive covers the whole family of these requests instead of needing a new flag per phrasing.
 */
export interface GroupCapConstraint {
  /** Which column defines a "group" — account_id/company_name for "per account", domain for
   * "per domain/company website", etc. Any real column on the row works. */
  field: string;
  /** Max rows to keep per distinct value of `field`. */
  max: number;
}

const EMAIL_STATUS_QUALITY: Record<string, number> = {
  "safe to send": 5, "verified": 4, "risky": 2, "unknown": 1, "invalid": 0,
};

/** Applies a group cap to an already-filtered row set. When a group has more than `max` rows,
 * keeps the highest-quality ones first (by email_status: safe to send > verified > risky >
 * unknown > invalid > unvalidated) rather than an arbitrary/first-seen order, so capping doesn't
 * accidentally throw away the best-deliverable contact in favor of a worse one. */
export function applyGroupCap(rows: Record<string, unknown>[], cap?: GroupCapConstraint): Record<string, unknown>[] {
  if (!cap || !cap.field || !cap.max || cap.max < 1) return rows;
  const ranked = [...rows].sort((a, b) => {
    const qa = EMAIL_STATUS_QUALITY[String(a.email_status ?? "").toLowerCase().trim()] ?? -1;
    const qb = EMAIL_STATUS_QUALITY[String(b.email_status ?? "").toLowerCase().trim()] ?? -1;
    return qb - qa;
  });
  const seenCount = new Map<string, number>();
  const kept: Record<string, unknown>[] = [];
  for (const row of ranked) {
    const key = String(row[cap.field] ?? "__no_group__");
    const count = seenCount.get(key) ?? 0;
    if (count >= cap.max) continue;
    seenCount.set(key, count + 1);
    kept.push(row);
  }
  return kept;
}

/** Exact count for a filter + email-status combination (+ optional group cap) — no CSV built. */
export async function countContacts(
  filters: Record<string, unknown>,
  emailStatuses?: unknown,
  groupCap?: GroupCapConstraint,
): Promise<number> {
  const rawStatuses = normalizeEmailStatuses(emailStatuses);
  const everything = filters.includeNoEmail === true; // all email statuses, no-email rows, HubSpot-excluded rows too
  // A group cap can't be expressed as a PostgREST filter (it depends on which OTHER rows exist in
  // the result), so counting with one active means pulling real rows and capping client-side
  // instead of a cheap COUNT-only query.
  if (groupCap?.field && groupCap.max > 0) {
    const wantsUnvalidated = rawStatuses.includes("unvalidated");
    const namedStatuses = new Set(rawStatuses.filter((s) => s !== "unvalidated").map((s) => s.toLowerCase().trim()));
    const { rows: all } = await fetchContactRows(filters);
    const matched = all.filter((c) => {
      const status = String(c.email_status ?? "").toLowerCase().trim();
      const ok = status === "" ? wantsUnvalidated : namedStatuses.has(status);
      return ok && !c.hubspot_excluded;
    });
    return applyGroupCap(matched, groupCap).length;
  }
  // Every filter's value list is small enough for one query — keep the cheap COUNT-only path.
  if (contactFilterCombos(filters).length === 1) {
    const query = everything
      ? buildContactQuery(filters)
      : buildContactQuery(filters) + contactStatusFilter(rawStatuses) + "&hubspot_excluded=not.is.true";
    const { total } = await selectFrom("contacts_view", query, { from: 0, to: 0 });
    return total;
  }
  // Some filter's value list is oversized — fetch+dedupe+filter client-side instead of one giant OR/IN query.
  const wantsUnvalidated = rawStatuses.includes("unvalidated");
  const namedStatuses = new Set(rawStatuses.filter((s) => s !== "unvalidated").map((s) => s.toLowerCase().trim()));
  const { rows: all } = await fetchContactRows(filters);
  if (everything) return all.length;
  const matched = all.filter((c) => {
    const status = String(c.email_status ?? "").toLowerCase().trim();
    const ok = status === "" ? wantsUnvalidated : namedStatuses.has(status);
    return ok && !c.hubspot_excluded;
  });
  return matched.length;
}

/** Builds the actual CSV for a filter + email-status combination (+ optional group cap). */
export async function exportContactsCsv(
  filters: Record<string, unknown>,
  emailStatuses?: unknown,
  groupCap?: GroupCapConstraint,
): Promise<{ csv: string; matched: number; exported: number; truncated: boolean }> {
  const rawStatuses = normalizeEmailStatuses(emailStatuses);
  const wantsUnvalidated = rawStatuses.includes("unvalidated");
  const namedStatuses = new Set(rawStatuses.filter((s) => s !== "unvalidated").map((s) => s.toLowerCase().trim()));

  const { rows: all, truncated } = await fetchContactRows(filters);
  const everything = filters.includeNoEmail === true;

  let matched = everything ? all : all.filter((c) => {
    const status = String(c.email_status ?? "").toLowerCase().trim();
    const ok = status === "" ? wantsUnvalidated : namedStatuses.has(status);
    return ok && !c.hubspot_excluded;
  });
  matched = applyGroupCap(matched, groupCap);

  // contacts_view's own "domain" column is the contact's OWN row, which is often blank when the
  // contact only ever got a domain via its linked account — the Contacts table UI already falls
  // back to account_domain for exactly this reason (see ContactsSection's domain cell), but this
  // export was reading the raw column and shipping blanks for every such row.
  //
  // Every column contacts_view actually has (select=* already fetches them all) rather than the
  // old curated ~16-column allowlist — the union of keys across every matched row, in first-seen
  // order, since not every row necessarily has identical keys. Label is just the column name
  // Title Cased; there's no per-column display-label mapping once this is fully dynamic.
  const cols: string[] = [];
  const seen = new Set<string>();
  for (const c of matched) for (const k of Object.keys(c)) if (!seen.has(k)) { seen.add(k); cols.push(k); }
  const label = (k: string) => k.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  const csvRows = [cols.map(label).join(",")];
  for (const c of matched) {
    csvRows.push(cols.map((col) => csvCell(col === "domain" ? (c.domain || c.account_domain) : c[col])).join(","));
  }

  return { csv: csvRows.join("\n"), matched: all.length, exported: csvRows.length - 1, truncated };
}

/** Raw contact rows (not CSV) for a filter + email-status combination, capped at `limit` — used
 * by Email Sequences' "Load from Radar" source, which needs actual field values (name, company,
 * title, etc.) to build prospects from, not a CSV string. */
export async function fetchContactsForSequences(
  filters: Record<string, unknown>,
  emailStatuses: unknown,
  limit: number,
): Promise<{ rows: Record<string, unknown>[]; total: number }> {
  const rawStatuses = normalizeEmailStatuses(emailStatuses);
  const wantsUnvalidated = rawStatuses.includes("unvalidated");
  const namedStatuses = new Set(rawStatuses.filter((s) => s !== "unvalidated").map((s) => s.toLowerCase().trim()));

  const query = buildContactQuery(filters);
  // Over-fetch a bit past `limit` since some rows get filtered out client-side below (email
  // status / hubspot_excluded aren't expressible in buildContactQuery's base filter), then trim
  // to the requested batch size.
  const { rows: all } = await fetchAllPages("contacts_view", query);
  const matched: Record<string, unknown>[] = [];
  for (const c of all) {
    if (matched.length >= limit * 3) break; // sanity cap on scan depth for a huge table
    const status = String(c.email_status ?? "").toLowerCase().trim();
    const ok = status === "" ? wantsUnvalidated : namedStatuses.has(status);
    if (!ok) continue;
    if (c.hubspot_excluded) continue;
    matched.push(c);
    if (matched.length >= limit) break;
  }
  return { rows: matched, total: matched.length };
}

/** Logs a real export (never the count-only preview) to RadarExportLog. Best-effort — a logging
 * failure must never block the caller from actually getting the CSV. */
export async function logContactExport(userId: string, rowCount: number): Promise<void> {
  try {
    const { db } = await import("@/lib/db");
    await db.radarExportLog.create({ data: { userId, type: "contacts", rowCount } });
  } catch (e) {
    console.error("Radar export log error:", e);
  }
}


/** True when the filters fit one query (no oversized value lists to split) — the only case the
 * streaming exporter below handles; anything else uses the buffered exportContactsCsv. */
export function canStreamContacts(filters: Record<string, unknown>, groupCap?: GroupCapConstraint): boolean {
  return contactFilterCombos(filters).length === 1 && !(groupCap?.field && groupCap.max > 0);
}

/** Streams the contacts CSV page by page instead of building it all in memory and returning it as
 * one JSON blob. Confirmed live (2026-10-23): "Include everything" for US (49k rows x ~45 columns)
 * timed out at the route's 60s limit, and even finished it'd be far past the 4.5MB response cap — a
 * streamed body has neither problem, and the first bytes go out immediately. Keyset paging
 * (id > last) keeps every page fast (OFFSET gets slower the deeper it goes) and skips the per-page
 * COUNT. Same row rules as exportContactsCsv: status filter + HubSpot-excluded dropped unless
 * filters.includeNoEmail ("everything"); domain falls back to the linked account's. */
export function streamContactsCsv(
  filters: Record<string, unknown>,
  emailStatuses: unknown,
  onFinish: (exported: number) => Promise<void>,
): ReadableStream<Uint8Array> {
  const everything = filters.includeNoEmail === true;
  const rawStatuses = normalizeEmailStatuses(emailStatuses);
  const wantsUnvalidated = rawStatuses.includes("unvalidated");
  const namedStatuses = new Set(rawStatuses.filter((s) => s !== "unvalidated").map((s) => s.toLowerCase().trim()));
  const baseQuery = buildContactQuery(filters);
  const label = (k: string) => k.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  const enc = new TextEncoder();
  const PAGE = 1000;
  let lastId: string | null = null;
  let cols: string[] | null = null;
  let exported = 0;
  let finished = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      try {
        const q: string = `${baseQuery}&limit=${PAGE}${lastId ? `&id=gt.${lastId}` : ""}`;
        let rows: Record<string, unknown>[] | null = null;
        let lastErr: unknown;
        for (let attempt = 0; attempt < 3 && !rows; attempt++) {
          try {
            const r = await radarFetch(`contacts_view?${q}`);
            if (!r.ok) throw new Error(`Radar Supabase select failed (${r.status}) for contacts_view`);
            rows = (await r.json()) as Record<string, unknown>[];
          } catch (e) {
            lastErr = e;
            await new Promise((res) => setTimeout(res, 600 * (attempt + 1)));
          }
        }
        if (!rows) throw lastErr;
        let chunk = "";
        if (!cols && rows.length) {
          cols = Object.keys(rows[0]);
          chunk += cols.map(label).join(",") + "\n";
        }
        for (const c of rows) {
          if (!everything) {
            const status = String(c.email_status ?? "").toLowerCase().trim();
            const ok = status === "" ? wantsUnvalidated : namedStatuses.has(status);
            if (!ok || c.hubspot_excluded) continue;
          }
          chunk += cols!.map((col) => csvCell(col === "domain" ? (c.domain || c.account_domain) : c[col])).join(",") + "\n";
          exported++;
        }
        if (chunk) controller.enqueue(enc.encode(chunk));
        if (rows.length < PAGE) {
          finished = true;
          await onFinish(exported).catch(() => {});
          controller.close();
        } else {
          lastId = String(rows[rows.length - 1].id);
        }
      } catch (e) {
        finished = true;
        controller.error(e);
      }
    },
  });
}
