import { BadRequestException } from '@nestjs/common';
import {
  BAG_ERROR,
  BAG_LOCK_TIMEOUT_MS,
  BAG_STATEMENT_TIMEOUT_MS,
  conflictRole,
  duplicateConflict,
  mapGenerationDbError,
  MAX_BAG_RANGE,
  MAX_SEQUENCE_NUMBER,
  buildBagRange,
  describeDuplicates,
  parseBarcodeInput,
  toBarcodeValue,
} from './bag-range.util';

describe('Generate Bag range rules', () => {
  it('pads to the same 13-digit value Generate Labels stores', () => {
    expect(toBarcodeValue(1)).toBe('0000000000001');
    expect(toBarcodeValue(123456)).toBe('0000000123456');
  });

  it('accepts padded and unpadded input and trims scanner whitespace', () => {
    expect(parseBarcodeInput('0000000000042', 'Start')).toBe(42);
    expect(parseBarcodeInput('42', 'Start')).toBe(42);
    expect(parseBarcodeInput(' 42\r\n', 'Start')).toBe(42);
  });

  it.each([
    ['', /required/],
    ['   ', /required/],
    ['12a4', /digits only/],
    ['-5', /digits only/],
    ['1.5', /digits only/],
    ['12345678901234', /longer than 13/],
    ['0', /greater than zero/],
    ['0000000000000', /greater than zero/],
    [String(MAX_SEQUENCE_NUMBER + 1), /too large/],
  ])('rejects %p', (input, message) => {
    expect(() => parseBarcodeInput(input, 'Start')).toThrow(BadRequestException);
    expect(() => parseBarcodeInput(input, 'Start')).toThrow(message);
  });

  it('accepts the largest sequence the integer column can hold', () => {
    expect(parseBarcodeInput(String(MAX_SEQUENCE_NUMBER), 'End')).toBe(MAX_SEQUENCE_NUMBER);
  });

  it('builds an inclusive range', () => {
    expect(buildBagRange('10', '10')).toEqual({ startSequence: 10, endSequence: 10, count: 1 });
    expect(buildBagRange('0000000000010', '0000000000019')).toEqual({ startSequence: 10, endSequence: 19, count: 10 });
  });

  it('rejects an end below the start', () => {
    expect(() => buildBagRange('20', '19')).toThrow(/greater than or equal/);
  });

  it(`allows exactly ${MAX_BAG_RANGE} and rejects more`, () => {
    expect(buildBagRange('1', String(MAX_BAG_RANGE)).count).toBe(MAX_BAG_RANGE);
    expect(() => buildBagRange('1', String(MAX_BAG_RANGE + 1))).toThrow(/maximum of 100/);
  });

  const dup = (n: number, role: 'START' | 'END' | 'INTERMEDIATE' = 'INTERMEDIATE') => ({
    barcodeValue: toBarcodeValue(n), sequenceNumber: n, role, isDeleted: false, status: 'Active', companyId: 'c', hcfCode: 'h',
  });

  it('names the duplicate barcodes in the message', () => {
    expect(describeDuplicates([dup(5)], 1)).toContain('0000000000005');
    expect(describeDuplicates([1, 2, 3, 4, 5, 6].map((n) => dup(n)), 9)).toContain('and 4 more');
    expect(describeDuplicates([dup(5)], 1)).toContain('Nothing was saved');
  });

  it('classifies a conflict as the start, the end or inside the range', () => {
    const range = { startSequence: 100, endSequence: 110, count: 11 };
    expect(conflictRole(100, range)).toBe('START');
    expect(conflictRole(110, range)).toBe('END');
    expect(conflictRole(105, range)).toBe('INTERMEDIATE');
    expect(conflictRole(5, { startSequence: 5, endSequence: 5, count: 1 })).toBe('START');
  });

  it('says which barcode stopped generation and where it sits', () => {
    expect(describeDuplicates([dup(100, 'START')], 1)).toContain('(the start barcode) already exists');
    expect(describeDuplicates([dup(110, 'END')], 1)).toContain('(the end barcode) already exists');
    expect(describeDuplicates([dup(105)], 1)).toContain('(inside the range) already exists');
    expect(describeDuplicates([dup(105)], 1, true)).toContain('created by another user a moment ago');
  });

  it('builds a 409 BARCODE_ALREADY_EXISTS body with the exact conflicts', () => {
    const e = duplicateConflict([dup(105), dup(106)], 2);
    expect(e.getStatus()).toBe(409);
    const body: any = e.getResponse();
    expect(body.code).toBe(BAG_ERROR.ALREADY_EXISTS);
    expect(body.duplicateCount).toBe(2);
    expect(body.firstConflict.barcodeValue).toBe('0000000000105');
    expect(body.duplicates).toHaveLength(2);
  });

  it('uses the approved timeouts', () => {
    expect(BAG_LOCK_TIMEOUT_MS).toBe(3000);
    expect(BAG_STATEMENT_TIMEOUT_MS).toBe(15000);
  });

  describe('database error mapping', () => {
    it('lock timeout (55P03) -> 409 GENERATION_IN_PROGRESS', () => {
      const e: any = mapGenerationDbError({ code: '55P03' });
      expect(e.getStatus()).toBe(409);
      expect(e.getResponse().code).toBe('GENERATION_IN_PROGRESS');
      expect(e.getResponse().retryAfterSeconds).toBe(3);
    });
    it('unique violation (23505) -> 409 BARCODE_CONFLICT', () => {
      const e: any = mapGenerationDbError({ code: '23505' });
      expect(e.getStatus()).toBe(409);
      expect(e.getResponse().code).toBe('BARCODE_CONFLICT');
    });
    it('statement timeout (57014) -> 503 GENERATION_TIMEOUT', () => {
      const e: any = mapGenerationDbError({ code: '57014' });
      expect(e.getStatus()).toBe(503);
      expect(e.getResponse().code).toBe('GENERATION_TIMEOUT');
    });
    it('deadlock / serialization -> 409 GENERATION_RETRY', () => {
      expect((mapGenerationDbError({ code: '40P01' }) as any).getResponse().code).toBe('GENERATION_RETRY');
      expect((mapGenerationDbError({ code: '40001' }) as any).getResponse().code).toBe('GENERATION_RETRY');
    });
    it('anything else is not mapped (stays a 500)', () => {
      expect(mapGenerationDbError({ code: '08006' })).toBeNull();
      expect(mapGenerationDbError(new Error('x'))).toBeNull();
    });
  });
});
