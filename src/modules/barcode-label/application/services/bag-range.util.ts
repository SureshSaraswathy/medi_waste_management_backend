import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';

/** Largest number of barcodes one Generate Bag run may create. */
export const MAX_BAG_RANGE = 100;
/** barcode_labels.sequence_number is a PostgreSQL integer. */
export const MAX_SEQUENCE_NUMBER = 2147483647;
/** Same width as the Generate Labels feature stores (see GenerateBarcodeLabelsUseCase.generateBarcodeValue). */
export const BARCODE_VALUE_WIDTH = 13;
/** Transaction-scoped advisory lock that serialises Generate Bag runs, so two users cannot create overlapping ranges. */
export const BAG_GENERATION_LOCK_KEY = 7203001;
/** How many duplicate rows are returned to the caller (the total count is always returned). */
export const MAX_DUPLICATES_LISTED = 100;
/** How long a generation waits for the advisory lock before it gives up with GENERATION_IN_PROGRESS. */
export const BAG_LOCK_TIMEOUT_MS = 3000;
/** Upper bound for any single statement of a generation (the duplicate scan, the insert). */
export const BAG_STATEMENT_TIMEOUT_MS = 15000;
/** Stable, machine-readable reasons returned in the `code` field of a refused request. */
export const BAG_ERROR = {
  ALREADY_EXISTS: 'BARCODE_ALREADY_EXISTS',
  IN_PROGRESS: 'GENERATION_IN_PROGRESS',
  CONFLICT: 'BARCODE_CONFLICT',
  TIMEOUT: 'GENERATION_TIMEOUT',
  RETRY: 'GENERATION_RETRY',
} as const;

export interface BagRange {
  startSequence: number;
  endSequence: number;
  count: number;
}

export type BagConflictRole = 'START' | 'END' | 'INTERMEDIATE';

export interface BagDuplicate {
  barcodeValue: string;
  sequenceNumber: number;
  /** Where in the requested range this existing barcode sits. */
  role: BagConflictRole;
  isDeleted: boolean;
  status: string;
  companyId: string;
  hcfCode: string;
}

/** Minimal shape shared by DataSource, QueryRunner and EntityManager. */
export interface SqlRunner {
  query(sql: string, params?: any[]): Promise<any>;
}

export const toBarcodeValue = (sequence: number): string => sequence.toString().padStart(BARCODE_VALUE_WIDTH, '0');

/** Parse one typed or scanned barcode. Whitespace (scanner terminators) is trimmed; the result is the sequence number. */
export function parseBarcodeInput(raw: unknown, label: string): number {
  const text = String(raw ?? '').trim();
  if (!text) {
    throw new BadRequestException(`${label} barcode is required.`);
  }
  if (!/^\d+$/.test(text)) {
    throw new BadRequestException(`${label} barcode must contain digits only.`);
  }
  if (text.length > BARCODE_VALUE_WIDTH) {
    throw new BadRequestException(`${label} barcode cannot be longer than ${BARCODE_VALUE_WIDTH} digits.`);
  }
  const value = Number(text);
  if (value < 1) {
    throw new BadRequestException(`${label} barcode must be greater than zero.`);
  }
  if (value > MAX_SEQUENCE_NUMBER) {
    throw new BadRequestException(`${label} barcode is too large (maximum ${MAX_SEQUENCE_NUMBER}).`);
  }
  return value;
}

/** Validate the pair and return the numeric range. */
export function buildBagRange(startBarcode: unknown, endBarcode: unknown): BagRange {
  const startSequence = parseBarcodeInput(startBarcode, 'Start');
  const endSequence = parseBarcodeInput(endBarcode, 'End');
  if (endSequence < startSequence) {
    throw new BadRequestException('End barcode must be greater than or equal to the start barcode.');
  }
  const count = endSequence - startSequence + 1;
  if (count > MAX_BAG_RANGE) {
    throw new BadRequestException(
      `A maximum of ${MAX_BAG_RANGE} barcodes can be generated at a time (requested ${count}).`,
    );
  }
  return { startSequence, endSequence, count };
}

/**
 * Every barcode in the range that already exists in barcode_labels: ALL companies, soft-deleted rows included.
 *
 * The comparison is on the NORMALIZED barcode_value, because barcode_value is what the database keeps unique and what
 * scans look up: a numeric value (13-digit, or stored without leading zeros) is normalized to its number and compared to
 * the requested range. Non-numeric legacy values (e.g. SET120000000001) can never equal a generated 13-digit barcode, so
 * they do not conflict. sequence_number is NOT part of the check: it is not unique and not a barcode.
 * (CASE guarantees the cast only runs on values that really are numeric.)
 * The rows listed are limited; `total` is always the full number of conflicts.
 */
export async function findRangeDuplicates(
  runner: SqlRunner,
  range: BagRange,
): Promise<{ duplicates: BagDuplicate[]; total: number }> {
  const rows: any[] = await runner.query(
    `SELECT barcode_value, sequence_number, is_deleted, status, company_id, hcf_code, normalized_value, count(*) OVER () AS total
       FROM (SELECT barcode_value, sequence_number, is_deleted, status, company_id, hcf_code,
                    CASE WHEN barcode_value ~ '^[0-9]{1,${BARCODE_VALUE_WIDTH}}$' THEN barcode_value::bigint END AS normalized_value
               FROM barcode_labels) b
      WHERE normalized_value BETWEEN $1::bigint AND $2::bigint
      ORDER BY normalized_value, barcode_value
      LIMIT ${MAX_DUPLICATES_LISTED}`,
    [range.startSequence, range.endSequence],
  );
  return {
    total: rows.length ? Number(rows[0].total) : 0,
    duplicates: rows.map((r) => ({
      barcodeValue: r.barcode_value,
      sequenceNumber: Number(r.sequence_number),
      role: conflictRole(Number(r.normalized_value), range),
      isDeleted: !!r.is_deleted,
      status: r.status,
      companyId: r.company_id,
      hcfCode: r.hcf_code,
    })),
  };
}

/** The same figure Generate Labels uses as its starting point: highest non-deleted sequence number. */
export async function getLastSequence(runner: SqlRunner): Promise<number> {
  const rows: any[] = await runner.query(
    `SELECT COALESCE(MAX(sequence_number), 0) AS last FROM barcode_labels WHERE is_deleted = false`,
  );
  return Number(rows[0]?.last ?? 0);
}

export function conflictRole(sequenceNumber: number, range: BagRange): BagConflictRole {
  if (sequenceNumber === range.startSequence) return 'START';
  if (sequenceNumber === range.endSequence) return 'END';
  return 'INTERMEDIATE';
}

const ROLE_TEXT: Record<BagConflictRole, string> = {
  START: 'the start barcode',
  END: 'the end barcode',
  INTERMEDIATE: 'inside the range',
};

export function describeDuplicates(duplicates: BagDuplicate[], total: number, createdMeanwhile = false): string {
  const first = duplicates[0];
  const shown = duplicates.slice(0, 5).map((d) => d.barcodeValue).join(', ');
  const more = total > 5 ? ` and ${total - 5} more` : '';
  const lead = first
    ? `Generation stopped: barcode ${first.barcodeValue} (${ROLE_TEXT[first.role]}) already exists`
    : 'Generation stopped: barcodes already exist';
  const meanwhile = createdMeanwhile ? ' It was created by another user a moment ago.' : '';
  return `${lead}. ${total} barcode(s) in this range already exist: ${shown}${more}.${meanwhile} Nothing was saved.`;
}

/** 409 BARCODE_ALREADY_EXISTS: the range contains existing barcodes. `afterLock` = found by the re-check inside the lock. */
export function duplicateConflict(duplicates: BagDuplicate[], total: number, afterLock = false): ConflictException {
  return new ConflictException({
    structuredError: true,
    success: false,
    code: BAG_ERROR.ALREADY_EXISTS,
    message: describeDuplicates(duplicates, total, afterLock),
    duplicateCount: total,
    firstConflict: duplicates[0] ?? null,
    duplicates,
  });
}

/** 409 GENERATION_IN_PROGRESS: another Generate Bag run holds the lock and it was not released within the lock timeout. */
export function inProgressConflict(): ConflictException {
  return new ConflictException({
    structuredError: true,
    success: false,
    code: BAG_ERROR.IN_PROGRESS,
    message: 'Another barcode generation is in progress. Nothing was saved. Please try again in a few seconds.',
    retryAfterSeconds: Math.ceil(BAG_LOCK_TIMEOUT_MS / 1000),
  });
}

/** Translate a database error raised during generation into a clear API error. Returns null when it is not one we handle. */
export function mapGenerationDbError(error: any): ConflictException | ServiceUnavailableException | null {
  switch (error?.code) {
    case '55P03': // lock_not_available: lock_timeout expired while waiting for the advisory lock
      return inProgressConflict();
    case '23505': // unique_violation: the existing uniqueness protection on barcode_value fired
      return new ConflictException({
        structuredError: true,
        success: false,
        code: BAG_ERROR.CONFLICT,
        message: 'Barcodes in this range were created by another process a moment ago. Nothing was saved. Please validate availability again.',
      });
    case '57014': // query_canceled: statement_timeout
      return new ServiceUnavailableException({
        structuredError: true,
        success: false,
        code: BAG_ERROR.TIMEOUT,
        message: 'Generation took too long and was cancelled. Nothing was saved. Please try again.',
      });
    case '40P01': // deadlock_detected
    case '40001': // serialization_failure
      return new ConflictException({
        structuredError: true,
        success: false,
        code: BAG_ERROR.RETRY,
        message: 'Generation was interrupted by another database operation. Nothing was saved. Please try again.',
      });
    default:
      return null;
  }
}
