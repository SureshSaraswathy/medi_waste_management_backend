jest.mock('typeorm', () => ({ DataSource: class {}, EntityManager: class {}, In: (v: unknown) => v }));
jest.mock('@nestjs/typeorm', () => ({ InjectDataSource: () => () => undefined }));

import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { addCalendarDays, defaultHistoryRange, inclusiveDays, ListBulkBatchesUseCase, MAX_HISTORY_DAYS } from './list-bulk-batches.use-case';
import { ListBulkBatchesQueryDto } from '../dto/bulk-batch-list.dto';
import { buildBatchCountQuery, buildBatchPageQuery, escapeLike, MARKER_REGEX } from '../services/bulk-batch-list.query';
import { splitNotes } from '../services/bulk-batch-marker.util';

const COMPANY = 'c0000000-0000-4000-8000-000000000001';
const OTHER_COMPANY = 'c0000000-0000-4000-8000-000000000002';
const HCF = 'f0000000-0000-4000-8000-000000000001';
const BATCH = '3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c11';

const row = (over: Record<string, unknown> = {}) => ({
  batch_id: BATCH, reference: 'BWC-20261209-3F2B8C', collection_date: '2026-12-09', company_id: COMPANY, hcf_id: HCF, waste_color: 'Yellow',
  total_cents: '120', orig_count: 3, active_count: 3, pending_count: 3, collected_count: 0, deleted_count: 0, current_total: '1.20',
  created_on: new Date('2026-12-09T08:00:00Z'), status: 'Pending', total_rows: 1, ...over,
});

function build(rows: any[] = [row()], master: { companies?: any[]; hcfs?: any[]; searchCompanies?: any[]; searchHcfs?: any[] } = {}) {
  const tx = { query: jest.fn(async (sql: string, _params?: any[]) => (/SELECT count\(\*\)::int AS n/.test(sql) ? [{ n: 7 }] : rows)) };
  const ms = {
    query: jest.fn(async (sql: string, _params?: any[]) => {
      if (/SELECT company_id FROM companies/.test(sql)) return master.searchCompanies ?? [];
      if (/SELECT hcf_id FROM hcfs/.test(sql)) return master.searchHcfs ?? [];
      if (/FROM companies WHERE company_id = ANY/.test(sql)) return master.companies ?? [{ company_id: COMPANY, company_code: 'COMP002', company_name: 'New Test Company' }];
      if (/FROM hcfs WHERE hcf_id = ANY/.test(sql)) return master.hcfs ?? [{ hcf_id: HCF, hcf_code: 'SET12', hcf_name: 'sss' }];
      return [];
    }),
  };
  return { useCase: new ListBulkBatchesUseCase(tx as any, ms as any), tx, ms };
}
const q = (o: Record<string, unknown> = {}): any => o;
const fail = async (p: Promise<unknown>): Promise<any> => p.then(() => { throw new Error('expected a failure'); }, (e) => e);

describe('buildBatchPageQuery - SQL safety and shape', () => {
  const hostile = "'; DROP TABLE waste_collections; --";
  const filters = { fromDate: '2026-12-01', toDate: '2026-12-31', companyId: COMPANY, hcfId: HCF, status: "Pending' OR 1=1 --", searchPattern: `%${escapeLike(hostile)}%`, searchCompanyIds: [COMPANY], searchHcfIds: [HCF], limit: 25, offset: 50 };

  it('binds every value: no user-supplied text appears in the SQL', () => {
    const { sql, params } = buildBatchPageQuery(filters);
    for (const text of [hostile, 'DROP TABLE', COMPANY, HCF, '2026-12-01', 'OR 1=1']) expect(sql).not.toContain(text);
    expect(params).toEqual(expect.arrayContaining([MARKER_REGEX, '2026-12-01', '2026-12-31', COMPANY, HCF, "Pending' OR 1=1 --", `%${escapeLike(hostile)}%`, [COMPANY], [HCF], 25, 50]));
    // placeholders are consecutive $1..$n and every one has a parameter
    const used = [...new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
    expect(used).toEqual(Array.from({ length: params.length }, (_, i) => i + 1));
  });

  it('groups by batch id including deleted rows (no is_deleted filter in the record scan) and derives the four statuses', () => {
    const { sql } = buildBatchPageQuery({ limit: 25, offset: 0 });
    expect(sql).toMatch(/GROUP BY batch_id/);
    expect(sql).not.toMatch(/is_deleted\s*=\s*false/i);
    expect(sql).not.toMatch(/WHERE[^)]*NOT\s+t\.is_deleted/i);
    for (const status of ["'Cancelled'", "'Pending'", "'Collected'", "'Partly Collected'"]) expect(sql).toContain(status);
    expect(sql).toMatch(/active_count = 0 THEN 'Cancelled'/);
    expect(sql).toMatch(/OFFSET 0\) x/); // the optimisation fence: the marker regex runs once per row, not once per column reference
  });

  it('applies the same validity rules as the marker parser: marker last, one "BULK:" mention, count 1..40, total >= count cents', () => {
    const { sql } = buildBatchPageQuery({ limit: 25, offset: 0 });
    expect(sql).toContain("= 5"); // length of "BULK:" appears exactly once
    expect(sql).toMatch(/BETWEEN 1 AND 40/);
    expect(MARKER_REGEX.endsWith('\\]\\]\\s*$')).toBe(true);
  });

  it('paginates and counts grouped batches (window count), never rows', () => {
    const { sql } = buildBatchPageQuery({ limit: 25, offset: 0 });
    expect(sql).toMatch(/count\(\*\) OVER \(\)/);
    expect(sql).toMatch(/LIMIT \$\d+ OFFSET \$\d+/);
    expect(sql).toMatch(/ORDER BY collection_date DESC, reference ASC/);
  });

  it('the count query has no LIMIT and the barcode list is only built when searching', () => {
    expect(buildBatchCountQuery({ limit: 1, offset: 0 }).sql).not.toMatch(/LIMIT/);
    expect(buildBatchPageQuery({ limit: 25, offset: 0 }).sql).not.toMatch(/array_agg\(barcode\)/);
    expect(buildBatchPageQuery({ ...filters }).sql).toMatch(/array_agg\(barcode\)/);
  });

  it('never selects or returns the raw notes (the marker)', () => {
    const { sql } = buildBatchPageQuery(filters);
    const finalSelect = sql.slice(sql.lastIndexOf('SELECT batch_id'));
    expect(finalSelect).not.toMatch(/\bnotes\b/);
  });

  it('escapeLike makes % _ and \\ literal', () => {
    expect(escapeLike('50%_a\\b')).toBe('50\\%\\_a\\\\b');
    expect(escapeLike('plain')).toBe('plain');
  });
});

describe('ListBulkBatchesQueryDto (input validation)', () => {
  const check = async (o: Record<string, unknown>) => (await validate(plainToInstance(ListBulkBatchesQueryDto, o))).map((e) => e.property);
  it('accepts a full valid query (numbers arrive as text from a query string)', async () => {
    expect(await check({ fromDate: '2026-12-01', toDate: '2026-12-31', companyId: COMPANY, hcfId: HCF, status: 'Partly Collected', search: 'abc', page: '2', limit: '50' })).toEqual([]);
    expect(await check({})).toEqual([]);
  });
  it.each([
    [{ fromDate: '2026-1-1' }, 'fromDate'], [{ toDate: 'yesterday' }, 'toDate'], [{ companyId: 'not-a-uuid' }, 'companyId'], [{ hcfId: "1' OR '1'='1" }, 'hcfId'],
    [{ status: 'Done' }, 'status'], [{ status: "Pending'; --" }, 'status'], [{ page: '0' }, 'page'], [{ page: '-3' }, 'page'], [{ page: 'abc' }, 'page'], [{ page: '1.5' }, 'page'],
    [{ limit: '0' }, 'limit'], [{ limit: '101' }, 'limit'], [{ limit: 'x' }, 'limit'], [{ search: 'x'.repeat(101) }, 'search'],
  ])('rejects %p', async (input, field) => {
    expect(await check(input)).toContain(field);
  });
});

describe('default date range (no date in the request)', () => {
  afterEach(() => jest.useRealTimers());

  it('defaultHistoryRange is the latest 7 calendar days: today and the 6 days before, from local date parts', () => {
    expect(defaultHistoryRange(new Date(2026, 11, 10, 23, 59))).toEqual({ fromDate: '2026-12-04', toDate: '2026-12-10' });
    expect(defaultHistoryRange(new Date(2026, 11, 10, 0, 0))).toEqual({ fromDate: '2026-12-04', toDate: '2026-12-10' });
    expect(defaultHistoryRange(new Date(2027, 0, 3))).toEqual({ fromDate: '2026-12-28', toDate: '2027-01-03' }); // across a year end
    expect(defaultHistoryRange(new Date(2028, 2, 3))).toEqual({ fromDate: '2028-02-26', toDate: '2028-03-03' }); // across a leap day
  });

  it('a request with no date is bounded to the latest 7 days, and the response says so', async () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 11, 10, 15, 30));
    const { useCase, tx } = build();
    const r = await useCase.execute(q(), undefined);
    const [sql, params] = tx.query.mock.calls[0];
    expect(sql).toMatch(/t\.collection_date >= \$\d+::date/);
    expect(sql).toMatch(/t\.collection_date <= \$\d+::date/);
    expect(params).toEqual(expect.arrayContaining(['2026-12-04', '2026-12-10']));
    expect(r.appliedRange).toEqual({ fromDate: '2026-12-04', toDate: '2026-12-10', defaultApplied: true });
  });

  it('two explicit dates within the maximum are used exactly as sent', async () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 11, 10, 15, 30));
    const both = build();
    expect((await both.useCase.execute(q({ fromDate: '2025-01-01', toDate: '2025-03-15' }), undefined)).appliedRange).toEqual({ fromDate: '2025-01-01', toDate: '2025-03-15', defaultApplied: false });
    expect(both.tx.query.mock.calls[0][1]).toEqual(expect.arrayContaining(['2025-01-01', '2025-03-15']));
    expect(both.tx.query.mock.calls[0][1]).not.toContain('2026-12-04');
  });

  it('fromDate later than toDate is still rejected (400) before anything is read, with and without the default', async () => {
    const { useCase, tx, ms } = build();
    const e = await fail(useCase.execute(q({ fromDate: '2026-12-10', toDate: '2026-12-01' }), undefined));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getResponse().message).toMatch(/fromDate must not be after toDate/);
    expect(tx.query).not.toHaveBeenCalled();
    expect(ms.query).not.toHaveBeenCalled();
  });

  it('the default does not disturb search, company, HCF, status, pagination or tenant scope', async () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 11, 10, 15, 30));
    const { useCase, tx } = build();
    const r = await useCase.execute(q({ companyId: COMPANY, hcfId: HCF, status: 'Cancelled', page: 2, limit: 10, search: 'abc' }), COMPANY);
    const params = tx.query.mock.calls[0][1] as unknown[];
    expect(params).toEqual(expect.arrayContaining(['2026-12-04', '2026-12-10', COMPANY, HCF, 'Cancelled', '%abc%', 10, 10]));
    expect(r).toMatchObject({ page: 2, limit: 10 });
    await expect(build().useCase.execute(q({ companyId: OTHER_COMPANY }), COMPANY)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('maximum date range (92 inclusive calendar days)', () => {
  afterEach(() => jest.useRealTimers());
  const run = async (query: Record<string, unknown>, scope?: string) => {
    const b = build();
    const r = await b.useCase.execute(q(query as any), scope);
    return { r, params: b.tx.query.mock.calls[0][1] as unknown[], sql: b.tx.query.mock.calls[0][0] as string };
  };

  it('the maximum is 92', () => expect(MAX_HISTORY_DAYS).toBe(92));

  it('calendar arithmetic: month ends, year ends and leap days', () => {
    expect(addCalendarDays('2026-01-31', 1)).toBe('2026-02-01');
    expect(addCalendarDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addCalendarDays('2028-03-01', -1)).toBe('2028-02-29');
    expect(addCalendarDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addCalendarDays('2027-01-01', -1)).toBe('2026-12-31');
    expect(addCalendarDays('2026-03-28', 1)).toBe('2026-03-29'); // around a DST change in many zones
    expect(addCalendarDays('2026-10-24', 2)).toBe('2026-10-26');
    expect(inclusiveDays('2026-12-10', '2026-12-10')).toBe(1);
    expect(inclusiveDays('2028-02-28', '2028-03-01')).toBe(3);
    expect(inclusiveDays('2027-02-28', '2027-03-01')).toBe(2);
    expect(inclusiveDays('2026-12-31', '2027-01-01')).toBe(2);
  });

  it('exactly 92 inclusive days is accepted, used exactly as sent', async () => {
    const { r, params } = await run({ fromDate: '2026-01-01', toDate: '2026-04-02' }); // Jan 31 + Feb 28 + Mar 31 + Apr 2 = 92
    expect(inclusiveDays('2026-01-01', '2026-04-02')).toBe(92);
    expect(r.appliedRange).toEqual({ fromDate: '2026-01-01', toDate: '2026-04-02', defaultApplied: false });
    expect(params).toEqual(expect.arrayContaining(['2026-01-01', '2026-04-02']));
  });

  it('93 inclusive days is rejected with 400, not clamped, before anything is read', async () => {
    const b = build();
    const e = await fail(b.useCase.execute(q({ fromDate: '2026-01-01', toDate: '2026-04-03' }), undefined));
    expect(inclusiveDays('2026-01-01', '2026-04-03')).toBe(93);
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getResponse().message).toMatch(/at most 92 days/);
    expect(b.tx.query).not.toHaveBeenCalled();
    expect(b.ms.query).not.toHaveBeenCalled();
    const wide = await fail(build().useCase.execute(q({ fromDate: '2020-01-01', toDate: '2026-12-31' }), undefined));
    expect(wide).toBeInstanceOf(BadRequestException);
  });

  it('a single-day range and the boundaries across a leap day are accepted', async () => {
    expect((await run({ fromDate: '2026-12-10', toDate: '2026-12-10' })).r.appliedRange).toEqual({ fromDate: '2026-12-10', toDate: '2026-12-10', defaultApplied: false });
    // 2028 is a leap year: 2028-01-01 + 91 days = 2028-04-01 (Jan 31 + Feb 29 + Mar 31 + Apr 1 = 92)
    expect((await run({ fromDate: '2028-01-01', toDate: '2028-04-01' })).r.appliedRange.toDate).toBe('2028-04-01');
    await expect(build().useCase.execute(q({ fromDate: '2028-01-01', toDate: '2028-04-02' }), undefined)).rejects.toBeInstanceOf(BadRequestException);
    // the same dates in a non-leap year are 91 days, so 2027-04-02 is still allowed there
    expect((await run({ fromDate: '2027-01-01', toDate: '2027-04-02' })).r.appliedRange.toDate).toBe('2027-04-02');
  });

  it('only fromDate: toDate = fromDate + 91 days, sent to the query, defaultApplied false', async () => {
    const { r, params, sql } = await run({ fromDate: '2026-01-01' });
    expect(r.appliedRange).toEqual({ fromDate: '2026-01-01', toDate: '2026-04-02', defaultApplied: false });
    expect(params).toEqual(expect.arrayContaining(['2026-01-01', '2026-04-02']));
    expect(sql).toMatch(/collection_date <= \$\d+::date/);
  });

  it('only toDate: fromDate = toDate - 91 days, sent to the query, defaultApplied false', async () => {
    const { r, params, sql } = await run({ toDate: '2026-04-02' });
    expect(r.appliedRange).toEqual({ fromDate: '2026-01-01', toDate: '2026-04-02', defaultApplied: false });
    expect(params).toEqual(expect.arrayContaining(['2026-01-01', '2026-04-02']));
    expect(sql).toMatch(/collection_date >= \$\d+::date/);
  });

  it('one-sided ranges across month, year and leap boundaries', async () => {
    expect((await run({ fromDate: '2026-12-01' })).r.appliedRange.toDate).toBe('2027-03-02'); // 31 + 31 + 28 + 2 = 92
    expect((await run({ toDate: '2027-03-02' })).r.appliedRange.fromDate).toBe('2026-12-01');
    expect((await run({ fromDate: '2028-01-15' })).r.appliedRange.toDate).toBe('2028-04-15'); // leap year: 92 days end Apr 15
    expect((await run({ toDate: '2028-03-31' })).r.appliedRange.fromDate).toBe('2027-12-31'); // Dec 31 + Jan 31 + Feb 29 + Mar 31 = 92
    expect((await run({ toDate: '2026-01-10' })).r.appliedRange.fromDate).toBe('2025-10-11'); // into the previous year
    expect(inclusiveDays((await run({ toDate: '2026-01-10' })).r.appliedRange.fromDate, '2026-01-10')).toBe(92);
  });

  it('the applied range always equals the dates the query used', async () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 11, 10, 9));
    for (const query of [{}, { fromDate: '2026-05-05' }, { toDate: '2026-05-05' }, { fromDate: '2026-05-01', toDate: '2026-06-01' }]) {
      const { r, params } = await run(query);
      expect(params).toEqual(expect.arrayContaining([r.appliedRange.fromDate, r.appliedRange.toDate]));
    }
  });

  it('no date still defaults to the latest 7 days; reversed dates are still 400 (checked before the maximum)', async () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 11, 10, 9));
    expect((await run({})).r.appliedRange).toEqual({ fromDate: '2026-12-04', toDate: '2026-12-10', defaultApplied: true });
    const e = await fail(build().useCase.execute(q({ fromDate: '2026-12-10', toDate: '2026-12-01' }), undefined));
    expect(e.getResponse().message).toMatch(/fromDate must not be after toDate/);
  });

  it('tenant scope and the other filters are unchanged by a one-sided range', async () => {
    const { params, r } = await run({ fromDate: '2026-05-01', companyId: COMPANY, hcfId: HCF, status: 'Cancelled', page: 2, limit: 10, search: 'abc' }, COMPANY);
    expect(params).toEqual(expect.arrayContaining(['2026-05-01', '2026-07-31', COMPANY, HCF, 'Cancelled', '%abc%', 10, 10]));
    expect(r).toMatchObject({ page: 2, limit: 10 });
    await expect(build().useCase.execute(q({ fromDate: '2026-05-01', companyId: OTHER_COMPANY }), COMPANY)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('ListBulkBatchesUseCase', () => {
  it('returns grouped batches with names, counts, original and current totals', async () => {
    const { useCase } = build([row({ status: 'Partly Collected', pending_count: 1, collected_count: 2, current_total: '1.16' })]);
    const r = await useCase.execute(q(), undefined);
    expect(r).toMatchObject({ total: 1, page: 1, limit: 25, totalPages: 1 });
    expect(r.items[0]).toEqual({
      batchId: BATCH, batchReference: 'BWC-20261209-3F2B8C', companyId: COMPANY, companyCode: 'COMP002', companyName: 'New Test Company', hcfId: HCF, hcfCode: 'SET12', hcfName: 'sss',
      wasteColor: 'Yellow', collectionDate: '2026-12-09', originalTotalKg: '1.20', originalBarcodeCount: 3, currentTotalKg: '1.16', activeCount: 3, pendingCount: 1, collectedCount: 2, deletedCount: 0,
      status: 'Partly Collected', createdOn: '2026-12-09T08:00:00.000Z',
    });
  });

  it('a cancelled batch (every record deleted) is returned with status Cancelled, current total 0.00 and the original total and count intact', async () => {
    const { useCase } = build([row({ status: 'Cancelled', active_count: 0, pending_count: 0, collected_count: 0, deleted_count: 3, current_total: '0.00' })]);
    const r = await useCase.execute(q(), undefined);
    expect(r.items[0]).toMatchObject({ status: 'Cancelled', activeCount: 0, deletedCount: 3, currentTotalKg: '0.00', originalTotalKg: '1.20', originalBarcodeCount: 3 });
  });

  it('reads company and HCF names with ONE query each for the whole page (no N+1)', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => row({ batch_id: `3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c${String(i).padStart(2, '0')}`, total_rows: 25 }));
    const { useCase, ms } = build(rows);
    await useCase.execute(q(), undefined);
    expect(ms.query).toHaveBeenCalledTimes(2);
  });

  it('does not query the master database when the page is empty', async () => {
    const { useCase, ms } = build([]);
    const r = await useCase.execute(q(), undefined);
    expect(r).toMatchObject({ items: [], total: 0, totalPages: 1 });
    expect(ms.query).not.toHaveBeenCalled();
  });

  it('a page past the end is counted separately so the client learns the real total', async () => {
    const { useCase, tx } = build([]);
    const r = await useCase.execute(q({ page: 5, limit: 2 }), undefined);
    expect(r).toMatchObject({ items: [], total: 7, page: 5, limit: 2, totalPages: 4 });
    expect(tx.query).toHaveBeenCalledTimes(2);
  });

  it('computes pagination from the grouped total and the page size; the page size is capped at 100', async () => {
    const { useCase, tx } = build([row({ total_rows: 61 })]);
    const r = await useCase.execute(q({ page: 2, limit: 25 }), undefined);
    expect(r).toMatchObject({ total: 61, page: 2, limit: 25, totalPages: 3 });
    expect((tx.query.mock.calls[0][1] as any[]).slice(-2)).toEqual([25, 25]); // limit, offset
    const big = await build([row()]).useCase.execute(q({ limit: 5000 }), undefined);
    expect(big.limit).toBe(100);
  });

  it('passes every filter as a bound parameter', async () => {
    const { useCase, tx } = build();
    await useCase.execute(q({ fromDate: '2026-12-01', toDate: '2026-12-31', companyId: COMPANY, hcfId: HCF, status: 'Cancelled' }), undefined);
    const [, params] = tx.query.mock.calls[0];
    expect(params).toEqual(expect.arrayContaining(['2026-12-01', '2026-12-31', COMPANY, HCF, 'Cancelled']));
  });

  it.each([
    [{ fromDate: '2026-02-30' }], [{ toDate: '2026-13-01' }], [{ fromDate: '2026-12-31', toDate: '2026-12-01' }], [{ search: 'x'.repeat(101) }], [{ page: 0 }], [{ limit: 0 }],
  ])('rejects %p with a 400 before touching the database', async (input) => {
    const { useCase, tx, ms } = build();
    const e = await fail(useCase.execute(q(input), undefined));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(tx.query).not.toHaveBeenCalled();
    expect(ms.query).not.toHaveBeenCalled();
  });

  describe('tenant isolation', () => {
    it("a customer is always limited to its OWN company: the token's company is used even if the client sends none", async () => {
      const { useCase, tx } = build();
      await useCase.execute(q(), COMPANY);
      expect(tx.query.mock.calls[0][1]).toContain(COMPANY);
      expect(tx.query.mock.calls[0][0]).toMatch(/t\.company_id = \$\d+::uuid/);
    });
    it("a customer asking for another company's batches is refused (403) and nothing is read", async () => {
      const { useCase, tx, ms } = build();
      const e = await fail(useCase.execute(q({ companyId: OTHER_COMPANY }), COMPANY));
      expect(e).toBeInstanceOf(ForbiddenException);
      expect(e.getResponse()).toMatchObject({ code: 'TENANT_MISMATCH' });
      expect(tx.query).not.toHaveBeenCalled();
      expect(ms.query).not.toHaveBeenCalled();
    });
    it('restating its own company is accepted; the platform administrator (no scope) may filter by any company or none', async () => {
      await expect(build().useCase.execute(q({ companyId: COMPANY }), COMPANY)).resolves.toBeDefined();
      const admin = build();
      await admin.useCase.execute(q({ companyId: OTHER_COMPANY }), undefined);
      expect(admin.tx.query.mock.calls[0][1]).toContain(OTHER_COMPANY);
      const all = build();
      await all.useCase.execute(q(), undefined);
      expect(all.tx.query.mock.calls[0][0]).not.toMatch(/t\.company_id =/);
    });
    it("a name search by a customer only looks at that customer's own companies and HCFs", async () => {
      const { useCase, ms } = build();
      await useCase.execute(q({ search: 'acme' }), COMPANY);
      const searches = ms.query.mock.calls.filter(([sql]: [string]) => /SELECT (company_id|hcf_id) FROM (companies|hcfs) WHERE \(/.test(sql));
      expect(searches).toHaveLength(2);
      for (const [sql, params] of searches) {
        expect(sql).toMatch(/AND company_id = \$2::uuid/);
        expect(params).toEqual(['%acme%', COMPANY]);
      }
    });
  });

  describe('search', () => {
    it('searches reference, barcodes and the ids of companies / HCFs whose name or code matched', async () => {
      const { useCase, tx, ms } = build([row()], { searchCompanies: [{ company_id: COMPANY }], searchHcfs: [{ hcf_id: HCF }] });
      await useCase.execute(q({ search: '  Acme  ' }), undefined);
      expect(ms.query.mock.calls[0][1]).toEqual(['%Acme%']);
      const [sql, params] = tx.query.mock.calls[0];
      expect(sql).toMatch(/reference ILIKE/);
      expect(sql).toMatch(/unnest\(barcodes\)/);
      expect(sql).toMatch(/company_id = ANY\(/);
      expect(sql).toMatch(/hcf_id = ANY\(/);
      expect(params).toEqual(expect.arrayContaining(['%Acme%', [COMPANY], [HCF]]));
    });
    it('wildcards typed by the user are literal, and control characters are removed', async () => {
      const { useCase, ms } = build();
      await useCase.execute(q({ search: '50%_\u0007x' }), undefined);
      expect(ms.query.mock.calls[0][1]).toEqual(['%50\\%\\_ x%']);
    });
    it('a hostile search never reaches any SQL text', async () => {
      const { useCase, tx, ms } = build();
      const hostile = "x'; DELETE FROM waste_collections; --";
      await useCase.execute(q({ search: hostile }), undefined);
      for (const [sql] of [...tx.query.mock.calls, ...ms.query.mock.calls]) expect(sql).not.toContain('DELETE FROM');
    });
    it('an empty or blank search adds no search clause and makes no master search queries', async () => {
      const { useCase, tx, ms } = build();
      await useCase.execute(q({ search: '   ' }), undefined);
      expect(tx.query.mock.calls[0][0]).not.toMatch(/ILIKE/);
      expect(ms.query.mock.calls.every(([sql]: [string]) => !/ILIKE/.test(sql))).toBe(true);
    });
  });

  it('the response never contains the raw batch marker', async () => {
    const { useCase } = build([row()]);
    const json = JSON.stringify(await useCase.execute(q(), undefined));
    expect(json).not.toMatch(/BULK:|\[\[/);
    expect(json).not.toContain('notes');
  });

  it('the SQL validity rules agree with splitNotes on what counts as a marker (same marker text)', () => {
    const marker = `[[BULK:${BATCH} TOTAL=1.20 COUNT=3]]`;
    expect(new RegExp(MARKER_REGEX).test(marker)).toBe(true);
    expect(new RegExp(MARKER_REGEX).test(`${marker}\n`)).toBe(true);
    expect(new RegExp(MARKER_REGEX).test(`text ${marker} more`)).toBe(false);
    expect(splitNotes(marker).marker).not.toBeNull();
    expect(splitNotes(`text ${marker} more`).marker).toBeNull();
  });
});
