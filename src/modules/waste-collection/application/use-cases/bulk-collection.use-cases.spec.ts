// Jest cannot load TypeORM here (its uuid dependency is ESM): the TypeORM-bound modules are replaced by minimal stand-ins.
// The use cases, BarcodeReuseGuard and the SQL they issue are the REAL code; the database is an in-memory model with real
// commit / rollback behaviour.
jest.mock('typeorm', () => ({ DataSource: class {}, EntityManager: class {}, In: (v: unknown) => ({ __in: v }) }));
jest.mock('@nestjs/typeorm', () => ({ InjectDataSource: () => () => undefined }));
jest.mock('../../infrastructure/transaction/waste-collection.entity', () => ({
  CollectionStatus: { PENDING: 'Pending', COLLECTED: 'Collected', IN_TRANSIT: 'In Transit', PROCESSED: 'Processed', DISPOSED: 'Disposed' },
  WasteColor: { YELLOW: 'Yellow', RED: 'Red', WHITE: 'White', BLUE: 'Blue' },
}));
jest.mock('../../../barcode-label/infrastructure/transaction/barcode-label.entity', () => ({
  BarcodeLabelEntity: class BarcodeLabelEntity {},
  BarcodeStatus: { ACTIVE: 'Active', INACTIVE: 'Inactive', COLLECTED: 'Collected', DELETED: 'Deleted' },
}));

import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { BarcodeReuseGuard, COLLECTION_HISTORY_SQL, LOCK_LABELS_SQL, READ_LABELS_SQL } from '../services/barcode-reuse.guard';
import { BATCH_RECORDS_LOCK_SQL, BATCH_RECORDS_SQL, CANCEL_BATCH_SQL } from '../services/bulk-collection.shared';
import { splitNotes } from '../services/bulk-batch-marker.util';
import { ValidateBulkCollectionUseCase } from './validate-bulk-collection.use-case';
import { CreateBulkCollectionUseCase } from './create-bulk-collection.use-case';
import { GetBulkCollectionUseCase } from './get-bulk-collection.use-case';
import { CancelBulkCollectionUseCase } from './cancel-bulk-collection.use-case';

const COMPANY = 'c0000000-0000-4000-8000-000000000001';
const OTHER_COMPANY = 'c0000000-0000-4000-8000-000000000002';
const HCF = 'f0000000-0000-4000-8000-000000000001';
const OTHER_HCF = 'f0000000-0000-4000-8000-000000000002';
const USER = 'u0000000-0000-4000-8000-000000000001';
const bc = (n: number) => String(15000000 + n).padStart(13, '0');

const labelRow = (barcode: string, over: Record<string, unknown> = {}) => ({
  barcode_label_id: `id-${barcode}`, barcode_value: barcode, company_id: COMPANY, hcf_id: HCF, hcf_code: 'HCF001',
  color_block: 'Yellow', status: 'Active', is_deleted: false, ...over,
});

/** In-memory database. Rows are plain objects; begin snapshots them and rollback restores them. */
class Db {
  labels: any[] = [];
  collections: any[] = [];
  events: string[] = [];
  statements: string[] = [];
  failInsert = false;
  failLabelUpdate = false;
  labelUpdateAffected: number | null = null;
  failCancelUpdate = false;
  lockTimeoutOn: string | null = null;
  isTransactionActive = false;
  private snapshot = '';
  manager: any;

  constructor() {
    this.manager = {
      update: async (_entity: unknown, where: any, set: any) => {
        this.events.push('label-update');
        if (this.failLabelUpdate) throw new Error('label update failed');
        const ids: string[] = where.barcodeLabelId.__in;
        const rows = this.labels.filter((l) => ids.includes(l.barcode_label_id));
        rows.forEach((r) => (r.status = set.status));
        return { affected: this.labelUpdateAffected ?? rows.length };
      },
    };
  }
  asDataSource() { return { createQueryRunner: () => this, query: (sql: string, params?: any[]) => this.query(sql, params) }; }
  async connect() {}
  async startTransaction(level?: string) { this.isTransactionActive = true; this.snapshot = JSON.stringify([this.labels, this.collections]); this.events.push(`begin:${level}`); }
  async commitTransaction() { this.isTransactionActive = false; this.events.push('commit'); }
  async rollbackTransaction() { this.isTransactionActive = false; [this.labels, this.collections] = JSON.parse(this.snapshot); this.events.push('rollback'); }
  async release() { this.events.push('release'); }
  private batchRows(pattern: string) {
    const needle = pattern.replace(/%/g, '');
    return this.collections.filter((c) => (c.notes || '').includes(needle)).map((c) => ({ ...c }));
  }
  async query(sql: string, params?: any[]) {
    this.statements.push(sql);
    if (this.lockTimeoutOn && sql === this.lockTimeoutOn) throw { code: '55P03' };
    if (sql === 'SET TRANSACTION READ ONLY') { this.events.push('read-only'); return []; }
    if (sql === LOCK_LABELS_SQL || sql === READ_LABELS_SQL) {
      this.events.push(sql === LOCK_LABELS_SQL ? 'lock-labels' : 'read-labels');
      return this.labels.filter((l) => params![0].includes(l.barcode_value));
    }
    if (sql === COLLECTION_HISTORY_SQL) {
      this.events.push('history');
      const hits = this.collections.filter((c) => params![0].includes(c.barcode));
      return [...new Set(hits.map((h) => h.barcode))].map((barcode) => ({ barcode, only_deleted: hits.filter((h) => h.barcode === barcode).every((h) => h.is_deleted) }));
    }
    if (sql === BATCH_RECORDS_SQL) { this.events.push('read-batch'); return this.batchRows(params![0]).sort((a, b) => a.barcode.localeCompare(b.barcode)); }
    if (sql === BATCH_RECORDS_LOCK_SQL) { this.events.push('lock-batch'); return this.batchRows(params![0]); }
    if (sql === CANCEL_BATCH_SQL) {
      this.events.push('cancel-update');
      if (this.failCancelUpdate) throw new Error('cancel failed');
      this.collections.forEach((c) => { if (params![0].includes(c.waste_collection_id)) c.is_deleted = true; });
      return [];
    }
    return [];
  }
}

const repo = (db: Db): any => ({
  createManyWithin: jest.fn(async (records: any[], manager: any) => {
    expect(manager).toBe(db.manager); // one multi-row insert on the transaction's manager
    db.events.push('insert');
    if (db.failInsert) throw new Error('insert failed');
    records.forEach((r) =>
      db.collections.push({
        waste_collection_id: r.wasteCollectionId, barcode: r.barcode,
        collection_date: `${r.collectionDate.getFullYear()}-${String(r.collectionDate.getMonth() + 1).padStart(2, '0')}-${String(r.collectionDate.getDate()).padStart(2, '0')}`,
        company_id: r.companyId, hcf_id: r.hcfId, waste_color: r.wasteColor, weight_kg: r.weightKg.toFixed(2),
        status: r.status, notes: r.notes, is_deleted: false,
      }),
    );
  }),
});
const guard = new BarcodeReuseGuard();
const mk = (db: Db) => ({
  validate: new ValidateBulkCollectionUseCase(guard, db.asDataSource() as any),
  create: new CreateBulkCollectionUseCase(repo(db), guard, db.asDataSource() as any),
  get: new GetBulkCollectionUseCase(db.asDataSource() as any),
  cancel: new CancelBulkCollectionUseCase(guard, db.asDataSource() as any),
});
const fail = async (p: Promise<unknown>): Promise<any> => p.then(() => { throw new Error('expected a failure'); }, (e) => e);
const dbWith = (n: number, over: Record<string, unknown> = {}) => { const db = new Db(); db.labels = Array.from({ length: n }, (_, i) => labelRow(bc(i), over)); return db; };
const req = (n: number, total: string | number, over: Record<string, unknown> = {}): any => ({
  companyId: COMPANY, hcfId: HCF, collectionDate: '2026-12-09', barcodes: Array.from({ length: n }, (_, i) => bc(i)), totalWeightKg: total, ...over,
});
const weightsOf = (db: Db) => db.collections.map((c) => c.weight_kg);

describe('POST /waste-collections/bulk - equal allocation (server-side)', () => {
  it.each([
    ['1.00', 3, ['0.34', '0.33', '0.33']],
    ['1.20', 3, ['0.40', '0.40', '0.40']],
    ['5.00', 7, ['0.72', '0.72', '0.72', '0.71', '0.71', '0.71', '0.71']],
    [1, 3, ['0.34', '0.33', '0.33']],
  ])('total %p over %p barcodes saves %p, summing exactly to the total', async (total, n, expected) => {
    const db = dbWith(n as number);
    const result = await mk(db).create.execute(req(n as number, total as any), undefined, USER);
    expect(weightsOf(db)).toEqual(expected);
    expect(result.records.map((r) => r.weightKg)).toEqual(expected);
    expect(db.collections.reduce((s, c) => s + Math.round(Number(c.weight_kg) * 100), 0)).toBe(Math.round(Number(total) * 100));
    expect(result.totalWeightKg).toBe(Number(total).toFixed(2));
  });

  it('0.40 over 40 barcodes is 0.01 each', async () => {
    const db = dbWith(40);
    await mk(db).create.execute(req(40, '0.40'), undefined, USER);
    expect(new Set(weightsOf(db))).toEqual(new Set(['0.01']));
    expect(db.collections).toHaveLength(40);
  });

  it('0.39 over 40 barcodes is refused before any transaction opens', async () => {
    const db = dbWith(40);
    const e = await fail(mk(db).create.execute(req(40, '0.39'), undefined, USER));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getResponse()).toMatchObject({ code: 'WEIGHT_TOO_SMALL_FOR_BARCODES' });
    expect(db.events).toEqual([]);
    expect(db.collections).toHaveLength(0);
  });

  it('ignores any weights sent by the client', async () => {
    const db = dbWith(3);
    await mk(db).create.execute(req(3, '1.00', { weights: ['9.99', '9.99', '9.99'], allocations: [{ barcode: bc(0), weightKg: '50.00' }] }), undefined, USER);
    expect(weightsOf(db)).toEqual(['0.34', '0.33', '0.33']);
  });
});

describe('POST /waste-collections/bulk - the saved batch', () => {
  it('saves every record Pending, with the operator date, one batch marker, and marks all labels Collected - in ONE transaction', async () => {
    const db = dbWith(3);
    const result = await mk(db).create.execute(req(3, '1.20', { collectionDate: '2026-12-07', notes: 'left at gate' }), undefined, USER);
    expect(db.collections).toHaveLength(3);
    expect(new Set(db.collections.map((c) => c.status))).toEqual(new Set(['Pending']));
    expect(new Set(db.collections.map((c) => c.collection_date))).toEqual(new Set(['2026-12-07']));
    expect(new Set(db.collections.map((c) => c.waste_color))).toEqual(new Set(['Yellow']));
    expect(db.labels.every((l) => l.status === 'Collected')).toBe(true);
    const markers = db.collections.map((c) => splitNotes(c.notes));
    expect(new Set(markers.map((m) => m.marker!.batchId))).toEqual(new Set([result.batchId]));
    expect(markers[0].marker).toMatchObject({ totalKg: '1.20', count: 3 });
    expect(markers.every((m) => m.userNotes === 'left at gate' && !m.malformed)).toBe(true);
    expect(result).toMatchObject({ status: 'Pending', barcodeCount: 3, wasteColor: 'Yellow', collectionDate: '2026-12-07', companyId: COMPANY, hcfId: HCF });
    expect(result.batchReference).toBe(`BWC-20261207-${result.batchId.slice(0, 6).toUpperCase()}`);
    expect(db.events).toEqual(['begin:READ COMMITTED', 'lock-labels', 'history', 'insert', 'label-update', 'commit', 'release']);
  });

  it('the first valid barcode fixes the colour (Blue works)', async () => {
    const db = dbWith(2, { color_block: 'Blue' });
    const result = await mk(db).create.execute(req(2, '2.00'), undefined, USER);
    expect(result.wasteColor).toBe('Blue');
  });

  it('two batches get different ids', async () => {
    const db = dbWith(4);
    const a = await mk(db).create.execute(req(2, '1.00'), undefined, USER);
    const b = await mk(db).create.execute(req(2, '1.00', { barcodes: [bc(2), bc(3)] }), undefined, USER);
    expect(a.batchId).not.toBe(b.batchId);
  });
});

describe('POST /waste-collections/bulk - barcode rules (rejected as a whole, nothing saved)', () => {
  const refused = async (db: Db, request: any, code: string, barcode?: string) => {
    const statusesBefore = db.labels.map((l) => l.status);
    const e = await fail(mk(db).create.execute(request, undefined, USER));
    expect(e).toBeInstanceOf(ConflictException);
    const violations = e.getResponse().violations;
    expect(violations.map((v: any) => v.code)).toContain(code);
    if (barcode) expect(violations.map((v: any) => v.barcode)).toContain(barcode);
    expect(db.collections.filter((c) => (c.notes || '').includes('BULK:'))).toHaveLength(0);
    expect(db.labels.map((l) => l.status)).toEqual(statusesBefore); // no label changed
    expect(db.events).toEqual(expect.arrayContaining(['rollback', 'release']));
    expect(db.events).not.toContain('commit');
    return e;
  };

  it('mixed colours', async () => { const db = dbWith(3); db.labels[2].color_block = 'Red'; await refused(db, req(3, '1.00'), 'WRONG_COLOUR', bc(2)); });
  it('another HCF', async () => { const db = dbWith(3); db.labels[1].hcf_id = OTHER_HCF; await refused(db, req(3, '1.00'), 'WRONG_HCF', bc(1)); });
  it('another company', async () => { const db = dbWith(3); db.labels[1].company_id = OTHER_COMPANY; await refused(db, req(3, '1.00'), 'WRONG_COMPANY', bc(1)); });
  it('an Inactive label', async () => { const db = dbWith(3); db.labels[0].status = 'Inactive'; await refused(db, req(3, '1.00'), 'NOT_ACTIVE', bc(0)); });
  it('a soft-deleted label', async () => { const db = dbWith(3); db.labels[0].is_deleted = true; await refused(db, req(3, '1.00'), 'NOT_FOUND', bc(0)); });
  it('an unknown barcode', async () => { const db = dbWith(2); await refused(db, req(3, '1.00'), 'NOT_FOUND', bc(2)); });
  it('a LEGACY barcode without a label row (never allowed in bulk, no advisory lock)', async () => {
    const db = dbWith(2);
    await refused(db, req(3, '1.00', { barcodes: [bc(0), bc(1), 'LEGACYHCF000123'] }), 'NOT_FOUND', 'LEGACYHCF000123');
    expect(db.statements.some((s) => /advisory/.test(s))).toBe(false);
  });
  it('a barcode collected earlier (any date)', async () => {
    const db = dbWith(3);
    db.collections = [{ waste_collection_id: 'old', barcode: bc(1), collection_date: '2026-01-05', is_deleted: false, notes: null }];
    await refused(db, req(3, '1.00'), 'ALREADY_COLLECTED', bc(1));
    expect(db.collections).toHaveLength(1);
  });
  it('a barcode whose earlier collection was soft-deleted or cancelled', async () => {
    const db = dbWith(3);
    db.collections = [{ waste_collection_id: 'old', barcode: bc(2), collection_date: '2026-01-05', is_deleted: true, notes: null }];
    await refused(db, req(3, '1.00'), 'ALREADY_COLLECTED', bc(2));
  });
  it('reports EVERY offending barcode at once and never names another tenant', async () => {
    const db = dbWith(4);
    db.labels[0].company_id = OTHER_COMPANY; db.labels[1].status = 'Inactive'; db.labels[2].color_block = 'Red';
    const e = await refused(db, req(4, '1.00'), 'WRONG_COMPANY');
    // bc0 (other company) and bc1 (Inactive) are invalid, so the first VALID barcode is bc2 (Red): it fixes the colour and bc3 (Yellow) is the odd one out
    expect(e.getResponse().violations.map((v: any) => v.barcode).sort()).toEqual([bc(0), bc(1), bc(3)].sort());
    expect(JSON.stringify(e.getResponse())).not.toContain(OTHER_COMPANY);
  });

  it('a barcode repeated in the batch is refused before any transaction', async () => {
    const db = dbWith(3);
    const e = await fail(mk(db).create.execute(req(3, '1.00', { barcodes: [bc(0), bc(1), bc(0)] }), undefined, USER));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getResponse()).toMatchObject({ code: 'DUPLICATE_BARCODE_IN_BATCH', duplicates: [bc(0)] });
    expect(db.events).toEqual([]);
  });
  it('41 barcodes, an empty list and a non-text entry are refused before any transaction', async () => {
    const db = dbWith(41);
    for (const barcodes of [Array.from({ length: 41 }, (_, i) => bc(i)), [], [123 as any], 'x' as any]) {
      const e = await fail(mk(db).create.execute(req(1, '10.00', { barcodes }), undefined, USER));
      expect(e).toBeInstanceOf(BadRequestException);
    }
    expect(db.events).toEqual([]);
  });
  it('a malformed barcode', async () => {
    const db = dbWith(1);
    const e = await fail(mk(db).create.execute(req(1, '1.00', { barcodes: ['ab'] }), undefined, USER));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getResponse()).toMatchObject({ code: 'BARCODE_INVALID' });
  });
});

describe('POST /waste-collections/bulk - request validation (before any transaction)', () => {
  it.each([[''], ['   '], [null], [undefined], ['0'], ['0.00'], [0], ['-1'], [-5], ['1.005'], ['1.2345'], [0.001], ['abc'], ['1e2'], ['100000000']])('refuses the weight %p', async (weight) => {
    const db = dbWith(3);
    const e = await fail(mk(db).create.execute(req(3, weight as any), undefined, USER));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getResponse()).toMatchObject({ code: 'INVALID_WEIGHT' });
    expect(db.events).toEqual([]);
  });
  it.each([[''], ['2026-12-9'], ['09/12/2026'], ['2026-02-30'], ['2026-13-01'], [null], [undefined], ['2026-12-09T10:00:00Z']])('refuses the collection date %p', async (date) => {
    const db = dbWith(1);
    const e = await fail(mk(db).create.execute(req(1, '1.00', { collectionDate: date }), undefined, USER));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getResponse()).toMatchObject({ code: 'INVALID_COLLECTION_DATE' });
    expect(db.events).toEqual([]);
  });
  it('refuses user notes containing the reserved marker text', async () => {
    const db = dbWith(1);
    const e = await fail(mk(db).create.execute(req(1, '1.00', { notes: 'x BULK:abc' }), undefined, USER));
    expect(e.getResponse()).toMatchObject({ code: 'RESERVED_NOTES_TEXT' });
    expect(db.events).toEqual([]);
  });
  it('refuses a customer acting for another company (403) and does not reveal anything', async () => {
    const db = dbWith(1);
    const e = await fail(mk(db).create.execute(req(1, '1.00'), OTHER_COMPANY, USER));
    expect(e).toBeInstanceOf(ForbiddenException);
    expect(e.getResponse()).toMatchObject({ code: 'TENANT_MISMATCH' });
    expect(db.events).toEqual([]);
  });
  it("allows the customer's own company and the platform administrator (no scope)", async () => {
    await expect(mk(dbWith(1)).create.execute(req(1, '1.00'), COMPANY, USER)).resolves.toBeDefined();
    await expect(mk(dbWith(1)).create.execute(req(1, '1.00'), undefined, USER)).resolves.toBeDefined();
  });
});

describe('POST /waste-collections/bulk - atomicity and locking', () => {
  it('a failed insert leaves no collection and every label Active', async () => {
    const db = dbWith(5); db.failInsert = true;
    const e = await fail(mk(db).create.execute(req(5, '3.00'), undefined, USER));
    expect(e.message).toBe('insert failed');
    expect(db.collections).toHaveLength(0);
    expect(db.labels.every((l) => l.status === 'Active')).toBe(true);
    expect(db.events).toEqual(expect.arrayContaining(['rollback', 'release']));
  });
  it('a failed label update rolls the inserted records back', async () => {
    const db = dbWith(5); db.failLabelUpdate = true;
    await fail(mk(db).create.execute(req(5, '3.00'), undefined, USER));
    expect(db.collections).toHaveLength(0);
    expect(db.labels.every((l) => l.status === 'Active')).toBe(true);
    expect(db.events).toEqual(expect.arrayContaining(['insert', 'label-update', 'rollback']));
    expect(db.events).not.toContain('commit');
  });
  it('never commits when fewer labels than records were marked Collected', async () => {
    const db = dbWith(5); db.labelUpdateAffected = 4;
    const e = await fail(mk(db).create.execute(req(5, '3.00'), undefined, USER));
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(e.getResponse()).toMatchObject({ code: 'BATCH_SAVE_INCOMPLETE' });
    expect(db.collections).toHaveLength(0);
    expect(db.events).not.toContain('commit');
  });
  it('uses the 3 s lock timeout and 15 s statement timeout, then locks labels before reading history', async () => {
    const db = dbWith(2);
    await mk(db).create.execute(req(2, '1.00'), undefined, USER);
    expect(db.statements.slice(0, 4)).toEqual(['SET LOCAL lock_timeout = 3000', 'SET LOCAL statement_timeout = 15000', LOCK_LABELS_SQL, COLLECTION_HISTORY_SQL]);
  });
  it('a lock timeout is a clean 409 BARCODE_IN_USE and nothing is saved', async () => {
    const db = dbWith(2); db.lockTimeoutOn = LOCK_LABELS_SQL;
    const e = await fail(mk(db).create.execute(req(2, '1.00'), undefined, USER));
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse()).toMatchObject({ code: 'BARCODE_IN_USE' });
    expect(db.collections).toHaveLength(0);
  });
  it('two batches sharing a barcode: the second is refused as a whole', async () => {
    const db = dbWith(5);
    await mk(db).create.execute(req(3, '1.00'), undefined, USER); // bc0..bc2
    const e = await fail(mk(db).create.execute(req(3, '1.00', { barcodes: [bc(2), bc(3), bc(4)] }), undefined, USER));
    expect(e).toBeInstanceOf(ConflictException);
    expect(db.collections).toHaveLength(3);
    expect(db.labels.filter((l) => l.status === 'Active').map((l) => l.barcode_value)).toEqual([bc(3), bc(4)]); // untouched
  });
  it('a barcode of a bulk batch cannot be reused by a later bulk batch', async () => {
    const db = dbWith(2);
    await mk(db).create.execute(req(2, '1.00'), undefined, USER);
    db.labels.forEach((l) => (l.status = 'Active')); // even if the label status were reset, history decides
    const e = await fail(mk(db).create.execute(req(2, '1.00', { collectionDate: '2027-01-01' }), undefined, USER));
    expect(e.getResponse().violations.map((v: any) => v.code)).toEqual(['ALREADY_COLLECTED', 'ALREADY_COLLECTED']);
  });
});

describe('POST /waste-collections/bulk/validate (read only)', () => {
  it('previews the allocation and never locks or writes', async () => {
    const db = dbWith(3);
    const r = await mk(db).validate.execute({ companyId: COMPANY, hcfId: HCF, barcodes: [bc(0), bc(1), bc(2)], totalWeightKg: '1.00' }, undefined);
    expect(r).toMatchObject({ canSave: true, barcodesValid: true, wasteColor: 'Yellow', barcodeCount: 3, maxBarcodes: 40, totalWeightKg: '1.00' });
    expect(r.allocations!.map((a) => a.weightKg)).toEqual(['0.34', '0.33', '0.33']);
    expect(r.barcodes.every((b) => b.valid)).toBe(true);
    expect(db.events).toEqual(['begin:READ COMMITTED', 'read-only', 'read-labels', 'history', 'rollback', 'release']);
    expect(db.statements).not.toContain(LOCK_LABELS_SQL);
    expect(db.collections).toHaveLength(0);
    expect(db.labels.every((l) => l.status === 'Active')).toBe(true);
  });

  it('flags each offending barcode in scan order, and a repeat at its later position', async () => {
    const db = dbWith(4);
    db.labels[1].color_block = 'Red'; db.labels[2].status = 'Inactive';
    const r = await mk(db).validate.execute({ companyId: COMPANY, hcfId: HCF, barcodes: [bc(0), bc(1), bc(2), bc(0), bc(9)], totalWeightKg: '1.00' }, undefined);
    expect(r.canSave).toBe(false);
    expect(r.barcodes.map((b) => [b.barcode, b.valid, b.code])).toEqual([
      [bc(0), true, undefined], [bc(1), false, 'WRONG_COLOUR'], [bc(2), false, 'NOT_ACTIVE'], [bc(0), false, 'DUPLICATE_IN_REQUEST'], [bc(9), false, 'NOT_FOUND'],
    ]);
    expect(r.allocations).toBeUndefined();
  });

  it('reports a bad or missing weight instead of failing the whole call', async () => {
    const db = dbWith(2);
    const bad = await mk(db).validate.execute({ companyId: COMPANY, hcfId: HCF, barcodes: [bc(0), bc(1)], totalWeightKg: '1.005' }, undefined);
    expect(bad.canSave).toBe(false);
    expect(bad.barcodesValid).toBe(true);
    expect(bad.weightError).toMatchObject({ code: 'INVALID_WEIGHT' });
    const none = await mk(db).validate.execute({ companyId: COMPANY, hcfId: HCF, barcodes: [bc(0)] }, undefined);
    expect(none.weightError).toMatchObject({ code: 'INVALID_WEIGHT', message: 'Weight is required.' });
    const small = await mk(dbWith(40)).validate.execute({ companyId: COMPANY, hcfId: HCF, barcodes: Array.from({ length: 40 }, (_, i) => bc(i)), totalWeightKg: '0.39' }, undefined);
    expect(small.weightError).toMatchObject({ code: 'WEIGHT_TOO_SMALL_FOR_BARCODES' });
  });

  it('refuses another company (403), 41 barcodes and an empty list (400), without touching the database', async () => {
    const db = dbWith(1);
    expect(await fail(mk(db).validate.execute({ companyId: COMPANY, hcfId: HCF, barcodes: [bc(0)] }, OTHER_COMPANY))).toBeInstanceOf(ForbiddenException);
    expect(await fail(mk(db).validate.execute({ companyId: COMPANY, hcfId: HCF, barcodes: Array.from({ length: 41 }, (_, i) => bc(i)) }, undefined))).toBeInstanceOf(BadRequestException);
    expect(await fail(mk(db).validate.execute({ companyId: COMPANY, hcfId: HCF, barcodes: [] }, undefined))).toBeInstanceOf(BadRequestException);
    expect(db.events).toEqual([]);
  });
});

describe('GET /waste-collections/bulk/:batchId', () => {
  const saved = async (db: Db, n = 3, total = '1.20') => (await mk(db).create.execute(req(n, total), undefined, USER)).batchId;

  it('returns the batch with its original and current totals', async () => {
    const db = dbWith(3); const id = await saved(db);
    const b = await mk(db).get.execute(id, undefined);
    expect(b).toMatchObject({ batchId: id, companyId: COMPANY, hcfId: HCF, wasteColor: 'Yellow', collectionDate: '2026-12-09', originalTotalKg: '1.20', originalBarcodeCount: 3, currentTotalKg: '1.20', activeCount: 3, cancelled: false, canCancel: true });
    expect(b.records).toHaveLength(3);
    expect(b.records.every((r) => r.status === 'Pending' && !r.isDeleted && r.notes === null)).toBe(true);
  });

  it('keeps the ORIGINAL total after a weight is edited, and shows the current one; a collected record blocks cancel', async () => {
    const db = dbWith(3); const id = await saved(db);
    db.collections[0].weight_kg = '0.50'; db.collections[0].status = 'Collected';
    const b = await mk(db).get.execute(id, undefined);
    expect(b.originalTotalKg).toBe('1.20');
    expect(b.currentTotalKg).toBe('1.30');
    expect(b.canCancel).toBe(false);
  });

  it('lists deleted records flagged, and excludes them from the current total', async () => {
    const db = dbWith(3); const id = await saved(db);
    db.collections[1].is_deleted = true;
    const b = await mk(db).get.execute(id, undefined);
    expect(b).toMatchObject({ activeCount: 2, deletedCount: 1, currentTotalKg: '0.80', cancelled: false });
    expect(b.records.filter((r) => r.isDeleted)).toHaveLength(1);
  });

  it("answers 404 for an unknown batch, for another customer's batch, and 400 for a malformed id", async () => {
    const db = dbWith(3); const id = await saved(db);
    expect(await fail(mk(db).get.execute('3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c11', undefined))).toBeInstanceOf(NotFoundException);
    expect(await fail(mk(db).get.execute(id, OTHER_COMPANY))).toBeInstanceOf(NotFoundException);
    expect(await fail(mk(db).get.execute('not-a-uuid', undefined))).toBeInstanceOf(BadRequestException);
    expect(await fail(mk(db).get.execute("' OR 1=1 --", undefined))).toBeInstanceOf(BadRequestException);
  });

  it("only counts rows whose marker really is this batch's (a forged mention in the middle of a note is ignored)", async () => {
    const db = dbWith(3); const id = await saved(db);
    db.collections.push({ waste_collection_id: 'forged', barcode: 'FORGED00001', collection_date: '2026-12-09', company_id: COMPANY, hcf_id: HCF, waste_color: 'Yellow', weight_kg: '9.00', status: 'Pending', is_deleted: false, notes: `x [[BULK:${id} TOTAL=9.00 COUNT=1]] more text` });
    const b = await mk(db).get.execute(id, undefined);
    expect(b.records).toHaveLength(3);
    expect(b.currentTotalKg).toBe('1.20');
  });
});

describe('POST /waste-collections/bulk/:batchId/cancel', () => {
  const saved = async (db: Db, n = 3) => (await mk(db).create.execute(req(n, '1.20'), undefined, USER)).batchId;

  it('soft-deletes every record of an all-Pending batch in one transaction; labels stay Collected', async () => {
    const db = dbWith(3); const id = await saved(db); db.events.length = 0; db.statements.length = 0;
    const r = await mk(db).cancel.execute(id, undefined, USER);
    expect(r).toMatchObject({ batchId: id, cancelledCount: 3 });
    expect(db.collections.every((c) => c.is_deleted)).toBe(true);
    expect(db.labels.every((l) => l.status === 'Collected')).toBe(true);
    expect(db.events).toEqual(['begin:READ COMMITTED', 'lock-batch', 'cancel-update', 'commit', 'release']);
    expect(db.statements).toContain('SET LOCAL lock_timeout = 3000');
  });

  it('cancelled barcodes stay permanently unavailable', async () => {
    const db = dbWith(3); const id = await saved(db);
    await mk(db).cancel.execute(id, undefined, USER);
    db.labels.forEach((l) => (l.status = 'Active'));
    const e = await fail(mk(db).create.execute(req(3, '1.20', { collectionDate: '2027-02-01' }), undefined, USER));
    expect(e.getResponse().violations.every((v: any) => v.code === 'ALREADY_COLLECTED')).toBe(true);
  });

  it('refuses when any remaining record is no longer Pending, and changes nothing', async () => {
    const db = dbWith(3); const id = await saved(db);
    db.collections[1].status = 'Collected';
    const e = await fail(mk(db).cancel.execute(id, undefined, USER));
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse()).toMatchObject({ code: 'BATCH_NOT_CANCELLABLE', notPending: [{ status: 'Collected' }] });
    expect(db.collections.every((c) => !c.is_deleted)).toBe(true);
    expect(db.events).not.toContain('cancel-update');
    expect(db.events).toEqual(expect.arrayContaining(['rollback']));
  });

  it('ignores records already deleted individually when checking; cancels the rest', async () => {
    const db = dbWith(3); const id = await saved(db);
    db.collections[0].is_deleted = true; db.collections[0].status = 'Collected';
    const r = await mk(db).cancel.execute(id, undefined, USER);
    expect(r.cancelledCount).toBe(2);
  });

  it('a second cancel is 409 BATCH_ALREADY_CANCELLED', async () => {
    const db = dbWith(3); const id = await saved(db);
    await mk(db).cancel.execute(id, undefined, USER);
    const e = await fail(mk(db).cancel.execute(id, undefined, USER));
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse()).toMatchObject({ code: 'BATCH_ALREADY_CANCELLED' });
  });

  it("answers 404 for another customer's batch (nothing changed) and for an unknown one; 400 for a malformed id", async () => {
    const db = dbWith(3); const id = await saved(db);
    expect(await fail(mk(db).cancel.execute(id, OTHER_COMPANY, USER))).toBeInstanceOf(NotFoundException);
    expect(db.collections.every((c) => !c.is_deleted)).toBe(true);
    expect(await fail(mk(db).cancel.execute('3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c11', undefined, USER))).toBeInstanceOf(NotFoundException);
    expect(await fail(mk(db).cancel.execute('nope', undefined, USER))).toBeInstanceOf(BadRequestException);
  });

  it('is atomic: a failure while cancelling leaves every record untouched', async () => {
    const db = dbWith(3); const id = await saved(db); db.failCancelUpdate = true;
    await fail(mk(db).cancel.execute(id, undefined, USER));
    expect(db.collections.every((c) => !c.is_deleted)).toBe(true);
    expect(db.events).toEqual(expect.arrayContaining(['rollback', 'release']));
  });

  it('a lock timeout is a clean 409 and nothing changes', async () => {
    const db = dbWith(3); const id = await saved(db); db.lockTimeoutOn = BATCH_RECORDS_LOCK_SQL;
    const e = await fail(mk(db).cancel.execute(id, undefined, USER));
    expect(e).toBeInstanceOf(ConflictException);
    expect(db.collections.every((c) => !c.is_deleted)).toBe(true);
  });
});
