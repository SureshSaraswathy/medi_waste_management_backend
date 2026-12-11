import { BadRequestException } from '@nestjs/common';
import {
  allocateEqually,
  allocateWeights,
  centsToKg,
  MAX_BULK_BARCODES,
  MAX_WEIGHT_CENTS,
  parseWeightToCents,
} from './bulk-weight.util';

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

describe('parseWeightToCents', () => {
  it.each([
    ['0.01', 1],
    ['1', 100],
    ['1.2', 120],
    ['1.25', 125],
    ['1.00', 100],
    ['10', 1000],
    ['99999999.99', MAX_WEIGHT_CENTS],
    [' 2.50 ', 250],
    [1.25, 125],
    [0.01, 1],
  ])('accepts %p', (input, cents) => {
    expect(parseWeightToCents(input)).toBe(cents);
  });

  it('accepts the existing column maximum exactly', () => {
    expect(MAX_WEIGHT_CENTS).toBe(9_999_999_999);
    expect(centsToKg(parseWeightToCents('99999999.99'))).toBe('99999999.99');
  });

  it.each([
    ['', /required/],
    ['   ', /required/],
    [null, /required/],
    [undefined, /required/],
    [{}, /required/],
    ['0', /at least 0.01/],
    ['0.00', /at least 0.01/],
    ['0.0', /at least 0.01/],
    ['-1', /greater than zero/],
    ['-0.01', /greater than zero/],
    ['0.001', /at most 2 decimal/],
    ['1.005', /at most 2 decimal/],
    ['1.2345', /at most 2 decimal/],
    ['100000000', /99999999.99/],
    ['100000000.50', /99999999.99/],
    ['abc', /must be a number/],
    ['1,25', /must be a number/],
    ['1e2', /must be a number/],
    ['.5', /must be a number/],
    ['1.', /must be a number/],
    ['+1', /must be a number/],
    ['1 2', /must be a number/],
    [NaN, /valid number/],
    [Infinity, /valid number/],
    [0.1 + 0.2, /at most 2 decimal/], // 0.30000000000000004: rejected, never rounded
  ])('rejects %p', (input, message) => {
    expect(() => parseWeightToCents(input)).toThrow(BadRequestException);
    expect(() => parseWeightToCents(input)).toThrow(message);
  });

  it('never rounds: a rejected value is not silently changed', () => {
    expect(() => parseWeightToCents('1.005')).toThrow();
    expect(() => parseWeightToCents('0.999')).toThrow();
  });

  it('puts a stable code on the error', () => {
    try {
      parseWeightToCents('x');
    } catch (e: any) {
      expect(e.getResponse()).toMatchObject({ structuredError: true, code: 'INVALID_WEIGHT' });
    }
  });
});

describe('centsToKg', () => {
  it.each([
    [1, '0.01'],
    [10, '0.10'],
    [100, '1.00'],
    [120, '1.20'],
    [9_999_999_999, '99999999.99'],
    [0, '0.00'],
  ])('%p -> %p', (cents, text) => expect(centsToKg(cents)).toBe(text));

  it.each([[-1], [1.5], [NaN]])('rejects %p', (cents) => expect(() => centsToKg(cents)).toThrow(RangeError));
});

describe('allocateEqually (integer cents)', () => {
  it('1.00 KG over 3 barcodes = 0.34 / 0.33 / 0.33', () => {
    expect(allocateEqually(100, 3)).toEqual([34, 33, 33]);
    expect(allocateWeights('1.00', 3).allocationsKg).toEqual(['0.34', '0.33', '0.33']);
  });

  it('1.20 KG over 3 barcodes = 0.40 each (no remainder)', () => {
    expect(allocateWeights('1.20', 3).allocationsKg).toEqual(['0.40', '0.40', '0.40']);
  });

  it('5.00 KG over 7 barcodes = three at 0.72 and four at 0.71', () => {
    const result = allocateWeights('5.00', 7);
    expect(result.allocationsKg).toEqual(['0.72', '0.72', '0.72', '0.71', '0.71', '0.71', '0.71']);
    expect(sum(result.allocationsCents)).toBe(500);
  });

  it('0.40 KG over 40 barcodes = 0.01 each', () => {
    const result = allocateWeights('0.40', 40);
    expect(result.allocationsKg).toHaveLength(40);
    expect(new Set(result.allocationsKg)).toEqual(new Set(['0.01']));
  });

  it('0.39 KG over 40 barcodes is rejected (below 0.01 each)', () => {
    expect(() => allocateWeights('0.39', 40)).toThrow(BadRequestException);
    expect(() => allocateWeights('0.39', 40)).toThrow(/at least 0.01 KG.*minimum total 0.40/);
    try {
      allocateWeights('0.39', 40);
    } catch (e: any) {
      expect(e.getResponse()).toMatchObject({ code: 'WEIGHT_TOO_SMALL_FOR_BARCODES', minimumTotalKg: '0.40' });
    }
  });

  it('gives the extra cents to the FIRST barcodes in scan order', () => {
    expect(allocateEqually(103, 5)).toEqual([21, 21, 21, 20, 20]);
    expect(allocateEqually(82, 40).slice(0, 4)).toEqual([3, 3, 2, 2]);
  });

  it('a single barcode receives the whole total', () => {
    expect(allocateEqually(1, 1)).toEqual([1]);
    expect(allocateEqually(MAX_WEIGHT_CENTS, 1)).toEqual([MAX_WEIGHT_CENTS]);
  });

  it('allows exactly the minimum total for the count', () => {
    expect(allocateEqually(7, 7)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(() => allocateEqually(6, 7)).toThrow(/too small/);
  });

  it('keeps the invariants for every total and count (exhaustive up to 20.00 KG / 40 barcodes)', () => {
    const failures: string[] = [];
    for (let count = 1; count <= MAX_BULK_BARCODES; count++) {
      for (let total = count; total <= 2000; total++) {
        const shares = allocateEqually(total, count);
        const exact = shares.length === count && sum(shares) === total; // exact sum
        const positive = Math.min(...shares) >= 1; // each >= 0.01
        const equal = Math.max(...shares) - Math.min(...shares) <= 1; // as equal as possible
        const ordered = shares.every((v, i) => i === 0 || shares[i - 1] >= v); // larger shares first
        if (!(exact && positive && equal && ordered)) failures.push(`${total}/${count}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('is exact at the column maximum', () => {
    for (const count of [1, 3, 7, 39, 40]) {
      expect(sum(allocateEqually(MAX_WEIGHT_CENTS, count))).toBe(MAX_WEIGHT_CENTS);
    }
  });

  it.each([[0], [-1], [41], [1.5], [NaN]])('rejects barcode count %p', (count) => {
    expect(() => allocateEqually(100, count)).toThrow(BadRequestException);
  });

  it.each([[0], [-5], [1.5], [MAX_WEIGHT_CENTS + 1], [NaN]])('rejects total %p', (total) => {
    expect(() => allocateEqually(total, 3)).toThrow(BadRequestException);
  });

  it('allocateWeights rejects bad typed totals before allocating', () => {
    expect(() => allocateWeights('1.005', 3)).toThrow(/2 decimal/);
    expect(() => allocateWeights('', 3)).toThrow(/required/);
    expect(() => allocateWeights('0', 3)).toThrow(/at least 0.01/);
    expect(() => allocateWeights('-3', 3)).toThrow(/greater than zero/);
  });
});
