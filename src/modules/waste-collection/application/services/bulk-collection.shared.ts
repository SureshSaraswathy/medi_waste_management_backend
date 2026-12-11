import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { isValidBatchId, splitNotes } from './bulk-batch-marker.util';
import { centsToKg, MAX_BULK_BARCODES } from './bulk-weight.util';

/** Everything the four Bulk Waste Collection use cases share (pure helpers + the SQL they run). */

export const BULK_ERROR = {
  TENANT: 'TENANT_MISMATCH',
  INVALID_BATCH_ID: 'INVALID_BATCH_ID',
  BATCH_NOT_FOUND: 'BATCH_NOT_FOUND',
  INVALID_DATE: 'INVALID_COLLECTION_DATE',
  INVALID_BARCODES: 'INVALID_BARCODE_LIST',
  DUPLICATE_BARCODE: 'DUPLICATE_BARCODE_IN_BATCH',
  NOT_CANCELLABLE: 'BATCH_NOT_CANCELLABLE',
  ALREADY_CANCELLED: 'BATCH_ALREADY_CANCELLED',
  SAVE_INCOMPLETE: 'BATCH_SAVE_INCOMPLETE',
} as const;

const bad = (code: string, message: string, extra: Record<string, unknown> = {}) =>
  new BadRequestException({ structuredError: true, success: false, code, message, ...extra });

/**
 * The company a caller may act for. `scopeCompanyId` comes from EntitlementService.customerScope(user): the verified
 * token's company, or undefined for the platform administrator. Enforced here in code, independent of the rollout mode of
 * the entitlement interceptor, and without ever naming another customer.
 */
export function assertTenantScope(scopeCompanyId: string | undefined, companyId: string): void {
  if (scopeCompanyId && scopeCompanyId !== companyId) {
    throw new ForbiddenException({ structuredError: true, success: false, code: BULK_ERROR.TENANT, message: 'You can only collect waste for your own organisation.' });
  }
}

/** A record from another customer looks exactly like a record that does not exist. */
export function batchNotFound(): NotFoundException {
  return new NotFoundException({ structuredError: true, success: false, code: BULK_ERROR.BATCH_NOT_FOUND, message: 'Batch not found.' });
}

export function assertBatchId(batchId: unknown): string {
  if (!isValidBatchId(batchId)) {
    throw bad(BULK_ERROR.INVALID_BATCH_ID, 'Batch id is not valid.');
  }
  return batchId;
}

/** Trim scanner whitespace; the list itself must be an array of strings. */
export function normalizeBarcodes(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some((b) => typeof b !== 'string')) {
    throw bad(BULK_ERROR.INVALID_BARCODES, 'Barcodes must be a list of text values.');
  }
  return (raw as string[]).map((b) => b.trim());
}

/** Reject the same barcode twice in one batch before any transaction is opened. */
export function assertNoDuplicateBarcodes(barcodes: string[]): void {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const b of barcodes) (seen.has(b) ? duplicates : seen).add(b);
  if (duplicates.size) {
    throw new BadRequestException({
      structuredError: true,
      success: false,
      code: BULK_ERROR.DUPLICATE_BARCODE,
      message: `Already scanned in this batch: ${[...duplicates].slice(0, 5).join(', ')}. Nothing was saved.`,
      duplicates: [...duplicates],
    });
  }
}

export function assertBarcodeCount(barcodes: string[]): void {
  if (barcodes.length === 0) throw bad(BULK_ERROR.INVALID_BARCODES, 'At least one barcode is required.');
  if (barcodes.length > MAX_BULK_BARCODES) {
    throw bad(BULK_ERROR.INVALID_BARCODES, `A batch can contain at most ${MAX_BULK_BARCODES} barcodes (received ${barcodes.length}).`);
  }
}

/** YYYY-MM-DD only, and a real calendar date. The Date is built from LOCAL parts so the stored date can never shift with the server time zone. */
export function parseCollectionDate(input: unknown): { text: string; date: Date } {
  const text = typeof input === 'string' ? input.trim() : '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const date = new Date(y, mo - 1, d);
    if (date.getFullYear() === y && date.getMonth() === mo - 1 && date.getDate() === d) {
      return { text, date };
    }
  }
  throw bad(BULK_ERROR.INVALID_DATE, 'Collection date must be a valid date in the form YYYY-MM-DD.');
}

/** Readable reference derived from the batch id and its collection date, e.g. BWC-20261209-3F2B8C. Not stored anywhere. */
export function batchReference(batchId: string, collectionDate: string): string {
  return `BWC-${collectionDate.replace(/-/g, '')}-${batchId.slice(0, 6).toUpperCase()}`;
}

/** LIKE pattern that finds the marker of one batch (uuids contain no LIKE wildcards). The result is re-checked in code. */
export const batchLikePattern = (batchId: string) => `%[[BULK:${batchId} %`;

const COLUMNS = `waste_collection_id, barcode, to_char(collection_date, 'YYYY-MM-DD') AS collection_date, company_id, hcf_id, waste_color,
       weight_kg::text AS weight_kg, status, notes, is_deleted`;
/** Plain read of a batch (including soft-deleted records, for audit). */
export const BATCH_RECORDS_SQL = `SELECT ${COLUMNS} FROM waste_collections WHERE notes LIKE $1 ORDER BY barcode`;
/** Same rows, locked for the cancel transaction (fixed order, so two cancels cannot deadlock). */
export const BATCH_RECORDS_LOCK_SQL = `SELECT ${COLUMNS} FROM waste_collections WHERE notes LIKE $1 ORDER BY waste_collection_id FOR UPDATE`;
export const CANCEL_BATCH_SQL = `UPDATE waste_collections SET is_deleted = true, modified_by = $2, modified_on = now() WHERE waste_collection_id = ANY($1::uuid[]) AND is_deleted = false`;

export interface BatchRecord {
  id: string;
  barcode: string;
  weightKg: string | null;
  status: string;
  isDeleted: boolean;
  notes: string | null;
}

export interface BatchSummary {
  batchId: string;
  batchReference: string;
  companyId: string;
  hcfId: string;
  wasteColor: string;
  collectionDate: string;
  /** From the marker: what was entered when the batch was created. It does not change when weights are edited later. */
  originalTotalKg: string;
  originalBarcodeCount: number;
  /** Sum of the records that are not deleted, right now. */
  currentTotalKg: string;
  activeCount: number;
  deletedCount: number;
  cancelled: boolean;
  canCancel: boolean;
  records: BatchRecord[];
}

const toCents = (kg: string | null) => (kg === null || kg === undefined ? 0 : Math.round(Number(kg) * 100));

/** Rows whose notes really carry THIS batch's marker (the LIKE is only a pre-filter). */
export function rowsOfBatch(rows: any[], batchId: string): any[] {
  return rows.filter((r) => {
    const s = splitNotes(r.notes);
    return !s.malformed && s.marker !== null && s.marker.batchId === batchId;
  });
}

/** Build the batch view. All rows must belong to one company, HCF, colour and date (they were saved together). */
export function summarizeBatch(batchId: string, rows: any[]): BatchSummary | null {
  const own = rowsOfBatch(rows, batchId);
  if (!own.length) return null;
  const first = own[0];
  const marker = splitNotes(first.notes).marker!;
  const active = own.filter((r) => !r.is_deleted);
  return {
    batchId,
    batchReference: batchReference(batchId, first.collection_date),
    companyId: first.company_id,
    hcfId: first.hcf_id,
    wasteColor: first.waste_color,
    collectionDate: first.collection_date,
    originalTotalKg: marker.totalKg,
    originalBarcodeCount: marker.count,
    currentTotalKg: centsToKg(active.reduce((sum, r) => sum + toCents(r.weight_kg), 0)),
    activeCount: active.length,
    deletedCount: own.length - active.length,
    cancelled: active.length === 0,
    canCancel: active.length > 0 && active.every((r) => r.status === 'Pending'),
    records: own.map((r) => ({
      id: r.waste_collection_id,
      barcode: r.barcode,
      weightKg: r.weight_kg,
      status: r.status,
      isDeleted: !!r.is_deleted,
      notes: splitNotes(r.notes).userNotes,
    })),
  };
}
