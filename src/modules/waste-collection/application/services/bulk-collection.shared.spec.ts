import { BadRequestException } from '@nestjs/common';
import { assertBatchId, batchLikePattern, batchReference, parseCollectionDate, summarizeBatch } from './bulk-collection.shared';

const ID = '3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c11';

describe('parseCollectionDate', () => {
  it('accepts a real YYYY-MM-DD date and builds it from LOCAL parts (no time-zone shift)', () => {
    const { text, date } = parseCollectionDate('2026-12-09');
    expect(text).toBe('2026-12-09');
    expect([date.getFullYear(), date.getMonth() + 1, date.getDate()]).toEqual([2026, 12, 9]);
  });
  it('accepts a leap day only in a leap year', () => {
    expect(() => parseCollectionDate('2028-02-29')).not.toThrow();
    expect(() => parseCollectionDate('2027-02-29')).toThrow(BadRequestException);
  });
  it.each([[''], ['2026-1-1'], ['2026-12-09T00:00:00Z'], ['09-12-2026'], ['2026-00-10'], ['2026-04-31'], [null], [20261209]])('rejects %p', (v) => {
    expect(() => parseCollectionDate(v)).toThrow(BadRequestException);
  });
});

describe('batch helpers', () => {
  it('builds the readable reference from the date and the first 6 characters of the id', () => {
    expect(batchReference(ID, '2026-12-09')).toBe('BWC-20261209-3F2B8C');
  });
  it('builds a LIKE pattern for the marker prefix', () => {
    expect(batchLikePattern(ID)).toBe(`%[[BULK:${ID} %`);
  });
  it('validates the batch id', () => {
    expect(assertBatchId(ID)).toBe(ID);
    for (const bad of ['', 'x', ID.toUpperCase(), `${ID}%`, "' OR 1=1 --", undefined, 7]) expect(() => assertBatchId(bad)).toThrow(BadRequestException);
  });
  it('summarizeBatch returns null when no row carries the marker', () => {
    expect(summarizeBatch(ID, [{ notes: 'plain' }])).toBeNull();
    expect(summarizeBatch(ID, [])).toBeNull();
  });
});
