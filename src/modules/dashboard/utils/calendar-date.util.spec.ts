import {
  calendarDateToUtcDate, calendarDaysBetween, formatCalendarDate, localCalendarDate, toCalendarDate,
} from './calendar-date.util';

// These tests do not depend on the machine time zone: the zone block below switches process.env.TZ inside the test process.
describe('dashboard calendar dates: PostgreSQL date vs timestamp', () => {
  describe('formatCalendarDate', () => {
    it('keeps a PostgreSQL date string (what TypeORM returns for a `date` column) exactly, without any time-zone conversion', () => {
      expect(formatCalendarDate('2026-11-29')).toBe('2026-11-29');
      expect(formatCalendarDate('2026-01-01')).toBe('2026-01-01');
      expect(formatCalendarDate('2026-12-31')).toBe('2026-12-31');
      expect(formatCalendarDate('  2026-11-29  ')).toBe('2026-11-29');
    });

    it('formats a JavaScript Date (timestamp) by its UTC calendar date, as toISOString().split("T")[0] always did', () => {
      expect(formatCalendarDate(new Date('2026-11-29T10:15:30.000Z'))).toBe('2026-11-29');
      expect(formatCalendarDate(new Date(Date.UTC(2026, 10, 29, 12, 0, 0)))).toBe('2026-11-29');
    });

    it('does not shift the calendar day for instants right at / around midnight UTC', () => {
      expect(formatCalendarDate(new Date('2026-11-29T00:00:00.000Z'))).toBe('2026-11-29'); // first instant of the day
      expect(formatCalendarDate(new Date('2026-11-29T00:00:00.001Z'))).toBe('2026-11-29');
      expect(formatCalendarDate(new Date('2026-11-29T23:59:59.999Z'))).toBe('2026-11-29'); // last instant of the day
      expect(formatCalendarDate(new Date('2026-11-30T00:00:00.000Z'))).toBe('2026-11-30');
      expect(formatCalendarDate(new Date('2026-11-28T23:59:59.999Z'))).toBe('2026-11-28');
      expect(formatCalendarDate('2026-11-29T00:00:00.000Z')).toBe('2026-11-29');
      expect(formatCalendarDate('2026-11-29T23:59:59.999Z')).toBe('2026-11-29');
    });

    it('takes the date written in an ISO string with an offset, without converting it to UTC or local time', () => {
      expect(formatCalendarDate('2026-11-29T23:30:00-05:00')).toBe('2026-11-29');
      expect(formatCalendarDate('2026-11-29T00:30:00+05:30')).toBe('2026-11-29');
      expect(formatCalendarDate('2026-11-29 08:00:00')).toBe('2026-11-29');
    });

    it('accepts real leap days and year boundaries', () => {
      expect(formatCalendarDate('2028-02-29')).toBe('2028-02-29');
      expect(formatCalendarDate(new Date('2024-02-29T23:59:59.999Z'))).toBe('2024-02-29');
      expect(formatCalendarDate(new Date('2026-12-31T23:59:59.999Z'))).toBe('2026-12-31');
      expect(formatCalendarDate(new Date('2027-01-01T00:00:00.000Z'))).toBe('2027-01-01');
    });

    it('returns null for no value (null, undefined, empty string)', () => {
      expect(formatCalendarDate(null)).toBeNull();
      expect(formatCalendarDate(undefined)).toBeNull();
      expect(formatCalendarDate('')).toBeNull();
    });

    it('returns null for invalid or unexpected values (never throws, never invents a date)', () => {
      expect(formatCalendarDate(new Date('not a date'))).toBeNull(); // Invalid Date
      expect(formatCalendarDate('not a date')).toBeNull();
      expect(formatCalendarDate('2026-02-30')).toBeNull(); // impossible day
      expect(formatCalendarDate('2027-02-29')).toBeNull(); // not a leap year
      expect(formatCalendarDate('2026-13-01')).toBeNull(); // impossible month
      expect(formatCalendarDate('2026-00-10')).toBeNull();
      expect(formatCalendarDate('2026-11-00')).toBeNull();
      expect(formatCalendarDate('29/11/2026')).toBeNull();
      expect(formatCalendarDate(1795910400000)).toBeNull(); // a bare number is not accepted as a date
      expect(formatCalendarDate({})).toBeNull();
      expect(formatCalendarDate([])).toBeNull();
      expect(formatCalendarDate(true)).toBeNull();
    });
  });

  describe('independence from the machine time zone (the zone is switched inside the test process)', () => {
    const ZONES = ['UTC', 'Asia/Kolkata', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Australia/Lord_Howe'];
    const original = process.env.TZ;
    afterAll(() => { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; });

    it.each(ZONES)('formats the same calendar dates in %s', (zone) => {
      process.env.TZ = zone;
      expect(formatCalendarDate('2026-11-29')).toBe('2026-11-29');
      expect(formatCalendarDate(new Date('2026-11-29T00:00:00.000Z'))).toBe('2026-11-29');
      expect(formatCalendarDate(new Date('2026-11-29T23:59:59.999Z'))).toBe('2026-11-29');
      expect(formatCalendarDate(new Date('2026-11-28T23:59:59.999Z'))).toBe('2026-11-28');
      expect(formatCalendarDate('2026-11-29T23:30:00-05:00')).toBe('2026-11-29');
      // local midnight of 2026-11-29 is a different UTC day in some zones, yet its LOCAL calendar day is always the 29th
      expect(localCalendarDate(new Date(2026, 10, 29, 0, 0, 0))).toEqual({ year: 2026, month: 11, day: 29 });
      expect(calendarDaysBetween({ year: 2026, month: 3, day: 7 }, { year: 2026, month: 3, day: 9 })).toBe(2);
    });
  });

  describe('toCalendarDate / helpers', () => {
    it('returns the parts of a valid date', () => {
      expect(toCalendarDate('2026-11-29')).toEqual({ year: 2026, month: 11, day: 29 });
      expect(toCalendarDate(null)).toBeNull();
    });

    it('localCalendarDate reads the LOCAL calendar day of an instant', () => {
      const d = new Date(2026, 10, 29, 0, 0, 0); // local midnight, whatever the zone
      expect(localCalendarDate(d)).toEqual({ year: 2026, month: 11, day: 29 });
      const e = new Date(2026, 10, 29, 23, 59, 59); // local last second of the day
      expect(localCalendarDate(e)).toEqual({ year: 2026, month: 11, day: 29 });
    });

    it('calendarDaysBetween counts whole calendar days across month ends, leap days and daylight-saving changes', () => {
      expect(calendarDaysBetween({ year: 2026, month: 11, day: 20 }, { year: 2026, month: 11, day: 29 })).toBe(9);
      expect(calendarDaysBetween({ year: 2026, month: 11, day: 29 }, { year: 2026, month: 11, day: 29 })).toBe(0);
      expect(calendarDaysBetween({ year: 2026, month: 11, day: 29 }, { year: 2026, month: 11, day: 20 })).toBe(-9);
      expect(calendarDaysBetween({ year: 2026, month: 1, day: 31 }, { year: 2026, month: 3, day: 1 })).toBe(29);
      expect(calendarDaysBetween({ year: 2028, month: 2, day: 28 }, { year: 2028, month: 3, day: 1 })).toBe(2); // leap year
      expect(calendarDaysBetween({ year: 2026, month: 3, day: 7 }, { year: 2026, month: 3, day: 9 })).toBe(2); // US DST change
      expect(calendarDaysBetween({ year: 2026, month: 10, day: 24 }, { year: 2026, month: 10, day: 26 })).toBe(2); // EU DST change
      expect(calendarDaysBetween({ year: 2025, month: 12, day: 31 }, { year: 2026, month: 1, day: 1 })).toBe(1);
    });

    it('calendarDateToUtcDate is 00:00:00 UTC of that calendar date', () => {
      expect(calendarDateToUtcDate({ year: 2026, month: 11, day: 29 }).toISOString()).toBe('2026-11-29T00:00:00.000Z');
    });
  });
});
