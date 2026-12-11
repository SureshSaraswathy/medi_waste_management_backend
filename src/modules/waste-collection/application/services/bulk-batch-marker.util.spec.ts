import { BadRequestException } from '@nestjs/common';
import {
  assertNoReservedMarkerText,
  batchFieldsOf,
  buildBatchMarker,
  composeNotesWithMarker,
  generateBatchId,
  isValidBatchId,
  notesForUpdate,
  publicNotesOf,
  splitNotes,
} from './bulk-batch-marker.util';

const ID = '3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c11';
const MARKER = `[[BULK:${ID} TOTAL=1.00 COUNT=3]]`;

describe('batch id', () => {
  it('generates a valid, unique, lowercase v4 UUID', () => {
    const ids = new Set(Array.from({ length: 200 }, () => generateBatchId()));
    expect(ids.size).toBe(200);
    for (const id of ids) {
      expect(isValidBatchId(id)).toBe(true);
      expect(id).toBe(id.toLowerCase());
    }
  });

  it.each([['3F2B8C1E-5D4A-4B7E-9C1D-2A6F8E0B4C11'], ['not-a-uuid'], [''], ['3f2b8c1e5d4a4b7e9c1d2a6f8e0b4c11'], [`${ID}x`], [null], [42]])(
    'rejects %p',
    (value) => expect(isValidBatchId(value)).toBe(false),
  );
});

describe('buildBatchMarker', () => {
  it('builds the agreed format', () => {
    expect(buildBatchMarker({ batchId: ID, totalCents: 100, count: 3 })).toBe(MARKER);
    expect(buildBatchMarker({ batchId: ID, totalCents: 120, count: 3 })).toBe(`[[BULK:${ID} TOTAL=1.20 COUNT=3]]`);
    expect(buildBatchMarker({ batchId: ID, totalCents: 9_999_999_999, count: 40 })).toBe(`[[BULK:${ID} TOTAL=99999999.99 COUNT=40]]`);
  });

  it.each([
    [{ batchId: 'nope', totalCents: 100, count: 3 }],
    [{ batchId: ID.toUpperCase(), totalCents: 100, count: 3 }],
    [{ batchId: ID, totalCents: 100.5, count: 3 }],
    [{ batchId: ID, totalCents: 0, count: 3 }],
    [{ batchId: ID, totalCents: 2, count: 3 }], // less than 0.01 each
    [{ batchId: ID, totalCents: 100, count: 0 }],
    [{ batchId: ID, totalCents: 100, count: 41 }],
    [{ batchId: ID, totalCents: 10_000_000_000, count: 3 }],
  ])('rejects %p', (input) => expect(() => buildBatchMarker(input)).toThrow(BadRequestException));
});

describe('composeNotesWithMarker / splitNotes', () => {
  it('stores only the marker when there are no user notes', () => {
    expect(composeNotesWithMarker(null, MARKER)).toBe(MARKER);
    expect(composeNotesWithMarker('', MARKER)).toBe(MARKER);
    expect(composeNotesWithMarker(undefined, MARKER)).toBe(MARKER);
  });

  it('puts the marker on its own last line after the user notes', () => {
    expect(composeNotesWithMarker('Left at gate', MARKER)).toBe(`Left at gate\n${MARKER}`);
  });

  it('round-trips user notes unchanged, including line breaks and trailing newlines', () => {
    for (const user of ['Left at gate', 'line one\nline two', 'ends with newline\n', '  padded  ', 'unicode नमस्ते ✓']) {
      const stored = composeNotesWithMarker(user, MARKER);
      expect(splitNotes(stored)).toEqual({
        userNotes: user,
        marker: { batchId: ID, totalCents: 100, totalKg: '1.00', count: 3 },
        malformed: false,
      });
    }
  });

  it('parses a marker-only value (no user notes)', () => {
    expect(splitNotes(MARKER)).toEqual({
      userNotes: null,
      marker: { batchId: ID, totalCents: 100, totalKg: '1.00', count: 3 },
      malformed: false,
    });
  });

  it('tolerates Windows line breaks and trailing whitespace after the marker', () => {
    expect(splitNotes(`abc\r\n${MARKER}  \r\n`)).toMatchObject({ userNotes: 'abc', malformed: false, marker: { count: 3 } });
  });

  it('leaves ordinary notes alone', () => {
    expect(splitNotes('just a note')).toEqual({ userNotes: 'just a note', marker: null, malformed: false });
    expect(splitNotes('bulk: lower case is not the token')).toMatchObject({ malformed: false, marker: null });
    expect(splitNotes(null)).toEqual({ userNotes: null, marker: null, malformed: false });
    expect(splitNotes(undefined)).toEqual({ userNotes: null, marker: null, malformed: false });
    expect(splitNotes('')).toEqual({ userNotes: null, marker: null, malformed: false });
  });

  it.each([
    ['invalid uuid', '[[BULK:1234 TOTAL=1.00 COUNT=3]]'],
    ['upper-case uuid', `[[BULK:${ID.toUpperCase()} TOTAL=1.00 COUNT=3]]`],
    ['uuid with a bad version digit', '[[BULK:3f2b8c1e-5d4a-0b7e-9c1d-2a6f8e0b4c11 TOTAL=1.00 COUNT=3]]'],
    ['missing total', `[[BULK:${ID} COUNT=3]]`],
    ['three-decimal total', `[[BULK:${ID} TOTAL=1.005 COUNT=3]]`],
    ['one-decimal total', `[[BULK:${ID} TOTAL=1.0 COUNT=3]]`],
    ['count zero', `[[BULK:${ID} TOTAL=1.00 COUNT=0]]`],
    ['count above the limit', `[[BULK:${ID} TOTAL=1.00 COUNT=41]]`],
    ['total below 0.01 per barcode', `[[BULK:${ID} TOTAL=0.02 COUNT=3]]`],
    ['missing closing brackets', `[[BULK:${ID} TOTAL=1.00 COUNT=3`],
    ['single brackets', `[BULK:${ID} TOTAL=1.00 COUNT=3]`],
    ['extra field', `[[BULK:${ID} TOTAL=1.00 COUNT=3 X=1]]`],
    ['marker not at the end', `${MARKER}\nuser text after it`],
    ['marker mid-line', `text ${MARKER} more`],
  ])('reports %s as malformed (and returns the original text)', (_name, stored) => {
    const result = splitNotes(stored);
    expect(result.malformed).toBe(true);
    expect(result.marker).toBeNull();
    expect(result.userNotes).toBe(stored);
  });

  it('reports two markers as malformed (a second, forged one cannot hide behind a real one)', () => {
    const forged = `[[BULK:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa TOTAL=9.00 COUNT=3]]\n${MARKER}`;
    expect(splitNotes(forged)).toMatchObject({ malformed: true, marker: null, userNotes: forged });
  });

  it('refuses to compose user notes that contain the token', () => {
    expect(() => composeNotesWithMarker(`sneaky BULK:${ID}`, MARKER)).toThrow(BadRequestException);
  });
});

describe('assertNoReservedMarkerText (forged marker attempts)', () => {
  it.each([
    [`[[BULK:${ID} TOTAL=1.00 COUNT=3]]`],
    ['BULK:'],
    ['prefix BULK:123 suffix'],
    ['line one\n[[BULK:abc TOTAL=1.00 COUNT=1]]'],
  ])('rejects %p', (notes) => {
    expect(() => assertNoReservedMarkerText(notes)).toThrow(BadRequestException);
    try {
      assertNoReservedMarkerText(notes);
    } catch (e: any) {
      expect(e.getResponse()).toMatchObject({ structuredError: true, code: 'RESERVED_NOTES_TEXT' });
    }
  });

  it.each([[null], [undefined], [''], ['normal note'], ['a bulk delivery'], ['bulk: lower case'], ['BULK without a colon']])('allows %p', (notes) => {
    expect(() => assertNoReservedMarkerText(notes)).not.toThrow();
  });
});

describe('publicNotesOf (what an API may show)', () => {
  it('returns only the user text and never the marker', () => {
    expect(publicNotesOf(composeNotesWithMarker('left at gate', MARKER))).toBe('left at gate');
    expect(publicNotesOf(MARKER)).toBeNull();
    expect(publicNotesOf(null)).toBeNull();
    expect(publicNotesOf(undefined)).toBeNull();
    expect(publicNotesOf('plain note')).toBe('plain note');
    expect(publicNotesOf('bulk: lower case is fine')).toBe('bulk: lower case is fine');
  });

  it.each([
    [`text [[BULK:${ID} TOTAL=1.00 COUNT=3]] more`],
    [`${MARKER}
user text after it`],
    ['[[BULK:1234 TOTAL=1.00 COUNT=3]]'],
    [`a
[[BULK:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa TOTAL=9.00 COUNT=3]]
${MARKER}`],
    ['BULK:oops'],
  ])('redacts damaged marker text instead of echoing it: %p', (stored) => {
    const shown = publicNotesOf(stored);
    expect(shown === null || (!shown.includes('BULK:') && !shown.includes('[['))).toBe(true);
  });
});

describe('batchFieldsOf (derived read-only fields)', () => {
  it('derives id, ORIGINAL total and ORIGINAL count from a valid marker', () => {
    expect(batchFieldsOf(composeNotesWithMarker('x', buildBatchMarker({ batchId: ID, totalCents: 120, count: 3 })))).toEqual({ batchId: ID, batchTotal: 1.2, batchCount: 3 });
    expect(batchFieldsOf(MARKER)).toEqual({ batchId: ID, batchTotal: 1, batchCount: 3 });
  });
  it('is null for a non-batch record and for a damaged marker', () => {
    expect(batchFieldsOf(null)).toBeNull();
    expect(batchFieldsOf('plain')).toBeNull();
    expect(batchFieldsOf(`text ${MARKER} more`)).toBeNull();
  });
});

describe('notesForUpdate (marker survives every edit)', () => {
  const stored = composeNotesWithMarker('old note', MARKER);

  it('replaces the user text and keeps the original marker (same id, original total and count)', () => {
    const next = notesForUpdate(stored, 'new note');
    expect(next).toBe(`new note
${MARKER}`);
    expect(splitNotes(next)).toMatchObject({ userNotes: 'new note', marker: { batchId: ID, totalKg: '1.00', count: 3 }, malformed: false });
  });
  it.each([[null], ['']])('keeps the marker when the user clears the text (%p)', (cleared) => {
    expect(notesForUpdate(stored, cleared as any)).toBe(MARKER);
  });
  it('keeps a marker-only record intact', () => {
    expect(notesForUpdate(MARKER, 'added')).toBe(`added
${MARKER}`);
  });
  it('a non-batch record behaves exactly as before (the incoming value is stored unchanged)', () => {
    expect(notesForUpdate('old', 'new')).toBe('new');
    expect(notesForUpdate(null, 'new')).toBe('new');
    expect(notesForUpdate('old', null)).toBeNull();
    expect(notesForUpdate(null, '')).toBe('');
  });
  it.each([
    [`BULK:${ID}`], [MARKER], ['x BULK:'], [`[[BULK:${ID} TOTAL=999.00 COUNT=1]]`],
  ])('refuses forged or replacement marker text %p with a 400', (incoming) => {
    expect(() => notesForUpdate(stored, incoming)).toThrow(BadRequestException);
    expect(() => notesForUpdate('plain', incoming)).toThrow(BadRequestException);
  });
  it('cannot be tricked into changing the stored total or count', () => {
    const next = notesForUpdate(stored, 'edit')!;
    expect(splitNotes(next).marker).toMatchObject({ totalCents: 100, count: 3 });
  });
});
