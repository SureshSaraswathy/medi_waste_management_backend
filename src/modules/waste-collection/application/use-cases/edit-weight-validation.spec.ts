jest.mock('typeorm', () => ({ DataSource: class {}, EntityManager: class {} }));
jest.mock('../../infrastructure/transaction/waste-collection.entity', () => ({
  CollectionStatus: { PENDING: 'Pending', COLLECTED: 'Collected', IN_TRANSIT: 'In Transit', PROCESSED: 'Processed', DISPOSED: 'Disposed' },
  WasteColor: { YELLOW: 'Yellow', RED: 'Red', WHITE: 'White', BLUE: 'Blue' },
}));

import { BadRequestException } from '@nestjs/common';
import { CollectWasteUseCase } from './collect-waste.use-case';
import { UpdateWasteCollectionUseCase } from './update-waste-collection.use-case';
import { WasteCollection } from '../../domain/entities/waste-collection.domain.entity';

const record = () =>
  WasteCollection.reconstitute({
    wasteCollectionId: 'wc-1', barcode: '0000015000000', collectionDate: new Date('2026-12-09'), companyId: 'c', hcfId: 'h',
    wasteColor: 'Yellow' as any, weightKg: 2, status: 'Pending' as any, routeAssignmentId: null, collectedBy: null, collectedAt: null,
    notes: null, createdBy: null, createdOn: new Date(), modifiedBy: null, modifiedOn: new Date(), isDeleted: false,
  });
const repoWith = (wc = record()) => ({
  findById: jest.fn(async () => wc),
  update: jest.fn(async (_id: string, entity: WasteCollection) => entity),
}) as any;

const INVALID: [unknown, RegExp][] = [
  [undefined, /required/], [null, /required/], ['', /required/], ['   ', /required/],
  [0, /at least 0.01/], ['0', /at least 0.01/], ['0.00', /at least 0.01/],
  [-1, /greater than zero/], ['-0.01', /greater than zero/],
  [0.001, /2 decimal/], [1.005, /2 decimal/], ['1.2345', /2 decimal/], [0.009, /2 decimal/],
  ['abc', /must be a number/], [NaN, /valid number/], [Infinity, /valid number/], ['1e2', /must be a number/],
  [100000000, /99999999.99/],
];
const VALID: [unknown, number][] = [[0.01, 0.01], [1.25, 1.25], ['1.25', 1.25], [10, 10], [1.1, 1.1], [99999999.99, 99999999.99], ['0.50', 0.5]];

describe('Edit weight (POST /waste-collections/:id/collect - what the Edit screen calls)', () => {
  it.each(INVALID)('rejects %p and never touches the record', async (weight, message) => {
    const repo = repoWith();
    const error: any = await new CollectWasteUseCase(repo).execute('wc-1', weight as any, 'user').catch((e) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.message).toMatch(message);
    expect(repo.findById).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it.each(VALID)('accepts %p and stores exactly %p', async (weight, expected) => {
    const repo = repoWith();
    const saved: any = await new CollectWasteUseCase(repo).execute('wc-1', weight as any, 'user');
    expect(saved.weightKg).toBe(expected);
    expect(saved.status).toBe('Collected');
  });

  it('still refuses to edit a collection that is not Pending / Collected', async () => {
    const wc = record(); wc.status = 'Processed' as any;
    await expect(new CollectWasteUseCase(repoWith(wc)).execute('wc-1', 1.25, 'user')).rejects.toThrow(/cannot be modified/);
  });
});

describe('Edit weight (PUT /waste-collections/:id)', () => {
  it.each(INVALID.filter(([w]) => w !== undefined))('rejects %p', async (weight, message) => {
    const repo = repoWith();
    const error: any = await new UpdateWasteCollectionUseCase(repo).execute('wc-1', { weightKg: weight as any }, 'user').catch((e) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.message).toMatch(message);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it.each(VALID)('accepts %p', async (weight, expected) => {
    const saved: any = await new UpdateWasteCollectionUseCase(repoWith()).execute('wc-1', { weightKg: weight as any }, 'user');
    expect(saved.weightKg).toBe(expected);
  });

  it('leaves a request without a weight alone (e.g. notes only)', async () => {
    const saved: any = await new UpdateWasteCollectionUseCase(repoWith()).execute('wc-1', { notes: 'hello' }, 'user');
    expect(saved.weightKg).toBe(2);
    expect(saved.notes).toBe('hello');
  });
});
