/**
 * SQL for the Bulk Collection batch history (GET /waste-collections/bulk).
 *
 * There is no batch table: a batch is the group of waste_collections rows whose notes end with the system marker
 *   [[BULK:<uuid> TOTAL=1.00 COUNT=3]]
 * Soft-deleted rows keep their notes, so a CANCELLED batch (every record soft-deleted) is still found. The grouping, filtering,
 * counting and pagination all happen here, on grouped batches, not on individual rows.
 *
 * SAFETY: no user-supplied value is ever concatenated into the SQL text. Every filter, the search pattern and the paging values
 * are bound parameters ($1, $2 ...). The only literals in the text are fixed strings of this file.
 *
 * VALIDITY (the same rules as splitNotes in bulk-batch-marker.util.ts, so history and detail agree):
 *   - the marker is the LAST thing in the notes (regex anchored at the end);
 *   - "BULK:" occurs exactly once in the notes (a forged second mention is ignored);
 *   - COUNT is 1..40 and TOTAL (in cents) is at least COUNT cents.
 */

/** Marker pattern, passed as a parameter. Groups: 1 batch id, 2 whole KG, 3 cents, 4 original barcode count. */
export const MARKER_REGEX =
  '\\[\\[BULK:([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}) TOTAL=([0-9]{1,8})\\.([0-9]{2}) COUNT=([0-9]{1,2})\\]\\]\\s*$';

export interface BatchListFilters {
  fromDate?: string;
  toDate?: string;
  companyId?: string;
  hcfId?: string;
  status?: string;
  /** Already escaped LIKE pattern, e.g. %abc%. */
  searchPattern?: string;
  /** Company ids whose name / code matched the search (resolved in the master database). */
  searchCompanyIds?: string[];
  /** HCF ids whose name / code matched the search. */
  searchHcfIds?: string[];
  limit: number;
  offset: number;
}

export interface BuiltQuery {
  sql: string;
  params: unknown[];
}

/** Escape LIKE wildcards so a search for "50%" or "a_b" is taken literally (used with ESCAPE '\'). */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function build(filters: BatchListFilters, mode: 'page' | 'count'): BuiltQuery {
  const params: unknown[] = [MARKER_REGEX];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  // ---- rows of interest (record level): date range, company, HCF
  let inner = `t.notes LIKE '%[[BULK:%'`;
  if (filters.fromDate) inner += ` AND t.collection_date >= ${bind(filters.fromDate)}::date`;
  if (filters.toDate) inner += ` AND t.collection_date <= ${bind(filters.toDate)}::date`;
  if (filters.companyId) inner += ` AND t.company_id = ${bind(filters.companyId)}::uuid`;
  if (filters.hcfId) inner += ` AND t.hcf_id = ${bind(filters.hcfId)}::uuid`;

  // ---- batch level: status and search
  const outer: string[] = [];
  if (filters.status) outer.push(`status = ${bind(filters.status)}`);
  if (filters.searchPattern) {
    const like = bind(filters.searchPattern);
    const clauses = [`reference ILIKE ${like} ESCAPE '\\'`, `EXISTS (SELECT 1 FROM unnest(barcodes) AS b WHERE b ILIKE ${like} ESCAPE '\\')`];
    if (filters.searchCompanyIds && filters.searchCompanyIds.length) clauses.push(`company_id = ANY(${bind(filters.searchCompanyIds)}::uuid[])`);
    if (filters.searchHcfIds && filters.searchHcfIds.length) clauses.push(`hcf_id = ANY(${bind(filters.searchHcfIds)}::uuid[])`);
    outer.push(`(${clauses.join(' OR ')})`);
  }
  const where = outer.length ? `WHERE ${outer.join(' AND ')}` : '';

  const withClause = `
WITH parsed AS (
  SELECT x.waste_collection_id, x.barcode, x.collection_date, x.company_id, x.hcf_id, x.status, x.is_deleted, x.weight_kg, x.waste_color, x.created_on,
         x.m[1] AS batch_id, (x.m[2] || x.m[3])::bigint AS total_cents, x.m[4]::int AS orig_count
    FROM (SELECT t.*, regexp_match(t.notes, $1) AS m FROM waste_collections t WHERE ${inner} OFFSET 0) x -- OFFSET 0: stops PostgreSQL inlining the subquery, which would run the regex once per column reference
   WHERE x.m IS NOT NULL
     AND (length(x.notes) - length(replace(x.notes, 'BULK:', ''))) = 5
     AND x.m[4]::int BETWEEN 1 AND 40
     AND (x.m[2] || x.m[3])::bigint >= x.m[4]::int
), grouped AS (
  SELECT batch_id,
         min(collection_date) AS collection_date,
         (array_agg(company_id ORDER BY waste_collection_id))[1] AS company_id,
         (array_agg(hcf_id ORDER BY waste_collection_id))[1] AS hcf_id,
         (array_agg(waste_color ORDER BY waste_collection_id))[1] AS waste_color,
         min(total_cents) AS total_cents,
         min(orig_count) AS orig_count,
         (count(*) FILTER (WHERE NOT is_deleted))::int AS active_count,
         (count(*) FILTER (WHERE NOT is_deleted AND status = 'Pending'))::int AS pending_count,
         (count(*) FILTER (WHERE NOT is_deleted AND status <> 'Pending'))::int AS collected_count,
         (count(*) FILTER (WHERE is_deleted))::int AS deleted_count,
         coalesce(sum(weight_kg) FILTER (WHERE NOT is_deleted), 0)::numeric(12,2) AS current_total,
         min(created_on) AS created_on${filters.searchPattern ? ',\n         array_agg(barcode) AS barcodes' : ''}
    FROM parsed
   GROUP BY batch_id
), shaped AS (
  SELECT g.*,
         'BWC-' || to_char(g.collection_date, 'YYYYMMDD') || '-' || upper(substr(g.batch_id, 1, 6)) AS reference,
         CASE WHEN g.active_count = 0 THEN 'Cancelled'
              WHEN g.pending_count = g.active_count THEN 'Pending'
              WHEN g.pending_count = 0 THEN 'Collected'
              ELSE 'Partly Collected' END AS status
    FROM grouped g
)`;

  if (mode === 'count') {
    return { sql: `${withClause}\nSELECT count(*)::int AS n FROM shaped ${where}`, params };
  }
  const limit = bind(filters.limit);
  const offset = bind(filters.offset);
  return {
    sql: `${withClause}
SELECT batch_id, reference, to_char(collection_date, 'YYYY-MM-DD') AS collection_date, company_id, hcf_id, waste_color,
       total_cents::text AS total_cents, orig_count, active_count, pending_count, collected_count, deleted_count,
       current_total::text AS current_total, created_on, status, (count(*) OVER ())::int AS total_rows
  FROM shaped ${where}
 ORDER BY collection_date DESC, reference ASC
 LIMIT ${limit} OFFSET ${offset}`,
    params,
  };
}

/** One page of grouped batches (with the total number of matching batches in every row). */
export const buildBatchPageQuery = (filters: BatchListFilters): BuiltQuery => build(filters, 'page');
/** Only the number of matching batches (used when a requested page is past the end). */
export const buildBatchCountQuery = (filters: BatchListFilters): BuiltQuery => build(filters, 'count');
