// Jest cannot load TypeORM here (its uuid dependency is ESM), so the TypeORM-bound modules are replaced by minimal stand-ins.
// The guard, the use case and the SQL it issues are the REAL code; the database is an in-memory model with real commit / rollback.
jest.mock('typeorm', () => ({ DataSource: class {}, EntityManager: class {} }));
jest.mock('@nestjs/typeorm', () => ({ InjectDataSource: () => () => undefined }));
jest.mock('../../infrastructure/transaction/waste-collection.entity', () => ({
  CollectionStatus: { PENDING: 'Pending', COLLECTED: 'Collected', IN_TRANSIT: 'In Transit', PROCESSED: 'Processed', DISPOSED: 'Disposed' },
  WasteColor: { YELLOW: 'Yellow', RED: 'Red', WHITE: 'White', BLUE: 'Blue' },
}));
jest.mock('../../../barcode-label/infrastructure/transaction/barcode-label.entity', () => ({
  BarcodeLabelEntity: class BarcodeLabelEntity {},
  BarcodeStatus: { ACTIVE: 'Active', INACTIVE: 'Inactive', COLLECTED: 'Collected', DELETED: 'Deleted' },
}));

import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { CreateWasteCollectionUseCase } from './create-waste-collection.use-case';
import { BarcodeReuseGuard, COLLECTION_HISTORY_SQL, LEGACY_BARCODE_LOCK_SQL, LOCK_LABELS_SQL } from '../services/barcode-reuse.guard';
import { DuplicateCollectionException } from '../../domain/exceptions/waste-collection.exceptions';

const COMPANY = 'c0000000-0000-4000-8000-000000000001';
const OTHER_COMPANY = 'c0000000-0000-4000-8000-000000000002';
const HCF = 'f0000000-0000-4000-8000-000000000001';
const OTHER_HCF = 'f0000000-0000-4000-8000-000000000002';
const USER = 'u0000000-0000-4000-8000-000000000001';

const labelRow = (barcode: string, over: Record<string, unknown> = {}) => ({
  barcode_label_id: `id-${barcode}`, barcode_value: barcode, company_id: COMPANY, hcf_id: HCF, hcf_code: 'HCF001',
  color_block: 'Yellow', status: 'Active', is_deleted: false, ...over,
});
const dto = (barcode: string, over: Record<string, unknown> = {}): any => ({
  barcode, collectionDate: '2026-12-09', companyId: COMPANY, hcfId: HCF, wasteColor: 'Yellow', status: 'Pending', ...over,
});
const hcf = (hcfId: string, hcfCode: string, companyId = COMPANY) => ({ hcfId, hcfCode, companyId });

/** In-memory database with real transaction semantics: begin snapshots, rollback restores, commit keeps. */
class Db {
  labels: any[] = [];
  collections: { id: string; barcode: string; date: string; is_deleted: boolean }[] = [];
  events: string[] = [];
  failInsert = false;
  failLabelUpdate = false;
  private snapshot = '';
  isTransactionActive = false;
  manager: any;

  constructor() {
    this.manager = {
      update: async (_entity: unknown, where: any, set: any) => {
        this.events.push('label-update');
        if (this.failLabelUpdate) throw new Error('label update failed');
        const row = this.labels.find((l) => l.barcode_label_id === where.barcodeLabelId);
        if (row) row.status = set.status;
      },
    };
  }
  asDataSource() { return { createQueryRunner: () => this }; }
  async connect() {}
  async startTransaction(level?: string) { this.isTransactionActive = true; this.snapshot = JSON.stringify([this.labels, this.collections]); this.events.push(`begin:${level}`); }
  async commitTransaction() { this.isTransactionActive = false; this.events.push('commit'); }
  async rollbackTransaction() { this.isTransactionActive = false; [this.labels, this.collections] = JSON.parse(this.snapshot); this.events.push('rollback'); }
  async release() { this.events.push('release'); }
  async query(sql: string, params?: any[]) {
    if (sql === LOCK_LABELS_SQL) { this.events.push('lock-labels'); return this.labels.filter((l) => params![0].includes(l.barcode_value)); }
    if (sql === LEGACY_BARCODE_LOCK_SQL) { this.events.push(`advisory:${params![1]}`); return []; }
    if (sql === COLLECTION_HISTORY_SQL) {
      this.events.push('history');
      return Object.values(
        this.collections.filter((c) => params![0].includes(c.barcode)).reduce((acc: any, c) => {
          acc[c.barcode] = acc[c.barcode] ? { ...acc[c.barcode], only_deleted: acc[c.barcode].only_deleted && c.is_deleted } : { barcode: c.barcode, only_deleted: c.is_deleted };
          return acc;
        }, {}),
      );
    }
    return [];
  }
}

function build(db: Db, hcfs: any[] = [hcf(HCF, 'LEGACYHCF')]) {
  const repo: any = {
    findByBarcodeAndDate: jest.fn(async (barcode: string, date: Date) => {
      const day = date.toISOString().split('T')[0];
      return db.collections.find((c) => c.barcode === barcode && c.date === day && !c.is_deleted) ? ({} as any) : null;
    }),
    createWithin: jest.fn(async (wc: any, manager: any) => {
      expect(manager).toBe(db.manager); // the insert runs on the transaction's manager
      db.events.push('insert');
      if (db.failInsert) throw new Error('insert failed');
      db.collections.push({ id: wc.wasteCollectionId, barcode: wc.barcode, date: wc.collectionDate.toISOString().split('T')[0], is_deleted: false });
      return wc;
    }),
  };
  const hcfRepo: any = { findAll: jest.fn(async () => hcfs) };
  const useCase = new CreateWasteCollectionUseCase(repo, hcfRepo, new BarcodeReuseGuard(), db.asDataSource() as any);
  return { useCase, repo, hcfRepo };
}
const fail = async (p: Promise<unknown>): Promise<any> => p.then(() => { throw new Error('expected a failure'); }, (e) => e);

describe('Single-scan create - label-backed barcode', () => {
  it('creates the collection and marks the label Collected in ONE transaction', async () => {
    const db = new Db(); db.labels = [labelRow('0000015000000')];
    const { useCase } = build(db);
    const saved: any = await useCase.execute(dto('0000015000000'), USER);
    expect(saved.barcode).toBe('0000015000000');
    expect(db.collections).toHaveLength(1);
    expect(db.labels[0].status).toBe('Collected');
    expect(db.events).toEqual(['begin:READ COMMITTED', 'lock-labels', 'history', 'insert', 'label-update', 'commit', 'release']);
  });

  it('refuses an Inactive label (409) and changes nothing', async () => {
    const db = new Db(); db.labels = [labelRow('0000015000000', { status: 'Inactive' })];
    const e = await fail(build(db).useCase.execute(dto('0000015000000'), USER));
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse().violations[0].code).toBe('NOT_ACTIVE');
    expect(db.collections).toHaveLength(0);
    expect(db.labels[0].status).toBe('Inactive');
  });

  it('refuses a soft-deleted label, even though no live label exists (it is NOT treated as legacy)', async () => {
    const db = new Db(); db.labels = [labelRow('0000015000000', { is_deleted: true })];
    const { useCase, hcfRepo } = build(db, [hcf(HCF, '0000015')]); // would match the legacy prefix rule
    const e = await fail(useCase.execute(dto('0000015000000'), USER));
    expect(e.getResponse().violations[0].code).toBe('NOT_FOUND');
    expect(db.collections).toHaveLength(0);
    expect(hcfRepo.findAll).not.toHaveBeenCalled();
  });

  it.each([
    ['company', { company_id: OTHER_COMPANY }, 'WRONG_COMPANY'],
    ['HCF', { hcf_id: OTHER_HCF }, 'WRONG_HCF'],
    ['colour', { color_block: 'Red' }, 'WRONG_COLOUR'],
  ])('refuses a wrong %s', async (_n, over, code) => {
    const db = new Db(); db.labels = [labelRow('0000015000000', over)];
    const e = await fail(build(db).useCase.execute(dto('0000015000000'), USER));
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse().violations[0].code).toBe(code);
    expect(db.collections).toHaveLength(0);
    expect(db.labels[0].status).toBe('Active');
  });

  it('refuses a barcode collected on an EARLIER date', async () => {
    const db = new Db(); db.labels = [labelRow('0000015000000')];
    db.collections = [{ id: 'old', barcode: '0000015000000', date: '2026-01-05', is_deleted: false }];
    const e = await fail(build(db).useCase.execute(dto('0000015000000'), USER));
    expect(e.getResponse()).toMatchObject({ code: 'BARCODE_ALREADY_COLLECTED' });
    expect(db.collections).toHaveLength(1);
  });

  it('refuses a barcode whose earlier collection was SOFT-DELETED (a deleted collection never frees a barcode)', async () => {
    const db = new Db(); db.labels = [labelRow('0000015000000')];
    db.collections = [{ id: 'old', barcode: '0000015000000', date: '2026-01-05', is_deleted: true }];
    const e = await fail(build(db).useCase.execute(dto('0000015000000'), USER));
    expect(e.getResponse().violations[0].code).toBe('ALREADY_COLLECTED');
    expect(db.labels[0].status).toBe('Active');
  });

  it('keeps the existing message for the same barcode on the same date', async () => {
    const db = new Db(); db.labels = [labelRow('0000015000000')];
    db.collections = [{ id: 'old', barcode: '0000015000000', date: '2026-12-09', is_deleted: false }];
    const e = await fail(build(db).useCase.execute(dto('0000015000000'), USER));
    expect(e).toBeInstanceOf(DuplicateCollectionException);
    expect(db.events).toEqual([]); // refused before any transaction
  });

  it('refuses a barcode with an invalid format (400) without touching the database', async () => {
    const db = new Db();
    const e = await fail(build(db).useCase.execute(dto('abc'), USER));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(db.events).not.toContain('insert');
  });

  it('ATOMIC: a failed insert leaves the label Active and no collection', async () => {
    const db = new Db(); db.labels = [labelRow('0000015000000')]; db.failInsert = true;
    const e = await fail(build(db).useCase.execute(dto('0000015000000'), USER));
    expect(e.message).toBe('insert failed');
    expect(db.collections).toHaveLength(0);
    expect(db.labels[0].status).toBe('Active');
    expect(db.events).toEqual(expect.arrayContaining(['rollback', 'release']));
    expect(db.events).not.toContain('commit');
  });

  it('ATOMIC: a failed label update rolls the inserted collection back (never a collection without a Collected label)', async () => {
    const db = new Db(); db.labels = [labelRow('0000015000000')]; db.failLabelUpdate = true;
    await fail(build(db).useCase.execute(dto('0000015000000'), USER));
    expect(db.collections).toHaveLength(0);
    expect(db.labels[0].status).toBe('Active');
    expect(db.events).toEqual(expect.arrayContaining(['insert', 'label-update', 'rollback']));
    expect(db.events).not.toContain('commit');
  });

  it('two sequential creates of the same barcode: the second is refused', async () => {
    const db = new Db(); db.labels = [labelRow('0000015000000')];
    const { useCase } = build(db);
    await useCase.execute(dto('0000015000000'), USER);
    const e = await fail(useCase.execute(dto('0000015000000', { collectionDate: '2026-12-10' }), USER));
    expect(e).toBeInstanceOf(ConflictException);
    expect(['NOT_ACTIVE', 'ALREADY_COLLECTED']).toContain(e.getResponse().violations[0].code); // the label is Collected now
    expect(db.collections).toHaveLength(1);
  });

  it('refuses a collected barcode even if its label was put back to Active (history is the authority, not the label status)', async () => {
    const db = new Db(); db.labels = [labelRow('0000015000000')];
    const { useCase } = build(db);
    await useCase.execute(dto('0000015000000'), USER);
    db.labels[0].status = 'Active';
    const e = await fail(useCase.execute(dto('0000015000000', { collectionDate: '2026-12-10' }), USER));
    expect(e.getResponse().violations[0].code).toBe('ALREADY_COLLECTED');
    expect(db.collections).toHaveLength(1);
  });
});

describe('Single-scan create - legacy barcode (no label row)', () => {
  const LEGACY = 'LEGACYHCF000123';
  it('is created when it matches the legacy HCF prefix and has no history; takes the advisory lock BEFORE the history check; no label update', async () => {
    const db = new Db();
    const saved: any = await build(db).useCase.execute(dto(LEGACY), USER);
    expect(saved.barcode).toBe(LEGACY);
    expect(db.collections).toHaveLength(1);
    expect(db.events).toEqual(['begin:READ COMMITTED', 'lock-labels', `advisory:${LEGACY}`, 'history', 'insert', 'commit', 'release']);
    expect(db.events).not.toContain('label-update');
  });

  it.each([
    ['live', false],
    ['soft-deleted', true],
  ])('refuses a legacy barcode that already has a %s collection (any date)', async (_n, deleted) => {
    const db = new Db(); db.collections = [{ id: 'old', barcode: LEGACY, date: '2026-01-05', is_deleted: deleted }];
    const e = await fail(build(db).useCase.execute(dto(LEGACY), USER));
    expect(e.getResponse()).toMatchObject({ code: 'BARCODE_ALREADY_COLLECTED' });
    expect(db.collections).toHaveLength(1);
  });

  it('refuses a legacy barcode that matches no HCF code (404) and rolls back', async () => {
    const db = new Db();
    const e = await fail(build(db, [hcf(HCF, 'SOMEOTHER')]).useCase.execute(dto(LEGACY), USER));
    expect(e).toBeInstanceOf(NotFoundException);
    expect(db.collections).toHaveLength(0);
    expect(db.events).toEqual(expect.arrayContaining(['rollback']));
  });

  it('refuses a legacy barcode whose matching HCF is not the requested HCF / company', async () => {
    const db = new Db();
    const e1 = await fail(build(db, [hcf(OTHER_HCF, 'LEGACYHCF')]).useCase.execute(dto(LEGACY), USER));
    expect(e1).toBeInstanceOf(ConflictException);
    const e2 = await fail(build(db, [hcf(HCF, 'LEGACYHCF', OTHER_COMPANY)]).useCase.execute(dto(LEGACY), USER));
    expect(e2).toBeInstanceOf(ConflictException);
    expect(db.collections).toHaveLength(0);
  });

  it('uses the LONGEST matching HCF code, as the lookup does', async () => {
    const db = new Db();
    const hcfs = [hcf(OTHER_HCF, 'LEGACY'), hcf(HCF, 'LEGACYHCF')];
    await expect(build(db, hcfs).useCase.execute(dto(LEGACY), USER)).resolves.toBeDefined();
  });

  it('two sequential creates of the same legacy barcode: the second is refused', async () => {
    const db = new Db();
    const { useCase } = build(db);
    await useCase.execute(dto(LEGACY), USER);
    const e = await fail(useCase.execute(dto(LEGACY, { collectionDate: '2026-12-11' }), USER));
    expect(e.getResponse().violations[0].code).toBe('ALREADY_COLLECTED');
    expect(db.collections).toHaveLength(1);
  });

  it('ATOMIC: a failed legacy insert leaves nothing behind', async () => {
    const db = new Db(); db.failInsert = true;
    await fail(build(db).useCase.execute(dto(LEGACY), USER));
    expect(db.collections).toHaveLength(0);
    expect(db.events).toContain('rollback');
  });
});
