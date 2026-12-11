import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import {
  BARCODE_LOCK_TIMEOUT_MS,
  BARCODE_STATEMENT_TIMEOUT_MS,
  BarcodeReuseGuard,
  COLLECTION_HISTORY_SQL,
  GuardDataSource,
  GuardQueryRunner,
  LEGACY_BARCODE_LOCK_NAMESPACE,
  LEGACY_BARCODE_LOCK_SQL,
  LOCK_LABELS_SQL,
} from './barcode-reuse.guard';

const COMPANY = 'c0000000-0000-4000-8000-000000000001';
const OTHER_COMPANY = 'c0000000-0000-4000-8000-000000000002';
const HCF = 'f0000000-0000-4000-8000-000000000001';
const OTHER_HCF = 'f0000000-0000-4000-8000-000000000002';

const label = (barcode: string, over: Record<string, unknown> = {}) => ({
  barcode_label_id: `id-${barcode}`,
  barcode_value: barcode,
  company_id: COMPANY,
  hcf_id: HCF,
  hcf_code: 'HCF001',
  color_block: 'Yellow',
  status: 'Active',
  is_deleted: false,
  ...over,
});

/** A fake database: records every statement; labels and collection history are simply lists. */
class FakeRunner implements GuardQueryRunner {
  statements: { sql: string; params?: any[] }[] = [];
  events: string[] = [];
  isTransactionActive = false;
  constructor(
    public labels: any[] = [],
    public history: any[] = [],
    private failOn?: { match: string; error: any },
  ) {}
  async connect() { this.events.push('connect'); }
  async startTransaction(level?: string) { this.isTransactionActive = true; this.events.push(`begin:${level}`); }
  async commitTransaction() { this.isTransactionActive = false; this.events.push('commit'); }
  async rollbackTransaction() { this.isTransactionActive = false; this.events.push('rollback'); }
  async release() { this.events.push('release'); }
  async query(sql: string, params?: any[]) {
    this.statements.push({ sql, params });
    if (this.failOn && sql.includes(this.failOn.match)) throw this.failOn.error;
    if (sql === LOCK_LABELS_SQL) return this.labels.filter((l) => (params![0] as string[]).includes(l.barcode_value));
    if (sql === COLLECTION_HISTORY_SQL) return this.history.filter((h) => (params![0] as string[]).includes(h.barcode));
    return [];
  }
  asSource(): GuardDataSource { return { createQueryRunner: () => this }; }
}

const guard = new BarcodeReuseGuard();
const request = (barcodes: string[], over: Record<string, unknown> = {}) => ({ barcodes, companyId: COMPANY, hcfId: HCF, ...over });
const codes = (r: { violations: { barcode: string; code: string }[] }) => r.violations.map((v) => `${v.barcode}:${v.code}`);

describe('BarcodeReuseGuard.lockAndValidate', () => {
  it('accepts eligible barcodes and returns the labels in scan order', async () => {
    const db = new FakeRunner([label('0000015000000'), label('0000015000001'), label('0000015000002')]);
    const result = await guard.lockAndValidate(db, request(['0000015000002', '0000015000000', '0000015000001']));
    expect(result.ok).toBe(true);
    expect(result.wasteColor).toBe('Yellow');
    expect(result.labels.map((l) => l.barcodeValue)).toEqual(['0000015000002', '0000015000000', '0000015000001']);
    expect(result.violations).toEqual([]);
  });

  it('locks label rows with ONE sorted FOR UPDATE statement, before reading collection history', async () => {
    const db = new FakeRunner([label('0000015000000')]);
    await guard.lockAndValidate(db, request(['0000015000000']));
    expect(db.statements.map((s) => s.sql)).toEqual([LOCK_LABELS_SQL, COLLECTION_HISTORY_SQL]);
    expect(LOCK_LABELS_SQL).toMatch(/ORDER BY barcode_value COLLATE "C" ASC\s+FOR UPDATE/);
    expect(LOCK_LABELS_SQL).toMatch(/FROM barcode_labels/);
  });

  it('the history check has NO deleted-record filter (a deleted collection never frees a barcode)', () => {
    expect(COLLECTION_HISTORY_SQL).toMatch(/FROM waste_collections/);
    expect(COLLECTION_HISTORY_SQL).not.toMatch(/is_deleted\s*=/i);
    expect(COLLECTION_HISTORY_SQL).not.toMatch(/WHERE[^;]*is_deleted/i);
    expect(COLLECTION_HISTORY_SQL).not.toMatch(/collection_date/i); // any date
  });

  it('refuses a barcode collected earlier', async () => {
    const db = new FakeRunner([label('0000015000000')], [{ barcode: '0000015000000', records: 1, only_deleted: false }]);
    const result = await guard.lockAndValidate(db, request(['0000015000000']));
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['0000015000000:ALREADY_COLLECTED']);
    expect(result.labels).toEqual([]);
  });

  it('refuses a barcode whose only collection record was deleted', async () => {
    const db = new FakeRunner([label('0000015000000')], [{ barcode: '0000015000000', records: 1, only_deleted: true }]);
    expect(codes(await guard.lockAndValidate(db, request(['0000015000000'])))).toEqual(['0000015000000:ALREADY_COLLECTED']);
  });

  it('reports a barcode that is not in barcode_labels', async () => {
    const result = await guard.lockAndValidate(new FakeRunner([]), request(['0000099999999']));
    expect(codes(result)).toEqual(['0000099999999:NOT_FOUND']);
  });

  it('treats a soft-deleted label as not found', async () => {
    const db = new FakeRunner([label('0000015000000', { is_deleted: true })]);
    expect(codes(await guard.lockAndValidate(db, request(['0000015000000'])))).toEqual(['0000015000000:NOT_FOUND']);
  });

  it.each(['Inactive', 'Cancelled'])('refuses a label with status %s as not available', async (status) => {
    const db = new FakeRunner([label('0000015000000', { status })]);
    expect(codes(await guard.lockAndValidate(db, request(['0000015000000'])))).toEqual(['0000015000000:NOT_ACTIVE']);
  });

  it('a label that is already Collected is refused as ALREADY_COLLECTED, with a plain message (not "not found or not available")', async () => {
    const db = new FakeRunner([label('0000015000000', { status: 'Collected' })]);
    const result = await guard.lockAndValidate(db, request(['0000015000000']));
    expect(codes(result)).toEqual(['0000015000000:ALREADY_COLLECTED']);
    expect(result.violations[0].message).toBe('This barcode has already been collected and cannot be collected again.');
    expect(db.statements.map((s) => s.sql)).toEqual([LOCK_LABELS_SQL]); // no history query needed: the label status already says so
  });

  it('the refusal of a Collected barcode is a 409 BARCODE_ALREADY_COLLECTED whose text names the barcode', async () => {
    const db = new FakeRunner([label('0000015000000', { status: 'Collected' })]);
    const error: any = await guard.runGuarded(db.asSource(), request(['0000015000000']), jest.fn()).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toMatchObject({ code: 'BARCODE_ALREADY_COLLECTED', violations: [{ code: 'ALREADY_COLLECTED' }] });
    expect(error.getResponse().message).toContain('0000015000000');
    expect(error.getResponse().message).toContain('already been collected');
  });

  it('refuses another company and does not reveal it', async () => {
    const db = new FakeRunner([label('0000015000000', { company_id: OTHER_COMPANY })]);
    const result = await guard.lockAndValidate(db, request(['0000015000000']));
    expect(codes(result)).toEqual(['0000015000000:WRONG_COMPANY']);
    expect(JSON.stringify(result)).not.toContain(OTHER_COMPANY);
  });

  it('refuses another HCF of the same company and does not reveal it', async () => {
    const db = new FakeRunner([label('0000015000000', { hcf_id: OTHER_HCF })]);
    const result = await guard.lockAndValidate(db, request(['0000015000000']));
    expect(codes(result)).toEqual(['0000015000000:WRONG_HCF']);
    expect(JSON.stringify(result)).not.toContain(OTHER_HCF);
  });

  it('the FIRST valid barcode fixes the colour; a different colour is refused', async () => {
    const db = new FakeRunner([label('0000015000000'), label('0000015000001', { color_block: 'Red' })]);
    const result = await guard.lockAndValidate(db, request(['0000015000000', '0000015000001']));
    expect(codes(result)).toEqual(['0000015000001:WRONG_COLOUR']);
    expect(result.violations[0].message).toBe('Batch is Yellow; this barcode is Red.');
  });

  it('an explicit colour is enforced for every barcode', async () => {
    const db = new FakeRunner([label('0000015000000')]);
    expect(codes(await guard.lockAndValidate(db, request(['0000015000000'], { wasteColor: 'Blue' })))).toEqual(['0000015000000:WRONG_COLOUR']);
  });

  it('supports Blue', async () => {
    const db = new FakeRunner([label('0000015000010', { color_block: 'Blue' })]);
    const result = await guard.lockAndValidate(db, request(['0000015000010']));
    expect(result.ok).toBe(true);
    expect(result.wasteColor).toBe('Blue');
  });

  it('refuses an unknown colour instead of guessing', async () => {
    const db = new FakeRunner([label('0000015000000', { color_block: 'Green' })]);
    expect(codes(await guard.lockAndValidate(db, request(['0000015000000'])))).toEqual(['0000015000000:UNSUPPORTED_COLOUR']);
  });

  it('reports a barcode scanned twice in the same request', async () => {
    const db = new FakeRunner([label('0000015000000')]);
    const result = await guard.lockAndValidate(db, request(['0000015000000', '0000015000000']));
    expect(codes(result)).toEqual(['0000015000000:DUPLICATE_IN_REQUEST']);
  });

  it.each([[''], ['   '], ['ab'], ['1234'], ['abc-1234'], ['12 345'], ['12345!']])('rejects the format %p without touching the database', async (barcode) => {
    const db = new FakeRunner();
    const result = await guard.lockAndValidate(db, request([barcode]));
    expect(result.violations[0].code).toBe('INVALID_FORMAT');
    expect(db.statements).toHaveLength(0);
  });

  it('trims scanner whitespace', async () => {
    const db = new FakeRunner([label('0000015000000')]);
    expect((await guard.lockAndValidate(db, request([' 0000015000000\r\n']))).ok).toBe(true);
  });

  it('reports every offending barcode at once', async () => {
    const db = new FakeRunner(
      [label('0000015000000'), label('0000015000001', { company_id: OTHER_COMPANY }), label('0000015000002')],
      [{ barcode: '0000015000002', records: 2, only_deleted: false }],
    );
    const result = await guard.lockAndValidate(db, request(['0000015000000', '0000015000001', '0000015000002', '0000099999999']));
    expect(new Set(codes(result))).toEqual(new Set(['0000015000001:WRONG_COMPANY', '0000015000002:ALREADY_COLLECTED', '0000099999999:NOT_FOUND']));
    expect(result.ok).toBe(false);
  });

  it('does not read collection history for barcodes that already failed another check', async () => {
    const db = new FakeRunner([label('0000015000000', { company_id: OTHER_COMPANY })]);
    await guard.lockAndValidate(db, request(['0000015000000']));
    expect(db.statements.map((s) => s.sql)).toEqual([LOCK_LABELS_SQL]);
  });

  it('allows up to 40 barcodes and refuses 41 / empty', async () => {
    const forty = Array.from({ length: 40 }, (_, i) => String(15000000 + i).padStart(13, '0'));
    const db = new FakeRunner(forty.map((b) => label(b)));
    expect((await guard.lockAndValidate(db, request(forty))).ok).toBe(true);
    await expect(guard.lockAndValidate(new FakeRunner(), request([...forty, '0000015000099']))).rejects.toThrow(/At most 40/);
    await expect(guard.lockAndValidate(new FakeRunner(), request([]))).rejects.toThrow(BadRequestException);
  });

  it('a single-scan caller can limit the request to one barcode', async () => {
    await expect(guard.lockAndValidate(new FakeRunner(), request(['0000015000000', '0000015000001'], { maxBarcodes: 1 }))).rejects.toThrow(/At most 1/);
  });
});

describe('BarcodeReuseGuard.applyTimeouts', () => {
  it('sets 3 s lock timeout and 15 s statement timeout (transaction scoped)', async () => {
    const db = new FakeRunner();
    await guard.applyTimeouts(db);
    expect(db.statements.map((s) => s.sql)).toEqual(['SET LOCAL lock_timeout = 3000', 'SET LOCAL statement_timeout = 15000']);
    expect(BARCODE_LOCK_TIMEOUT_MS).toBe(3000);
    expect(BARCODE_STATEMENT_TIMEOUT_MS).toBe(15000);
  });
});

describe('BarcodeReuseGuard.runGuarded (transaction)', () => {
  const ok = () => new FakeRunner([label('0000015000000')]);

  it('begins, sets timeouts, locks, runs the work while locked, then commits and releases', async () => {
    const db = ok();
    const work = jest.fn(async () => {
      db.events.push('work');
      return 'saved';
    });
    await expect(guard.runGuarded(db.asSource(), request(['0000015000000']), work)).resolves.toBe('saved');
    expect(db.events).toEqual(['connect', 'begin:READ COMMITTED', 'work', 'commit', 'release']);
    expect(db.statements.map((s) => s.sql)).toEqual([
      'SET LOCAL lock_timeout = 3000',
      'SET LOCAL statement_timeout = 15000',
      LOCK_LABELS_SQL,
      COLLECTION_HISTORY_SQL,
    ]);
    expect(work).toHaveBeenCalledWith(expect.objectContaining({ wasteColor: 'Yellow', labels: [expect.objectContaining({ barcodeValue: '0000015000000' })] }));
  });

  it('refuses with 409 and the offending barcodes, rolls back and never runs the work', async () => {
    const db = new FakeRunner([label('0000015000000')], [{ barcode: '0000015000000', records: 1, only_deleted: true }]);
    const work = jest.fn();
    const error: any = await guard.runGuarded(db.asSource(), request(['0000015000000']), work).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toMatchObject({ structuredError: true, code: 'BARCODE_ALREADY_COLLECTED', violationCount: 1, violations: [{ barcode: '0000015000000', code: 'ALREADY_COLLECTED' }] });
    expect(work).not.toHaveBeenCalled();
    expect(db.events).toEqual(['connect', 'begin:READ COMMITTED', 'rollback', 'release']);
  });

  it('uses 400 when the only problem is the barcode format, and 409 BARCODE_NOT_ELIGIBLE for mixed problems', async () => {
    const formatError: any = await guard.runGuarded(new FakeRunner().asSource(), request(['abc']), jest.fn()).catch((e) => e);
    expect(formatError).toBeInstanceOf(BadRequestException);
    expect(formatError.getResponse()).toMatchObject({ code: 'BARCODE_INVALID' });
    const db = new FakeRunner([label('0000015000000', { company_id: OTHER_COMPANY })]);
    const mixed: any = await guard.runGuarded(db.asSource(), request(['0000015000000']), jest.fn()).catch((e) => e);
    expect(mixed).toBeInstanceOf(ConflictException);
    expect(mixed.getResponse()).toMatchObject({ code: 'BARCODE_NOT_ELIGIBLE' });
  });

  it('rolls back everything when the work fails, and rethrows the original error', async () => {
    const db = ok();
    const boom = new Error('insert failed');
    await expect(guard.runGuarded(db.asSource(), request(['0000015000000']), async () => { throw boom; })).rejects.toBe(boom);
    expect(db.events).toEqual(['connect', 'begin:READ COMMITTED', 'rollback', 'release']);
  });

  it('maps a lock timeout (55P03) to 409 BARCODE_IN_USE', async () => {
    const db = new FakeRunner([label('0000015000000')], [], { match: 'FOR UPDATE', error: { code: '55P03' } });
    const error: any = await guard.runGuarded(db.asSource(), request(['0000015000000']), jest.fn()).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toMatchObject({ code: 'BARCODE_IN_USE', retryAfterSeconds: 3 });
    expect(db.events).toContain('rollback');
    expect(db.events[db.events.length - 1]).toBe('release');
  });

  it('maps a statement timeout (57014) to 503, a deadlock (40P01) to a retryable 409, and a unique violation (23505) to 409', async () => {
    const run = (err: any) => guard.runGuarded(ok().asSource(), request(['0000015000000']), async () => { throw err; }).catch((e) => e);
    expect(await run({ code: '57014' })).toBeInstanceOf(ServiceUnavailableException);
    const deadlock: any = await run({ code: '40P01' });
    expect(deadlock).toBeInstanceOf(ConflictException);
    expect(deadlock.getResponse()).toMatchObject({ code: 'BARCODE_RETRY' });
    const unique: any = await run({ code: '23505' });
    expect(unique.getResponse()).toMatchObject({ code: 'BARCODE_CONFLICT' });
  });

  it('does not touch errors it does not own', () => {
    expect(BarcodeReuseGuard.mapDbError(new Error('x'))).toBeNull();
    expect(BarcodeReuseGuard.mapDbError({ code: '42P01' })).toBeNull();
    expect(BarcodeReuseGuard.mapDbError(undefined)).toBeNull();
  });

  it('still releases the connection when the rollback itself fails', async () => {
    const db = ok();
    db.rollbackTransaction = async () => { db.events.push('rollback-failed'); throw new Error('connection lost'); };
    const boom = new Error('work failed');
    await expect(guard.runGuarded(db.asSource(), request(['0000015000000']), async () => { throw boom; })).rejects.toBe(boom);
    expect(db.events[db.events.length - 1]).toBe('release');
  });

  it('two requests for the same barcode lock in the same sorted order regardless of scan order', async () => {
    const a = new FakeRunner([label('0000015000000'), label('0000015000001')]);
    const b = new FakeRunner([label('0000015000000'), label('0000015000001')]);
    await guard.lockAndValidate(a, request(['0000015000000', '0000015000001']));
    await guard.lockAndValidate(b, request(['0000015000001', '0000015000000']));
    // identical locking statement; the ORDER BY is applied by the database, not by the scan order
    expect(a.statements[0].sql).toBe(b.statements[0].sql);
  });
});

describe('BarcodeReuseGuard - legacy barcodes without a label row (single-scan opt-in)', () => {
  const legacyRequest = (barcodes: string[], over: Record<string, unknown> = {}) => request(barcodes, { allowLegacyWithoutLabel: true, wasteColor: 'Yellow', maxBarcodes: 1, ...over });

  it('is OFF by default: a label-less barcode is NOT_FOUND (bulk behaviour) and no advisory lock is taken', async () => {
    const db = new FakeRunner([]);
    const result = await guard.lockAndValidate(db, request(['LEGACYHCF000123']));
    expect(codes(result)).toEqual(['LEGACYHCF000123:NOT_FOUND']);
    expect(db.statements.map((s) => s.sql)).toEqual([LOCK_LABELS_SQL]);
  });

  it('when enabled: takes a transaction-level advisory lock for the barcode AFTER the label lock and BEFORE the history check', async () => {
    const db = new FakeRunner([]);
    const result = await guard.lockAndValidate(db, legacyRequest(['LEGACYHCF000123']));
    expect(result.ok).toBe(true);
    expect(result.labels[0]).toMatchObject({ legacy: true, barcodeLabelId: null, barcodeValue: 'LEGACYHCF000123', companyId: COMPANY, hcfId: HCF });
    expect(db.statements.map((s) => s.sql)).toEqual([LOCK_LABELS_SQL, LEGACY_BARCODE_LOCK_SQL, COLLECTION_HISTORY_SQL]);
    expect(db.statements[1].params).toEqual([LEGACY_BARCODE_LOCK_NAMESPACE, 'LEGACYHCF000123']);
    expect(LEGACY_BARCODE_LOCK_SQL).toMatch(/pg_advisory_xact_lock\(\$1::int, hashtext\(\$2\)\)/); // transaction-level: released at commit / rollback
  });

  it('runs the SAME history check, with no deleted or date filter, for a legacy barcode', async () => {
    const db = new FakeRunner([], [{ barcode: 'LEGACYHCF000123', records: 1, only_deleted: true }]);
    const result = await guard.lockAndValidate(db, legacyRequest(['LEGACYHCF000123']));
    expect(codes(result)).toEqual(['LEGACYHCF000123:ALREADY_COLLECTED']);
    expect(db.statements[2].sql).toBe(COLLECTION_HISTORY_SQL);
  });

  it('locks several legacy barcodes in SORTED order regardless of scan order', async () => {
    const db = new FakeRunner([]);
    await guard.lockAndValidate(db, legacyRequest(['LEGACYZ00001', 'LEGACYA00001', 'LEGACYM00001'], { maxBarcodes: 40 }));
    const locked = db.statements.filter((s) => s.sql === LEGACY_BARCODE_LOCK_SQL).map((s) => s.params![1]);
    expect(locked).toEqual(['LEGACYA00001', 'LEGACYM00001', 'LEGACYZ00001']);
  });

  it('a label-backed barcode never takes the advisory lock; a mixed request locks only the label-less one', async () => {
    const db = new FakeRunner([label('0000015000000')]);
    const result = await guard.lockAndValidate(db, legacyRequest(['0000015000000', 'LEGACYHCF000123'], { maxBarcodes: 40 }));
    expect(result.ok).toBe(true);
    expect(result.labels.map((l) => l.legacy)).toEqual([false, true]);
    expect(db.statements.filter((s) => s.sql === LEGACY_BARCODE_LOCK_SQL).map((s) => s.params![1])).toEqual(['LEGACYHCF000123']);
  });

  it('a SOFT-DELETED label is not legacy: it is refused, with no advisory lock', async () => {
    const db = new FakeRunner([label('0000015000000', { is_deleted: true })]);
    const result = await guard.lockAndValidate(db, legacyRequest(['0000015000000']));
    expect(codes(result)).toEqual(['0000015000000:NOT_FOUND']);
    expect(db.statements.some((s) => s.sql === LEGACY_BARCODE_LOCK_SQL)).toBe(false);
  });

  it('a live label wins over a soft-deleted label with the same value', async () => {
    const db = new FakeRunner([label('0000015000000', { is_deleted: true, barcode_label_id: 'old' }), label('0000015000000', { barcode_label_id: 'live' })]);
    const result = await guard.lockAndValidate(db, legacyRequest(['0000015000000']));
    expect(result.ok).toBe(true);
    expect(result.labels[0].barcodeLabelId).toBe('live');
  });

  it('the advisory lock is released with the transaction: a lock timeout while waiting maps to 409 BARCODE_IN_USE and rolls back', async () => {
    const db = new FakeRunner([], [], { match: 'pg_advisory_xact_lock', error: { code: '55P03' } });
    const error: any = await guard.runGuarded(db.asSource(), legacyRequest(['LEGACYHCF000123']), jest.fn()).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toMatchObject({ code: 'BARCODE_IN_USE' });
    expect(db.events).toEqual(['connect', 'begin:READ COMMITTED', 'rollback', 'release']);
  });
});
