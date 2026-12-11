import { DashboardKpiService } from './dashboard-kpi.service';

/**
 * Errors Today stays unsupported (no error log exists): it must never report a made-up zero.
 * Active Accounts counts accounts whose status is Active (not soft-deleted), limited to one company when asked.
 */
describe('DashboardKpiService: placeholder and account KPIs', () => {
  const noRepo = {} as any;

  it('errors today is reported as unsupported with no value (not 0)', async () => {
    const r = await new DashboardKpiService(noRepo, noRepo, noRepo).getErrorsToday();
    expect(r).toEqual({ label: 'Errors Today', value: null, unsupported: true, format: 'number' });
    expect(r.value).not.toBe(0);
  });

  it('the supported KPIs keep their numeric values (a real 0 is still 0)', async () => {
    const invoices = { count: jest.fn().mockResolvedValue(0), createQueryBuilder: jest.fn() } as any;
    const r = await new DashboardKpiService(invoices, noRepo, noRepo).getTotalInvoices('c-1');
    expect(r.value).toBe(0);
    expect(r.unsupported).toBeUndefined();
  });

  describe('Active Accounts', () => {
    const fakeUsers = (count: number) => {
      const calls: Array<[string, any]> = [];
      const qb: any = { where: (sql: string, p: any) => (calls.push([sql, p]), qb), andWhere: (sql: string, p: any) => (calls.push([sql, p]), qb), getCount: jest.fn().mockResolvedValue(count) };
      return { repo: { createQueryBuilder: jest.fn().mockReturnValue(qb) } as any, calls, qb };
    };

    it('counts Active, non-deleted accounts of ONE company when a company is given', async () => {
      const { repo, calls, qb } = fakeUsers(3);
      const r = await new DashboardKpiService(noRepo, noRepo, repo).getActiveAccounts('company-1');
      expect(r).toMatchObject({ label: 'Active Accounts', value: 3, format: 'number' });
      expect(r.unsupported).toBeUndefined();
      expect(calls).toEqual([
        ['account.isDeleted = :isDeleted', { isDeleted: false }],
        ['account.status = :status', { status: 'Active' }],
        ['account.companyId = :companyId', { companyId: 'company-1' }],
      ]);
      expect(qb.getCount).toHaveBeenCalledTimes(1);
    });

    it('without a company (platform SuperAdmin) it counts every company, still excluding deleted and non-active accounts', async () => {
      const { repo, calls } = fakeUsers(5);
      const r = await new DashboardKpiService(noRepo, noRepo, repo).getActiveAccounts(undefined);
      expect(r.value).toBe(5);
      expect(calls.map((c) => c[0])).toEqual(['account.isDeleted = :isDeleted', 'account.status = :status']);
    });

    it('a real 0 is reported as 0 and the description says it is account status, not activity', async () => {
      const { repo } = fakeUsers(0);
      const r = await new DashboardKpiService(noRepo, noRepo, repo).getActiveAccounts('company-1');
      expect(r.value).toBe(0);
      expect(r.description).toMatch(/account status/i);
      expect(r.description).toMatch(/not actual logins or recent activity/i);
    });
  });
});
