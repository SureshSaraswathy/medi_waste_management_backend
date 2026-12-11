// Marker protection across the existing APIs (Phase 3.1): create, edit (PUT), collect (the Edit screen) and every response.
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

import { BadRequestException } from '@nestjs/common';
import { CollectWasteUseCase } from './collect-waste.use-case';
import { CreateWasteCollectionUseCase } from './create-waste-collection.use-case';
import { UpdateWasteCollectionUseCase } from './update-waste-collection.use-case';
import { WasteCollection } from '../../domain/entities/waste-collection.domain.entity';
import { BarcodeReuseGuard } from '../services/barcode-reuse.guard';
import { buildBatchMarker, composeNotesWithMarker, splitNotes } from '../services/bulk-batch-marker.util';
import { toWasteCollectionResponse } from '../services/waste-collection-response.mapper';

const ID = '3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c11';
const MARKER = buildBatchMarker({ batchId: ID, totalCents: 120, count: 3 }); // [[BULK:<id> TOTAL=1.20 COUNT=3]]

const record = (notes: string | null, weightKg = 0.4, status = 'Pending') =>
  WasteCollection.reconstitute({
    wasteCollectionId: 'wc-1', barcode: '0000015000000', collectionDate: new Date('2026-12-09'), companyId: 'c', hcfId: 'h',
    wasteColor: 'Yellow' as any, weightKg, status: status as any, routeAssignmentId: null, collectedBy: null, collectedAt: null,
    notes, createdBy: null, createdOn: new Date('2026-12-09T08:00:00Z'), modifiedBy: null, modifiedOn: new Date('2026-12-09T08:00:00Z'), isDeleted: false,
  });
/** A repository that keeps the stored record, like the database does. */
const repoOf = (initial: WasteCollection) => {
  let stored = initial;
  return {
    get stored() { return stored; },
    findById: jest.fn(async () => stored),
    update: jest.fn(async (_id: string, entity: WasteCollection) => { stored = entity; return entity; }),
  } as any;
};

describe('Edit (PUT /waste-collections/:id) protects the batch marker', () => {
  const batchNotes = composeNotesWithMarker('left at gate', MARKER);

  it('replaces the user text but keeps the original marker', async () => {
    const repo = repoOf(record(batchNotes));
    const saved: any = await new UpdateWasteCollectionUseCase(repo).execute('wc-1', { notes: 'new text' }, 'user');
    expect(saved.notes).toBe(`new text\n${MARKER}`);
  });
  it('keeps the marker when the user clears the notes', async () => {
    const repo = repoOf(record(batchNotes));
    const saved: any = await new UpdateWasteCollectionUseCase(repo).execute('wc-1', { notes: null }, 'user');
    expect(saved.notes).toBe(MARKER);
  });
  it('leaves the stored notes alone when no notes are sent (e.g. a weight edit)', async () => {
    const repo = repoOf(record(batchNotes));
    const saved: any = await new UpdateWasteCollectionUseCase(repo).execute('wc-1', { weightKg: 0.5 }, 'user');
    expect(saved.notes).toBe(batchNotes);
    expect(saved.weightKg).toBe(0.5);
  });
  it('refuses forged marker text with a 400 and writes nothing', async () => {
    for (const forged of [MARKER, 'x BULK:', `BULK:${ID}`, `[[BULK:${ID} TOTAL=999.00 COUNT=1]]`]) {
      const repo = repoOf(record(batchNotes));
      const error: any = await new UpdateWasteCollectionUseCase(repo).execute('wc-1', { notes: forged }, 'user').catch((e) => e);
      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.getResponse()).toMatchObject({ code: 'RESERVED_NOTES_TEXT' });
      expect(repo.findById).not.toHaveBeenCalled();
      expect(repo.update).not.toHaveBeenCalled();
    }
  });
  it('keeps the ORIGINAL total and count after any number of edits', async () => {
    const repo = repoOf(record(batchNotes));
    const useCase = new UpdateWasteCollectionUseCase(repo);
    await useCase.execute('wc-1', { notes: 'one' }, 'user');
    await useCase.execute('wc-1', { weightKg: 9.99 }, 'user');
    await useCase.execute('wc-1', { notes: 'two', weightKg: 0.01 }, 'user');
    expect(splitNotes(repo.stored.notes).marker).toMatchObject({ batchId: ID, totalCents: 120, count: 3 });
  });
  it('a record outside any batch behaves exactly as before', async () => {
    const repo = repoOf(record('old'));
    const saved: any = await new UpdateWasteCollectionUseCase(repo).execute('wc-1', { notes: 'new' }, 'user');
    expect(saved.notes).toBe('new');
  });
  it('the status-to-Collected shortcut cannot disturb the marker either', async () => {
    const repo = repoOf(record(batchNotes));
    const saved: any = await new UpdateWasteCollectionUseCase(repo).execute('wc-1', { status: 'Collected' as any, weightKg: 0.5, collectedBy: undefined } as any, 'user');
    expect(saved.notes).toBe(batchNotes);
  });
});

describe('Collect (POST /waste-collections/:id/collect, the Edit screen) keeps the marker', () => {
  it('does not touch the notes: the marker, the original total and count survive', async () => {
    const batchNotes = composeNotesWithMarker('left at gate', MARKER);
    const repo = repoOf(record(batchNotes));
    const useCase = new CollectWasteUseCase(repo);
    await useCase.execute('wc-1', 0.5, 'user');
    await useCase.execute('wc-1', 0.01, 'user');
    expect(repo.stored.notes).toBe(batchNotes);
    expect(repo.stored.weightKg).toBe(0.01);
    expect(splitNotes(repo.stored.notes).marker).toMatchObject({ totalCents: 120, count: 3 });
  });
});

describe('Single-scan create refuses reserved marker text', () => {
  const dto = (notes: string | null): any => ({ barcode: '0000015000000', collectionDate: '2026-12-09', companyId: 'c', hcfId: 'h', wasteColor: 'Yellow', notes });
  it.each([[MARKER], ['BULK:'], [`note BULK:${ID}`]])('%p -> 400 before anything is read', async (notes) => {
    const repo: any = { findByBarcodeAndDate: jest.fn(), createWithin: jest.fn() };
    const dataSource: any = { createQueryRunner: jest.fn() };
    const useCase = new CreateWasteCollectionUseCase(repo, { findAll: jest.fn() } as any, new BarcodeReuseGuard(), dataSource);
    const error: any = await useCase.execute(dto(notes), 'user').catch((e) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.getResponse()).toMatchObject({ code: 'RESERVED_NOTES_TEXT' });
    expect(repo.findByBarcodeAndDate).not.toHaveBeenCalled();
    expect(dataSource.createQueryRunner).not.toHaveBeenCalled();
  });
});

describe('API responses never carry the raw marker', () => {
  const stored = composeNotesWithMarker('left at gate', MARKER);

  it('hides the marker and returns the three derived read-only fields for a batch record', () => {
    const out: any = toWasteCollectionResponse(record(stored));
    expect(out.notes).toBe('left at gate');
    expect(out).toMatchObject({ batchId: ID, batchTotal: 1.2, batchCount: 3 });
    expect(JSON.stringify(out)).not.toMatch(/BULK:|\[\[/);
  });
  it('marker-only record: notes omitted, batch fields present', () => {
    const out: any = toWasteCollectionResponse(record(MARKER));
    expect(out.notes).toBeUndefined();
    expect(out.batchId).toBe(ID);
    expect(JSON.stringify(out)).not.toMatch(/BULK:|\[\[/);
  });
  it('the batch total shown is the ORIGINAL total, whatever the record weight becomes', () => {
    const out: any = toWasteCollectionResponse(record(stored, 9.99, 'Collected'));
    expect(out.weightKg).toBe(9.99);
    expect(out.batchTotal).toBe(1.2);
  });
  it('a non-batch record is exactly as before: same keys, no batch fields, notes unchanged', () => {
    const out: any = toWasteCollectionResponse(record('plain note'));
    expect(out.notes).toBe('plain note');
    expect('batchId' in out || 'batchTotal' in out || 'batchCount' in out).toBe(false);
    expect(Object.keys(out).sort()).toEqual(['barcode', 'collectedAt', 'collectedBy', 'collectionDate', 'companyId', 'createdBy', 'createdOn', 'hcfId', 'id', 'modifiedBy', 'modifiedOn', 'notes', 'routeAssignmentId', 'status', 'wasteColor', 'weightKg'].sort());
    const none: any = toWasteCollectionResponse(record(null));
    expect(none.notes).toBeUndefined();
  });
  it.each([
    [`text [[BULK:${ID} TOTAL=1.20 COUNT=3]] more`],
    [`${MARKER}\nafter`],
    ['BULK:oops'],
    ['[[BULK:broken'],
  ])('a damaged or forged marker already in the database is redacted, never echoed: %p', (notes) => {
    const out: any = toWasteCollectionResponse(record(notes));
    expect(JSON.stringify(out)).not.toMatch(/BULK:|\[\[/);
    expect(out.batchId).toBeUndefined();
  });
});
