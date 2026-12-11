import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BulkBatchStatus, ListBulkBatchesQueryDto } from '../dto/bulk-batch-list.dto';
import { buildBatchCountQuery, buildBatchPageQuery, escapeLike } from '../services/bulk-batch-list.query';
import { centsToKg } from '../services/bulk-weight.util';
import { assertTenantScope, BULK_ERROR, parseCollectionDate } from '../services/bulk-collection.shared';

export const DEFAULT_BATCH_PAGE_SIZE = 25;
export const MAX_BATCH_PAGE_SIZE = 100;
export const MAX_SEARCH_LENGTH = 100;
/** When a request names no date at all, the history covers the latest 7 calendar days (today and the 6 days before). */
export const DEFAULT_HISTORY_DAYS = 7;
/** The widest date range one history request may cover, counting both end dates (92 inclusive calendar days). */
export const MAX_HISTORY_DAYS = 92;

const pad = (n: number) => String(n).padStart(2, '0');
const dateText = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * The default window: the server's own calendar day (the same local-day rule the Bulk Collection page uses) and the 6 days before
 * it, as YYYY-MM-DD. Built from local date parts, so it never shifts by a day because of UTC conversion.
 */
/** Adds whole calendar days to a YYYY-MM-DD text (negative subtracts). Calendar arithmetic on date parts, never milliseconds, so DST, month ends, year ends and leap days are exact. */
export function addCalendarDays(text: string, days: number): string {
  const [y, m, d] = text.split('-').map(Number);
  return dateText(new Date(y, m - 1, d + days));
}

/** Number of calendar days from `from` to `to`, both included (same day = 1). Uses UTC date parts only to count days, so a DST change cannot add or remove one. */
export function inclusiveDays(from: string, to: string): number {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000) + 1;
}

export function defaultHistoryRange(now: Date = new Date()): { fromDate: string; toDate: string } {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const from = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (DEFAULT_HISTORY_DAYS - 1));
  return { fromDate: dateText(from), toDate: dateText(today) };
}
/** Upper bound on the company / HCF ids a name search may resolve to (the search is meant to be specific). */
const MAX_SEARCH_IDS = 500;

export interface BulkBatchListItem {
  batchId: string;
  batchReference: string;
  companyId: string;
  companyCode: string | null;
  companyName: string | null;
  hcfId: string;
  hcfCode: string | null;
  hcfName: string | null;
  wasteColor: string;
  /** YYYY-MM-DD */
  collectionDate: string;
  /** What was entered when the batch was created (from the stored marker; never changes). */
  originalTotalKg: string;
  originalBarcodeCount: number;
  /** Sum of the records that are not deleted. */
  currentTotalKg: string;
  activeCount: number;
  pendingCount: number;
  collectedCount: number;
  /** Records that were deleted or cancelled. */
  deletedCount: number;
  status: BulkBatchStatus;
  /** When the batch's records were created. */
  createdOn: string | null;
}

export interface BulkBatchListResult {
  items: BulkBatchListItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  /** The date range that was actually applied; these are always the exact dates used by the query; `defaultApplied` is true only when the request named no date. */
  appliedRange: { fromDate: string; toDate: string; defaultApplied: boolean };
}

const bad = (message: string) => new BadRequestException({ structuredError: true, success: false, code: BULK_ERROR.INVALID_BARCODES, message });

/**
 * GET /waste-collections/bulk - the batch history, INCLUDING cancelled batches.
 * Grouping, filters, counts and pagination run in PostgreSQL (see bulk-batch-list.query.ts). Company and HCF names live in the
 * master database, so a name search first resolves matching ids there, and the names of the batches on the returned page are
 * read with two queries (one for companies, one for HCFs), never one per batch.
 * Tenant: a customer is always limited to its own company (customerScope); a company id in the query can only restate it.
 */
@Injectable()
export class ListBulkBatchesUseCase {
  constructor(
    @InjectDataSource('transaction')
    private readonly transaction: DataSource,
    @InjectDataSource('master')
    private readonly master: DataSource,
  ) {}

  async execute(query: ListBulkBatchesQueryDto, scopeCompanyId: string | undefined): Promise<BulkBatchListResult> {
    // ---- validate and normalise
    if (query.companyId) assertTenantScope(scopeCompanyId, query.companyId); // a client company id never replaces the token's company
    const companyId = scopeCompanyId ?? query.companyId;
    let fromDate = query.fromDate ? parseCollectionDate(query.fromDate).text : undefined;
    let toDate = query.toDate ? parseCollectionDate(query.toDate).text : undefined;
    if (fromDate && toDate && fromDate > toDate) throw bad('fromDate must not be after toDate.');
    // Every request is bounded to at most MAX_HISTORY_DAYS inclusive days:
    //  - no date: the latest 7 days (defaultApplied);  - both dates: used exactly as sent, rejected (never clamped) when wider than the maximum;
    //  - only fromDate: toDate = fromDate + 91 days;     - only toDate: fromDate = toDate - 91 days.
    const defaultApplied = !fromDate && !toDate;
    if (defaultApplied) ({ fromDate, toDate } = defaultHistoryRange());
    else if (fromDate && !toDate) toDate = addCalendarDays(fromDate, MAX_HISTORY_DAYS - 1);
    else if (toDate && !fromDate) fromDate = addCalendarDays(toDate, -(MAX_HISTORY_DAYS - 1));
    else if (inclusiveDays(fromDate!, toDate!) > MAX_HISTORY_DAYS) throw bad(`The date range can be at most ${MAX_HISTORY_DAYS} days (from and to dates included).`);
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? DEFAULT_BATCH_PAGE_SIZE, MAX_BATCH_PAGE_SIZE);
    if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1) throw bad('page and limit must be positive whole numbers.');
    const search = (query.search ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (search.length > MAX_SEARCH_LENGTH) throw bad(`search can be at most ${MAX_SEARCH_LENGTH} characters.`);

    // ---- name search: resolve matching companies / HCFs in the master database (ids only, scoped to the tenant)
    let searchCompanyIds: string[] = [];
    let searchHcfIds: string[] = [];
    const searchPattern = search ? `%${escapeLike(search)}%` : undefined;
    if (searchPattern) {
      const companies: any[] = await this.master.query(
        `SELECT company_id FROM companies WHERE (company_name ILIKE $1 ESCAPE '\\' OR company_code ILIKE $1 ESCAPE '\\')${companyId ? ' AND company_id = $2::uuid' : ''} LIMIT ${MAX_SEARCH_IDS}`,
        companyId ? [searchPattern, companyId] : [searchPattern],
      );
      const hcfs: any[] = await this.master.query(
        `SELECT hcf_id FROM hcfs WHERE (hcf_name ILIKE $1 ESCAPE '\\' OR hcf_code ILIKE $1 ESCAPE '\\')${companyId ? ' AND company_id = $2::uuid' : ''} LIMIT ${MAX_SEARCH_IDS}`,
        companyId ? [searchPattern, companyId] : [searchPattern],
      );
      searchCompanyIds = companies.map((r) => r.company_id);
      searchHcfIds = hcfs.map((r) => r.hcf_id);
    }

    // ---- one page of grouped batches
    const filters = {
      fromDate,
      toDate,
      companyId,
      hcfId: query.hcfId,
      status: query.status,
      searchPattern,
      searchCompanyIds,
      searchHcfIds,
      limit,
      offset: (page - 1) * limit,
    };
    const built = buildBatchPageQuery(filters);
    const rows: any[] = await this.transaction.query(built.sql, built.params);
    let total = rows.length ? Number(rows[0].total_rows) : 0;
    if (!rows.length && page > 1) {
      // a page past the end has no rows to carry the total: count separately so the client can correct itself
      const counted = buildBatchCountQuery(filters);
      const result: any[] = await this.transaction.query(counted.sql, counted.params);
      total = Number(result[0]?.n ?? 0);
    }

    // ---- names for the batches on this page (two queries in total)
    const companyIds = [...new Set(rows.map((r) => r.company_id))];
    const hcfIds = [...new Set(rows.map((r) => r.hcf_id))];
    const [companyRows, hcfRows]: [any[], any[]] = await Promise.all([
      companyIds.length ? this.master.query(`SELECT company_id, company_code, company_name FROM companies WHERE company_id = ANY($1::uuid[])`, [companyIds]) : Promise.resolve([]),
      hcfIds.length ? this.master.query(`SELECT hcf_id, hcf_code, hcf_name FROM hcfs WHERE hcf_id = ANY($1::uuid[])`, [hcfIds]) : Promise.resolve([]),
    ]);
    const companyById = new Map(companyRows.map((c) => [c.company_id, c] as const));
    const hcfById = new Map(hcfRows.map((h) => [h.hcf_id, h] as const));

    const items: BulkBatchListItem[] = rows.map((r) => {
      const company = companyById.get(r.company_id);
      const hcf = hcfById.get(r.hcf_id);
      return {
        batchId: r.batch_id,
        batchReference: r.reference,
        companyId: r.company_id,
        companyCode: company ? company.company_code : null,
        companyName: company ? company.company_name : null,
        hcfId: r.hcf_id,
        hcfCode: hcf ? hcf.hcf_code : null,
        hcfName: hcf ? hcf.hcf_name : null,
        wasteColor: r.waste_color,
        collectionDate: r.collection_date,
        originalTotalKg: centsToKg(Number(r.total_cents)),
        originalBarcodeCount: Number(r.orig_count),
        currentTotalKg: r.current_total,
        activeCount: Number(r.active_count),
        pendingCount: Number(r.pending_count),
        collectedCount: Number(r.collected_count),
        deletedCount: Number(r.deleted_count),
        status: r.status,
        createdOn: r.created_on ? new Date(r.created_on).toISOString() : null,
      };
    });

    return { items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)), appliedRange: { fromDate: fromDate!, toDate: toDate!, defaultApplied } };
  }
}
