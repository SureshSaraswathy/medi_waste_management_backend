/**
 * Calendar-date helpers for the dashboard.
 *
 * A PostgreSQL `date` is a CALENDAR DATE (no time, no zone). TypeORM's postgres driver hydrates a `date` column to a
 * `YYYY-MM-DD` STRING, never to a JavaScript Date, so code must not call Date methods on it. A `timestamp` value (or any
 * hand-built value) can arrive as a Date or as an ISO string, which is an INSTANT.
 *
 * Rules (pure, no dependence on the server time zone):
 *   - `YYYY-MM-DD`                  -> that calendar date, validated, never converted through any time zone
 *   - ISO date-time string          -> the calendar date written in the string itself (its own offset is kept, not converted)
 *   - JavaScript Date               -> its UTC calendar date (exactly what `toISOString().split('T')[0]` always returned)
 *   - null / undefined / ''         -> null (no value)
 *   - invalid Date, impossible date (2026-02-30), other types -> null (the caller decides how to show it)
 */

export interface CalendarDate {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
}

const ISO_DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/;

const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();

const isValid = (c: CalendarDate): boolean => c.month >= 1 && c.month <= 12 && c.day >= 1 && c.day <= daysInMonth(c.year, c.month);

/** The calendar date carried by a database / JSON value, or null when there is none or it is not a valid date. */
export function toCalendarDate(value: unknown): CalendarDate | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return { year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate() };
  }
  if (typeof value === 'string') {
    const m = ISO_DATE_PREFIX.exec(value.trim());
    if (!m) return null;
    const c = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
    return isValid(c) ? c : null;
  }
  return null;
}

const pad = (n: number, width: number): string => String(n).padStart(width, '0');

/** `YYYY-MM-DD` for a date-like value, or null (see the rules above). */
export function formatCalendarDate(value: unknown): string | null {
  const c = toCalendarDate(value);
  return c ? `${pad(c.year, 4)}-${pad(c.month, 2)}-${pad(c.day, 2)}` : null;
}

/** The calendar date of "now" in the SERVER's local time (a due date is compared with the local calendar day). */
export function localCalendarDate(now: Date = new Date()): CalendarDate {
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
}

/** A Date at 00:00:00 UTC of a calendar date (an unambiguous instant for JSON output and sorting). */
export function calendarDateToUtcDate(c: CalendarDate): Date {
  return new Date(Date.UTC(c.year, c.month - 1, c.day));
}

/** Whole calendar days from `from` to `to` (negative when `to` is earlier). DST- and zone-independent. */
export function calendarDaysBetween(from: CalendarDate, to: CalendarDate): number {
  return Math.round((calendarDateToUtcDate(to).getTime() - calendarDateToUtcDate(from).getTime()) / 86400000);
}
