import { BadRequestException } from '@nestjs/common';

/**
 * Bulk Waste Collection - weight rules (pure functions, integer arithmetic only, no floating point, no database).
 *
 * Weights are KG with at most 2 decimal places, matching the existing numeric(10,2) columns. Internally every weight is an
 * integer number of "cents of a KG" (0.01 KG), so allocation can never lose or invent a unit.
 */

/** One unit is 0.01 KG. */
export const MIN_ALLOCATION_CENTS = 1;
/** Largest barcodes in one bulk batch (customer requirement). */
export const MAX_BULK_BARCODES = 40;
/** numeric(10,2): 8 integer digits + 2 decimals => 99,999,999.99 KG. */
export const MAX_WEIGHT_CENTS = 9_999_999_999;

export const BULK_WEIGHT_ERROR = {
  INVALID: 'INVALID_WEIGHT',
  TOO_SMALL: 'WEIGHT_TOO_SMALL_FOR_BARCODES',
  BAD_COUNT: 'INVALID_BARCODE_COUNT',
} as const;

const WEIGHT_PATTERN = /^\d{1,8}(\.\d{1,2})?$/;

function invalidWeight(message: string): BadRequestException {
  return new BadRequestException({ structuredError: true, success: false, code: BULK_WEIGHT_ERROR.INVALID, message });
}

/**
 * Parse a weight typed or sent by a client into integer cents.
 * Accepts only plain positive decimals such as "0.01", "1.25", "99999999.99" with at most 2 decimal places.
 * NEVER rounds: "1.005", "1e2", "-1", "0", "", "abc", "1,25", ".5", "1." and anything above the column maximum are rejected.
 * Numbers are accepted for convenience but go through their exact string form, so 0.1 + 0.2 is rejected, not rounded.
 */
export function parseWeightToCents(input: unknown): number {
  if (typeof input === 'number' && !Number.isFinite(input)) {
    throw invalidWeight('Weight must be a valid number.');
  }
  if (input === null || input === undefined || (typeof input !== 'string' && typeof input !== 'number')) {
    throw invalidWeight('Weight is required.');
  }
  const text = String(input).trim();
  if (text === '') {
    throw invalidWeight('Weight is required.');
  }
  if (!WEIGHT_PATTERN.test(text)) {
    if (/^-/.test(text)) throw invalidWeight('Weight must be greater than zero.');
    if (/^\d+\.\d{3,}$/.test(text)) throw invalidWeight('Weight can have at most 2 decimal places.');
    if (/^\d{9,}(\.\d{1,2})?$/.test(text)) throw invalidWeight('Weight cannot be more than 99999999.99 KG.');
    throw invalidWeight('Weight must be a number such as 1.25 (digits and an optional decimal point, at most 2 decimals).');
  }
  const [whole, fraction = ''] = text.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (cents < MIN_ALLOCATION_CENTS) {
    throw invalidWeight('Weight must be at least 0.01 KG.');
  }
  if (cents > MAX_WEIGHT_CENTS) {
    throw invalidWeight('Weight cannot be more than 99999999.99 KG.');
  }
  return cents;
}

/** Integer cents -> "12.34" (always 2 decimals, no floating point). */
export function centsToKg(cents: number): string {
  if (!Number.isInteger(cents) || cents < 0) {
    throw new RangeError(`cents must be a non-negative integer, got ${cents}`);
  }
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

/**
 * Equal allocation in integer cents.
 *   base = floor(total / count); remainder = total % count
 *   the FIRST `remainder` barcodes (scan order) get base + 1 cent, the others get base.
 * Rejects when any share would be below 0.01 KG. The shares always add up to exactly `totalCents`.
 */
export function allocateEqually(totalCents: number, barcodeCount: number): number[] {
  if (!Number.isInteger(barcodeCount) || barcodeCount < 1) {
    throw new BadRequestException({
      structuredError: true,
      success: false,
      code: BULK_WEIGHT_ERROR.BAD_COUNT,
      message: 'At least one barcode is required.',
    });
  }
  if (barcodeCount > MAX_BULK_BARCODES) {
    throw new BadRequestException({
      structuredError: true,
      success: false,
      code: BULK_WEIGHT_ERROR.BAD_COUNT,
      message: `A batch can contain at most ${MAX_BULK_BARCODES} barcodes (received ${barcodeCount}).`,
    });
  }
  if (!Number.isInteger(totalCents) || totalCents < MIN_ALLOCATION_CENTS || totalCents > MAX_WEIGHT_CENTS) {
    throw invalidWeight('Total weight is not a valid amount.');
  }
  const base = Math.floor(totalCents / barcodeCount);
  const remainder = totalCents % barcodeCount;
  if (base < MIN_ALLOCATION_CENTS) {
    throw new BadRequestException({
      structuredError: true,
      success: false,
      code: BULK_WEIGHT_ERROR.TOO_SMALL,
      message: `Total weight ${centsToKg(totalCents)} KG is too small for ${barcodeCount} barcodes: each barcode needs at least 0.01 KG (minimum total ${centsToKg(
        barcodeCount * MIN_ALLOCATION_CENTS,
      )} KG).`,
      minimumTotalKg: centsToKg(barcodeCount * MIN_ALLOCATION_CENTS),
    });
  }
  return Array.from({ length: barcodeCount }, (_, index) => (index < remainder ? base + 1 : base));
}

export interface BulkAllocation {
  totalCents: number;
  totalKg: string;
  allocationsCents: number[];
  /** Same order as the scanned barcodes, 2 decimals each. */
  allocationsKg: string[];
}

/** Validate a typed total and split it across `barcodeCount` barcodes. */
export function allocateWeights(totalInput: unknown, barcodeCount: number): BulkAllocation {
  const totalCents = parseWeightToCents(totalInput);
  const allocationsCents = allocateEqually(totalCents, barcodeCount);
  return {
    totalCents,
    totalKg: centsToKg(totalCents),
    allocationsCents,
    allocationsKg: allocationsCents.map(centsToKg),
  };
}
