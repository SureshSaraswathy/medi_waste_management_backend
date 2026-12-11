import { BadRequestException, ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { MAX_BULK_BARCODES } from './bulk-weight.util';

/**
 * Bulk Waste Collection - the ONE place that decides whether barcodes may be collected (permanent no-reuse rule).
 * Phase 1: design + implementation + unit tests only. It is intentionally NOT registered in any module and NOT called by the
 * existing single-scan or any bulk endpoint yet.
 *
 * Inside ONE transaction it:
 *   1. bounds every wait: SET LOCAL lock_timeout 3 s, statement_timeout 15 s (transaction scoped, nothing leaks into the pool);
 *   2. locks the matching barcode_labels rows with FOR UPDATE, in ONE fixed order (barcode_value, byte order), so any two
 *      transactions that share barcodes (bulk or single) lock them in the same order and cannot deadlock;
 *   3. validates, inside the lock: label exists and is not deleted, is Active, belongs to the requested company and HCF, and
 *      has one waste colour for the whole request;
 *   4. checks waste_collections for ANY earlier record of the barcode - any date, soft-deleted rows INCLUDED
 *      (a collected barcode is never available again).
 * Only a transaction that took the label locks reaches step 4, so two operators racing for one barcode are serialised: the
 * second sees the first one's committed collection and is refused. There is no database unique constraint behind this rule
 * (no schema changes are allowed), so a code path that does not use this guard can still create a duplicate.
 *
 * LEGACY barcodes (single-scan only, opt-in with `allowLegacyWithoutLabel`): a barcode that has no barcode_labels row at all has
 * nothing to lock with FOR UPDATE, so it is serialised with a transaction-level advisory lock keyed on the barcode value
 * (taken in sorted order, after the label locks, held until commit / rollback). The history check then runs while that lock
 * is held and is the SAME query used for label-backed barcodes. The legacy HCF-code-prefix rule itself belongs to the existing
 * barcode lookup and is deliberately not re-implemented here.
 */

export const BARCODE_LOCK_TIMEOUT_MS = 3000;
export const BARCODE_STATEMENT_TIMEOUT_MS = 15000;

export const REUSE_ERROR = {
  NOT_ELIGIBLE: 'BARCODE_NOT_ELIGIBLE',
  ALREADY_COLLECTED: 'BARCODE_ALREADY_COLLECTED',
  INVALID: 'BARCODE_INVALID',
  BAD_REQUEST: 'BARCODE_LIST_INVALID',
  LOCK_TIMEOUT: 'BARCODE_IN_USE',
  TIMEOUT: 'BARCODE_CHECK_TIMEOUT',
  RETRY: 'BARCODE_RETRY',
  CONFLICT: 'BARCODE_CONFLICT',
} as const;

export type ReuseViolationCode =
  | 'INVALID_FORMAT'
  | 'DUPLICATE_IN_REQUEST'
  | 'NOT_FOUND'
  | 'NOT_ACTIVE'
  | 'WRONG_COMPANY'
  | 'WRONG_HCF'
  | 'UNSUPPORTED_COLOUR'
  | 'WRONG_COLOUR'
  | 'ALREADY_COLLECTED';

export interface ReuseViolation {
  barcode: string;
  code: ReuseViolationCode;
  /** Safe to show an operator: never names another tenant. */
  message: string;
}

/** Namespace of the per-barcode advisory locks for legacy (label-less) barcodes: pg_advisory_xact_lock(namespace, hashtext(barcode)). */
export const LEGACY_BARCODE_LOCK_NAMESPACE = 7203002;

export interface ReuseCheckRequest {
  /** Scan order is preserved in the result. */
  barcodes: string[];
  companyId: string;
  hcfId: string;
  /** When omitted, the first valid barcode (scan order) fixes the colour for the whole request. */
  wasteColor?: string | null;
  /** Defaults to the bulk limit (40); a single-scan caller passes 1. */
  maxBarcodes?: number;
  /**
   * Single-scan only. A barcode with no label row at all is accepted as a legacy barcode (company, HCF and colour are then the
   * caller's values) instead of being reported NOT_FOUND. Bulk collection leaves this off: label-less barcodes are refused.
   */
  allowLegacyWithoutLabel?: boolean;
  /** Validate only: read the labels WITHOUT locking them (used inside a READ ONLY transaction by `validateReadOnly`). */
  readOnly?: boolean;
}

export interface LockedLabel {
  /** null for a legacy barcode that has no label row. */
  barcodeLabelId: string | null;
  /** True when the barcode has no label row at all (legacy single-scan fallback). */
  legacy: boolean;
  barcodeValue: string;
  companyId: string;
  hcfId: string;
  hcfCode: string;
  wasteColor: string;
  status: string;
}

export interface ReuseCheckResult {
  ok: boolean;
  /** Labels that passed every check, in scan order (empty when not ok for all of them). */
  labels: LockedLabel[];
  wasteColor: string | null;
  violations: ReuseViolation[];
}

/** Anything with query(): an open QueryRunner or EntityManager. The caller owns the transaction. */
export interface SqlRunner {
  query(sql: string, params?: any[]): Promise<any>;
}

/** What `runGuarded` needs from a QueryRunner (kept minimal so it can be unit tested without a database). */
export interface GuardQueryRunner extends SqlRunner {
  connect(): Promise<unknown>;
  startTransaction(isolationLevel?: any): Promise<void>;
  commitTransaction(): Promise<void>;
  rollbackTransaction(): Promise<void>;
  release(): Promise<void>;
  isTransactionActive: boolean;
  manager?: unknown;
}

export interface GuardDataSource {
  createQueryRunner(): GuardQueryRunner;
}

export interface GuardedWorkContext {
  runner: GuardQueryRunner;
  /** The EntityManager bound to the open transaction (same as runner.manager). */
  manager: any;
  labels: LockedLabel[];
  wasteColor: string | null;
}

const SUPPORTED_COLOURS = ['Yellow', 'Red', 'White', 'Blue'];
const BARCODE_FORMAT = /^[A-Za-z0-9]{5,}$/;

/** Same statements are exported so tests (and reviewers) can see exactly what runs. */
export const LOCK_LABELS_SQL = `SELECT barcode_label_id, barcode_value, company_id, hcf_id, hcf_code, color_block, status, is_deleted
       FROM barcode_labels
      WHERE barcode_value = ANY($1::text[])
      ORDER BY barcode_value COLLATE "C" ASC
        FOR UPDATE`;
/** No is_deleted filter on purpose: a deleted collection never frees its barcode. */
/** Same read as LOCK_LABELS_SQL but without FOR UPDATE: used by the read-only validation that never blocks or is blocked. */
export const READ_LABELS_SQL = LOCK_LABELS_SQL.replace(/\s+FOR UPDATE\s*$/, '');

/** Statement for the legacy per-barcode lock. hashtext() gives an int4, so a collision only serialises two barcodes needlessly. */
export const LEGACY_BARCODE_LOCK_SQL = `SELECT pg_advisory_xact_lock($1::int, hashtext($2))`;
export const COLLECTION_HISTORY_SQL = `SELECT barcode, count(*)::int AS records, bool_and(is_deleted) AS only_deleted
       FROM waste_collections
      WHERE barcode = ANY($1::text[])
      GROUP BY barcode`;

@Injectable()
export class BarcodeReuseGuard {
  /** SET LOCAL cannot take bind parameters; the values are numeric constants. */
  async applyTimeouts(runner: SqlRunner): Promise<void> {
    await runner.query(`SET LOCAL lock_timeout = ${Math.trunc(BARCODE_LOCK_TIMEOUT_MS)}`);
    await runner.query(`SET LOCAL statement_timeout = ${Math.trunc(BARCODE_STATEMENT_TIMEOUT_MS)}`);
  }

  /**
   * Lock and validate. MUST be called inside an open transaction (the locks live until the caller commits or rolls back).
   * Never throws for business violations: they are returned so a caller can show every offending barcode at once.
   */
  async lockAndValidate(runner: SqlRunner, request: ReuseCheckRequest): Promise<ReuseCheckResult> {
    const maxBarcodes = request.maxBarcodes ?? MAX_BULK_BARCODES;
    const scanned = (request.barcodes ?? []).map((b) => String(b ?? '').trim());
    if (scanned.length === 0) {
      throw new BadRequestException({ structuredError: true, success: false, code: REUSE_ERROR.BAD_REQUEST, message: 'At least one barcode is required.' });
    }
    if (scanned.length > maxBarcodes) {
      throw new BadRequestException({
        structuredError: true,
        success: false,
        code: REUSE_ERROR.BAD_REQUEST,
        message: `At most ${maxBarcodes} barcode(s) can be collected at a time (received ${scanned.length}).`,
      });
    }

    const violations: ReuseViolation[] = [];
    const flagged = new Set<string>(); // barcodes that already have their (first) violation
    const flag = (barcode: string, code: ReuseViolationCode, message: string) => {
      violations.push({ barcode, code, message });
      flagged.add(barcode);
    };

    // 1. format and duplicates inside the request (cheap, no database)
    const seen = new Set<string>();
    const candidates: string[] = [];
    for (const barcode of scanned) {
      if (!BARCODE_FORMAT.test(barcode)) {
        flag(barcode, 'INVALID_FORMAT', 'Invalid barcode format.');
      } else if (seen.has(barcode)) {
        flag(barcode, 'DUPLICATE_IN_REQUEST', 'Already scanned in this batch.');
      } else {
        seen.add(barcode);
        candidates.push(barcode);
      }
    }

    // 2. lock the label rows (sorted, one statement) and read them
    const rows: any[] = candidates.length ? await runner.query(request.readOnly ? READ_LABELS_SQL : LOCK_LABELS_SQL, [candidates]) : [];
    // a soft-deleted label can share its value with a live one: the live row wins
    const byBarcode = new Map<string, any>();
    for (const r of rows) {
      const current = byBarcode.get(r.barcode_value);
      if (!current || (current.is_deleted && !r.is_deleted)) byBarcode.set(r.barcode_value, r);
    }

    // legacy fallback (single-scan only): NO label row at all (a soft-deleted label is not legacy: it is refused below)
    // -> advisory lock per barcode, sorted, after the label locks
    const legacy = new Set<string>();
    if (request.allowLegacyWithoutLabel) {
      for (const barcode of candidates.filter((b) => !byBarcode.has(b)).sort()) {
        await runner.query(LEGACY_BARCODE_LOCK_SQL, [LEGACY_BARCODE_LOCK_NAMESPACE, barcode]);
        legacy.add(barcode);
      }
    }

    // 3. validate each label inside the lock, in scan order
    let batchColour: string | null = request.wasteColor ?? null;
    const eligible: LockedLabel[] = [];
    for (const barcode of candidates) {
      if (legacy.has(barcode)) {
        // no label to compare: the caller's company / HCF / colour are used, as the existing single-scan flow does
        eligible.push({ barcodeLabelId: null, legacy: true, barcodeValue: barcode, companyId: request.companyId, hcfId: request.hcfId, hcfCode: '', wasteColor: request.wasteColor ?? '', status: 'Legacy' });
        continue;
      }
      const row = byBarcode.get(barcode);
      if (!row || row.is_deleted) {
        flag(barcode, 'NOT_FOUND', 'Barcode not found or not available.');
        continue;
      }
      if (row.status === 'Collected') {
        // a collected barcode is permanently used: say so plainly (it is not "unavailable for some unknown reason")
        flag(barcode, 'ALREADY_COLLECTED', 'This barcode has already been collected and cannot be collected again.');
        continue;
      }
      if (row.status !== 'Active') {
        flag(barcode, 'NOT_ACTIVE', 'Barcode not found or not available.');
        continue;
      }
      if (row.company_id !== request.companyId) {
        flag(barcode, 'WRONG_COMPANY', 'Barcode belongs to a different HCF or company.');
        continue;
      }
      if (row.hcf_id !== request.hcfId) {
        flag(barcode, 'WRONG_HCF', 'Barcode belongs to a different HCF or company.');
        continue;
      }
      if (!SUPPORTED_COLOURS.includes(row.color_block)) {
        flag(barcode, 'UNSUPPORTED_COLOUR', 'Barcode has an unsupported waste colour.');
        continue;
      }
      if (batchColour === null) {
        batchColour = row.color_block;
      } else if (row.color_block !== batchColour) {
        flag(barcode, 'WRONG_COLOUR', `Batch is ${batchColour}; this barcode is ${row.color_block}.`);
        continue;
      }
      eligible.push({
        barcodeLabelId: row.barcode_label_id,
        legacy: false,
        barcodeValue: row.barcode_value,
        companyId: row.company_id,
        hcfId: row.hcf_id,
        hcfCode: row.hcf_code,
        wasteColor: row.color_block,
        status: row.status,
      });
    }

    // 4. permanent no-reuse: ANY collection record ever, deleted ones included. Runs only after the locks are held.
    if (eligible.length) {
      const history: any[] = await runner.query(COLLECTION_HISTORY_SQL, [eligible.map((l) => l.barcodeValue)]);
      const collected = new Set<string>(history.map((h) => h.barcode));
      for (const label of eligible) {
        if (collected.has(label.barcodeValue)) {
          flag(label.barcodeValue, 'ALREADY_COLLECTED', 'This barcode has already been collected and cannot be collected again.');
        }
      }
    }

    const ok = violations.length === 0;
    // keep the labels in scan order and only return them when the whole request is acceptable
    const labels = ok ? scanned.map((b) => eligible.find((l) => l.barcodeValue === b)!) : [];
    return { ok, labels, wasteColor: ok ? batchColour : null, violations };
  }

  /** 409 with every offending barcode (400 when the only problem is the barcode format). */
  static toException(result: ReuseCheckResult): BadRequestException | ConflictException {
    const { violations } = result;
    const onlyFormat = violations.every((v) => v.code === 'INVALID_FORMAT');
    const onlyCollected = violations.every((v) => v.code === 'ALREADY_COLLECTED');
    const code = onlyFormat ? REUSE_ERROR.INVALID : onlyCollected ? REUSE_ERROR.ALREADY_COLLECTED : REUSE_ERROR.NOT_ELIGIBLE;
    const first = violations[0];
    const body = {
      structuredError: true,
      success: false,
      code,
      message: `${first.barcode}: ${first.message}${violations.length > 1 ? ` (${violations.length} barcodes need attention)` : ''} Nothing was saved.`,
      violationCount: violations.length,
      violations,
    };
    return onlyFormat ? new BadRequestException(body) : new ConflictException(body);
  }

  /** Translate lock / timeout / constraint errors raised while guarding. Returns null when the error is not ours to map. */
  static mapDbError(error: any): ConflictException | ServiceUnavailableException | null {
    switch (error?.code) {
      case '55P03': // lock_timeout: another transaction holds one of these barcodes
        return new ConflictException({
          structuredError: true,
          success: false,
          code: REUSE_ERROR.LOCK_TIMEOUT,
          message: 'Another collection is using one of these barcodes. Nothing was saved. Please try again in a few seconds.',
          retryAfterSeconds: Math.ceil(BARCODE_LOCK_TIMEOUT_MS / 1000),
        });
      case '40P01': // deadlock_detected
      case '40001': // serialization_failure
        return new ConflictException({
          structuredError: true,
          success: false,
          code: REUSE_ERROR.RETRY,
          message: 'The collection conflicted with another one in progress. Nothing was saved. Please try again.',
        });
      case '23505': // unique_violation: the existing (barcode, collection_date) index fired
        return new ConflictException({
          structuredError: true,
          success: false,
          code: REUSE_ERROR.CONFLICT,
          message: 'One of these barcodes was collected by another process a moment ago. Nothing was saved. Please validate again.',
        });
      case '57014': // statement_timeout
        return new ServiceUnavailableException({
          structuredError: true,
          success: false,
          code: REUSE_ERROR.TIMEOUT,
          message: 'The barcode check took too long and was cancelled. Nothing was saved. Please try again.',
        });
      default:
        return null;
    }
  }

  /**
   * Validation without locks or writes (the "validate" API): a READ ONLY transaction that is always rolled back, with the same
   * bounded waits. Returns the violations instead of throwing, so every offending barcode can be shown at once.
   */
  async validateReadOnly(dataSource: GuardDataSource, request: ReuseCheckRequest): Promise<ReuseCheckResult> {
    const runner = dataSource.createQueryRunner();
    await runner.connect();
    try {
      await runner.startTransaction('READ COMMITTED');
      await runner.query('SET TRANSACTION READ ONLY');
      await this.applyTimeouts(runner);
      return await this.lockAndValidate(runner, { ...request, readOnly: true, allowLegacyWithoutLabel: false });
    } catch (error) {
      throw BarcodeReuseGuard.mapDbError(error) ?? error;
    } finally {
      if (runner.isTransactionActive) {
        try {
          await runner.rollbackTransaction();
        } catch {
          // nothing was written
        }
      }
      await runner.release();
    }
  }

  /**
   * Whole guarded transaction: begin (READ COMMITTED) -> timeouts -> lock + validate -> `work` -> commit.
   * Any error, including a validation failure, rolls back everything and releases the connection.
   * `work` runs while the locks are held, so it is where the collection rows are inserted (a later phase).
   */
  async runGuarded<T>(dataSource: GuardDataSource, request: ReuseCheckRequest, work: (context: GuardedWorkContext) => Promise<T>): Promise<T> {
    const runner = dataSource.createQueryRunner();
    await runner.connect();
    try {
      await runner.startTransaction('READ COMMITTED');
      await this.applyTimeouts(runner);
      const result = await this.lockAndValidate(runner, request);
      if (!result.ok) {
        throw BarcodeReuseGuard.toException(result);
      }
      const value = await work({ runner, manager: runner.manager, labels: result.labels, wasteColor: result.wasteColor });
      await runner.commitTransaction();
      return value;
    } catch (error) {
      if (runner.isTransactionActive) {
        try {
          await runner.rollbackTransaction();
        } catch {
          // the original error is the one worth reporting
        }
      }
      throw BarcodeReuseGuard.mapDbError(error) ?? error;
    } finally {
      await runner.release();
    }
  }
}
