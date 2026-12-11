import { randomUUID } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { centsToKg, MAX_BULK_BARCODES, MAX_WEIGHT_CENTS, MIN_ALLOCATION_CENTS } from './bulk-weight.util';

/**
 * Bulk Waste Collection - system-managed batch marker kept in waste_collections.notes (no schema change).
 *
 *   <optional user notes>
 *   [[BULK:<uuid> TOTAL=1.00 COUNT=3]]
 *
 * The marker is always the LAST line. This file only builds and parses it (pure functions, no database). It is NOT a
 * relational batch header: nothing in the database enforces it.
 */

export const BATCH_MARKER_TOKEN = 'BULK:';
export const BATCH_MARKER_ERROR = { RESERVED_TEXT: 'RESERVED_NOTES_TEXT', INVALID: 'INVALID_BATCH_MARKER' } as const;

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const UUID_REGEX = new RegExp(`^${UUID_PATTERN}$`);
/** The marker must be the very end of the stored text (trailing whitespace tolerated), optionally preceded by one line break. */
const TRAILING_MARKER = new RegExp(`(?:\\r?\\n)?\\[\\[BULK:(${UUID_PATTERN}) TOTAL=(\\d{1,8})\\.(\\d{2}) COUNT=(\\d{1,2})\\]\\]\\s*$`);

export interface BatchMarker {
  batchId: string;
  totalCents: number;
  totalKg: string;
  count: number;
}

export interface SplitNotes {
  /** The user's own text, exactly as typed (null when there is none). */
  userNotes: string | null;
  marker: BatchMarker | null;
  /** True when the text contains "BULK:" but does not hold one valid marker at the very end (tampered or damaged). */
  malformed: boolean;
}

/** A new batch id. Generated synchronously; the caller creates it inside the save transaction. */
export function generateBatchId(): string {
  return randomUUID();
}

export function isValidBatchId(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/** Text a user is allowed to put in notes: it must not contain the reserved token (stops forged or edited markers). */
export function assertNoReservedMarkerText(userNotes: string | null | undefined): void {
  if (typeof userNotes === 'string' && userNotes.includes(BATCH_MARKER_TOKEN)) {
    throw new BadRequestException({
      structuredError: true,
      success: false,
      code: BATCH_MARKER_ERROR.RESERVED_TEXT,
      message: `Notes cannot contain "${BATCH_MARKER_TOKEN}" - it is reserved for system use.`,
    });
  }
}

function markerSemanticsValid(totalCents: number, count: number): boolean {
  return (
    Number.isInteger(count) &&
    count >= 1 &&
    count <= MAX_BULK_BARCODES &&
    totalCents >= count * MIN_ALLOCATION_CENTS &&
    totalCents <= MAX_WEIGHT_CENTS
  );
}

/** "[[BULK:<uuid> TOTAL=1.00 COUNT=3]]" */
export function buildBatchMarker(input: { batchId: string; totalCents: number; count: number }): string {
  const { batchId, totalCents, count } = input;
  if (!isValidBatchId(batchId)) {
    throw new BadRequestException({
      structuredError: true,
      success: false,
      code: BATCH_MARKER_ERROR.INVALID,
      message: 'Batch id must be a lowercase UUID.',
    });
  }
  if (!Number.isInteger(totalCents) || !markerSemanticsValid(totalCents, count)) {
    throw new BadRequestException({
      structuredError: true,
      success: false,
      code: BATCH_MARKER_ERROR.INVALID,
      message: 'Batch total and barcode count are not valid for a batch marker.',
    });
  }
  return `[[${BATCH_MARKER_TOKEN}${batchId} TOTAL=${centsToKg(totalCents)} COUNT=${count}]]`;
}

/** Stored notes value: the user's text unchanged, then the marker on its own last line. Rejects user text containing "BULK:". */
export function composeNotesWithMarker(userNotes: string | null | undefined, marker: string): string {
  assertNoReservedMarkerText(userNotes);
  return userNotes ? `${userNotes}\n${marker}` : marker;
}

/** Separate the user's text from the system marker. Never throws: damaged data is reported through `malformed`. */
export function splitNotes(stored: string | null | undefined): SplitNotes {
  if (stored === null || stored === undefined || stored === '') {
    return { userNotes: null, marker: null, malformed: false };
  }
  const match = TRAILING_MARKER.exec(stored);
  if (!match) {
    return { userNotes: stored, marker: null, malformed: stored.includes(BATCH_MARKER_TOKEN) };
  }
  const user = stored.slice(0, match.index);
  const totalCents = Number(match[2]) * 100 + Number(match[3]);
  const count = Number(match[4]);
  if (user.includes(BATCH_MARKER_TOKEN) || !markerSemanticsValid(totalCents, count)) {
    return { userNotes: stored, marker: null, malformed: true };
  }
  return {
    userNotes: user === '' ? null : user,
    marker: { batchId: match[1], totalCents, totalKg: centsToKg(totalCents), count },
    malformed: false,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Protection of the marker in every API (Phase 3.1). The raw marker is NEVER returned; clients get derived read-only fields.
// ---------------------------------------------------------------------------------------------------------------------

/** What an API may show as "notes": the user's own text only. Damaged markers (text containing "BULK:") are redacted, never echoed. */
export function publicNotesOf(stored: string | null | undefined): string | null {
  const split = splitNotes(stored);
  if (!split.malformed) return split.userNotes;
  const redacted = (split.userNotes ?? '').replace(/\[\[BULK:[^\]]*\]{0,2}/g, '').split(BATCH_MARKER_TOKEN).join('').trim();
  return redacted === '' ? null : redacted;
}

export interface BatchFields {
  batchId: string;
  /** The ORIGINAL batch total in KG (unchanged by later weight edits). */
  batchTotal: number;
  /** The ORIGINAL number of barcodes in the batch. */
  batchCount: number;
}

/** Read-only fields derived from a valid marker; null for a record that is not part of a batch. */
export function batchFieldsOf(stored: string | null | undefined): BatchFields | null {
  const { marker } = splitNotes(stored);
  return marker ? { batchId: marker.batchId, batchTotal: Number(marker.totalKg), batchCount: marker.count } : null;
}

/**
 * The value to store when a client edits notes. The incoming text is treated as USER text only:
 *   - text containing "BULK:" is refused (400), so a marker can never be forged, replaced or removed through an edit;
 *   - a record that belongs to a batch keeps its ORIGINAL marker (same id, original total, original count), re-appended on its
 *     own last line, even when the user text is cleared;
 *   - a record that is not part of a batch behaves exactly as before.
 */
export function notesForUpdate(storedNotes: string | null | undefined, incomingUserNotes: string | null): string | null {
  assertNoReservedMarkerText(incomingUserNotes);
  const { marker } = splitNotes(storedNotes);
  if (!marker) return incomingUserNotes;
  const original = buildBatchMarker({ batchId: marker.batchId, totalCents: marker.totalCents, count: marker.count });
  return composeNotesWithMarker(incomingUserNotes, original);
}
