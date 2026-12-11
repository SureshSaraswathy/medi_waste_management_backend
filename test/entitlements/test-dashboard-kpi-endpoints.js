// The dashboard KPI endpoints end to end on a REAL PostgreSQL engine (PGlite, in memory): the REAL DashboardController, DashboardKpiService,
// TypeORM entities and EntitlementService (tenant resolution), with synthetic invoices and payments for two fictional companies.
// Checks the values, soft-delete handling, tenant isolation (ENFORCE) and SuperAdmin, and that the two placeholder KPIs are reported as unsupported.
// Env: DIST = compiled backend, PGLITE = PGlite package folder.   Run: DIST=<dist> PGLITE=<...> NODE_PATH=<backend>/node_modules node test/entitlements/test-dashboard-kpi-endpoints.js
// The PGlite shim serialises JS Date parameters in UTC (node-pg uses the local offset), which shifts "today" on a machine west/east of UTC. A test-stack
// artefact, as in test-dashboard-table-dates.js: run the process in UTC so "today" means the same day for the data and for the query.
process.env.TZ = 'UTC';
require('reflect-metadata');
const D = process.env.DIST;
const REQ = (p) => require(D + p);
const { createDataSource } = require('./pglite-typeorm');
const { DashboardController } = REQ('/modules/dashboard/dashboard.controller');
const { DashboardKpiService } = REQ('/modules/dashboard/services/dashboard-kpi.service');
const { DashboardChartService } = REQ('/modules/dashboard/services/dashboard-chart.service');
const { DashboardTableService } = REQ('/modules/dashboard/services/dashboard-table.service');
const { DashboardTaskService } = REQ('/modules/dashboard/services/dashboard-task.service');
const { InvoiceEntity } = REQ('/modules/invoice/infrastructure/transaction/invoice.entity');
const { PaymentEntity } = REQ('/modules/payment/infrastructure/transaction/payment.entity');
const { UserEntity } = REQ('/modules/user/infrastructure/persistence/user.entity');
const { EntitlementService } = REQ('/modules/entitlement/application/entitlement.service');
const { SYSTEM_COMPANY_ID } = REQ('/modules/entitlement/domain/entitlement.rules');
const { randomUUID } = require('crypto');

let pass = 0, fail = 0;
const ok = (c, n, x) => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : (x || '')); };
const note = (n) => console.log('   NOTE', n);
const A = 'aaaaaaaa-0000-4000-8000-00000000000a', B = 'bbbbbbbb-0000-4000-8000-00000000000b', H = 'cccccccc-0000-4000-8000-00000000000c';
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

(async () => {
  const { ds } = await createDataSource('transaction', [InvoiceEntity, PaymentEntity]);
  const { ds: mds } = await createDataSource('master', [UserEntity]);
  const urepo = mds.getRepository(UserEntity);
  const inv = ds.getRepository(InvoiceEntity), pay = ds.getRepository(PaymentEntity);
  let n = 0;
  const addInvoice = (companyId, status, value, paid, deleted = false) => inv.insert({ invoiceId: randomUUID(), companyId, hcfId: H, invoiceNumber: 'INV-' + (++n), invoiceDate: '2026-12-01', dueDate: '2026-12-31', billingType: 'Monthly', billingOption: 'Lumpsum', invoiceValue: value, totalPaidAmount: paid, balanceAmount: value - paid, status, isDeleted: deleted, financialYear: '2026-27', sequenceNumber: n });
  const today = new Date(), yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const addPayment = (companyId, status, date, deleted = false) => pay.insert({ paymentId: randomUUID(), companyId, paymentDate: iso(date), paymentAmount: 10, paymentMode: 'Cash', status, isDeleted: deleted });
  // company A: 2 DUE (100, 200), 1 PARTIAL_PAID (50, paid 30), 1 deleted DUE (999)
  await addInvoice(A, 'DUE', 100, 0); await addInvoice(A, 'DUE', 200, 0); await addInvoice(A, 'PARTIAL_PAID', 50, 30); await addInvoice(A, 'DUE', 999, 0, true);
  // company B: 1 DUE (10), 1 PAID (1000, paid 1000)
  await addInvoice(B, 'DUE', 10, 0); await addInvoice(B, 'PAID', 1000, 1000);
  // payments A: completed today x2, completed yesterday x1, pending today x1, deleted completed today x1 ; B: completed today x1, pending x1
  await addPayment(A, 'Completed', today); await addPayment(A, 'Completed', today); await addPayment(A, 'Completed', yesterday); await addPayment(A, 'Pending', today); await addPayment(A, 'Completed', today, true);
  await addPayment(B, 'Completed', today); await addPayment(B, 'Pending', today);

  // accounts (master database): company A has 3 Active, 1 Inactive, 1 Draft and 1 Active-but-soft-deleted; company B has 2 Active
  let un = 0;
  const addUser = (companyId, status, isDeleted = false) => { un++; return urepo.insert({ userId: randomUUID(), companyId, userName: 'u' + un, mobileNumber: String(9000000000 + un), status, isDeleted }); };
  for (const st of ['Active', 'Active', 'Active', 'Inactive', 'Draft']) await addUser(A, st);
  await addUser(A, 'Active', true);
  await addUser(B, 'Active'); await addUser(B, 'Active');
  const mkWorld = (tenantMode) => {
    const repo = { loadCatalogue: async () => [], loadEndpointMap: async () => [], loadCompanyFlags: async () => ({ flags: new Map(), version: 'v' }), getSetting: async (k) => (k === 'tenant_mode' ? tenantMode : 'OFF') };
    const ent = new EntitlementService(repo, { get: (k) => (k === 'app' ? { superAdmin: {} } : undefined) }, { flagsTtlMs: 0, modesTtlMs: 0, catalogueTtlMs: 0, endpointMapTtlMs: 0 });
    return new DashboardController({}, new DashboardKpiService(inv, pay, urepo), new DashboardChartService(inv, pay), new DashboardTableService(inv, pay), new DashboardTaskService(inv, pay), {}, ent, {});
  };
  const custA = { req: { user: { userId: 'ua', userName: 'alpha', companyId: A } } };
  const custB = { req: { user: { userId: 'ub', userName: 'beta', companyId: B } } };
  const superU = { req: { user: { userId: '00000000-0000-0000-0000-000000000001', userName: 'superadmin', email: 'superadmin@medi-waste.io', companyId: SYSTEM_COMPANY_ID } } };
  const kpi = async (ctl, who, name) => (await ctl[name](who.req)).data;
  const enf = mkWorld('ENFORCE');

  console.log('\n[1] values per company (ENFORCE: a customer is limited to its own company)');
  ok((await kpi(enf, custA, 'getTotalInvoices')).value === 3, 'A total invoices = 3 (the soft-deleted one is excluded)', JSON.stringify(await kpi(enf, custA, 'getTotalInvoices')));
  ok((await kpi(enf, custB, 'getTotalInvoices')).value === 2, 'B total invoices = 2 (never A\'s)');
  ok((await kpi(enf, custA, 'getPendingInvoices')).value === 2, 'A pending invoices = 2 (status DUE only)');
  const rev = await kpi(enf, custA, 'getTotalRevenue');
  ok(rev.value === 350 && rev.format === 'currency' && rev.unit === 'INR', 'A total revenue = 350.00 INR (sum of invoice_value of non-deleted invoices: 100 + 200 + 50)', JSON.stringify(rev));
  ok((await kpi(enf, custA, 'getPendingPayments')).value === 1, 'A pending payments = 1');
  ok((await kpi(enf, custA, 'getReceiptsToday')).value === 2, 'A receipts today = 2 (completed, today, not deleted; yesterday\'s and the pending one are excluded)', JSON.stringify(await kpi(enf, custA, 'getReceiptsToday')));
  ok((await kpi(enf, custB, 'getReceiptsToday')).value === 1 && (await kpi(enf, custB, 'getTotalRevenue')).value === 1010, 'B receipts today = 1 and revenue = 1,010 (its own data only)');

  console.log('\n[2] SuperAdmin sees all customers; a customer cannot widen its scope');
  ok((await kpi(enf, superU, 'getTotalInvoices')).value === 5 && (await kpi(enf, superU, 'getTotalRevenue')).value === 1360, 'SuperAdmin: total invoices = 5, revenue = 1,360 (all customers, soft-deleted still excluded)');
  // one OVERDUE invoice per company (added after the totals above were checked) so the aging chart and the overdue alerts also differ between "own" and "all"
  await addInvoice(A, 'DUE', 7, 0); await inv.update({ invoiceNumber: 'INV-' + n }, { dueDate: '2026-01-31' });
  await addInvoice(B, 'DUE', 9, 0); await inv.update({ invoiceNumber: 'INV-' + n }, { dueDate: '2026-01-31' });
  // Every company-scoped dashboard endpoint (KPIs, charts, tables, tasks, alerts), in EVERY tenant mode: a customer is limited to its own
  // company (never the rollout mode's choice), a forged companyId is ignored, a token without a company is refused, only the platform SuperAdmin sees all.
  const EP = [['getTotalInvoices'], ['getPendingInvoices'], ['getTotalRevenue'], ['getPendingPayments'], ['getReceiptsToday'], ['getActiveUsers'],
    ['getMonthlyRevenue'], ['getPaymentStatus'], ['getInvoiceAging'], ['getRecentInvoices', 1], ['getRecentPayments', 1], ['getPendingReceipts', 1], ['getPendingApprovals'], ['getPaymentOverdueAlerts']];
  const callEp = async (ctl, who, [m, tbl]) => { const r = tbl ? await ctl[m](undefined, who.req) : await ctl[m](who.req); return JSON.stringify(r.data); };
  const wildcardA = { req: { user: { userId: 'uw', userName: 'superadmin', companyId: A, permissions: ['*'] } } };
  const forgedB = { req: { user: { userId: 'ua', userName: 'alpha', companyId: A }, query: { companyId: B }, body: { companyId: B } } };
  const orphanTok = { req: { user: { userId: 'un', userName: 'nocompany' } } };
  const baseline = {}, baselineB = {}, everyone = {};
  for (const e of EP) { baseline[e[0]] = await callEp(enf, custA, e); baselineB[e[0]] = await callEp(enf, custB, e); everyone[e[0]] = await callEp(enf, superU, e); }
  const same = EP.filter((e) => baseline[e[0]] === everyone[e[0]]).map((e) => e[0]);
  const differing = EP.length - same.length;
  ok(differing >= 13, 'test data: company A and "all companies" give different answers on every scoped endpoint (so a leak cannot hide)', 'identical for: ' + same.join(', '));
  for (const mode of ['OFF', 'SHADOW', 'ENFORCE']) {
    const c = mkWorld(mode); const own = [], wild = [], forged = [], leakB = [], sup = [], refused = [];
    for (const e of EP) {
      if ((await callEp(c, custA, e)) !== baseline[e[0]]) own.push(e[0]);
      if ((await callEp(c, wildcardA, e)) !== baseline[e[0]]) wild.push(e[0]);
      if ((await callEp(c, forgedB, e)) !== baseline[e[0]]) forged.push(e[0]);
      if ((await callEp(c, custB, e)) !== baselineB[e[0]]) leakB.push(e[0]);
      if ((await callEp(c, superU, e)) !== everyone[e[0]]) sup.push(e[0]);
      let st; try { await callEp(c, orphanTok, e); st = 200; } catch (err) { st = err.getStatus ? err.getStatus() : 500; }
      if (st !== 403) refused.push(e[0] + ':' + st);
    }
    ok(own.length === 0, mode + ': a customer sees only its own company on all 14 scoped endpoints', own.join(', '));
    ok(wild.length === 0, mode + ': a customer holding "*" or called superadmin still sees only its own company', wild.join(', '));
    ok(forged.length === 0, mode + ': a forged companyId (query or body) cannot widen the scope', forged.join(', '));
    ok(leakB.length === 0, mode + ': company B likewise sees only its own company', leakB.join(', '));
    ok(refused.length === 0, mode + ': a customer token without a company is refused (403) on all 14', refused.join(', '));
    ok(sup.length === 0, mode + ': the platform SuperAdmin still sees every company on all 14', sup.join(', '));
  }

  console.log('\n[3] Active Accounts (account status, master database) in every tenant mode; Errors Today stays unsupported');
  const noCompany = { req: { user: { userId: 'ux', userName: 'orphan' } } };
  const wild = { req: { user: { userId: 'uw', userName: 'alphaowner', companyId: A, permissions: ['*'] } } };
  const lookalike = { req: { user: { userId: 'ul', userName: 'superadmin', email: 'superadmin@medi-waste.io', companyId: A, permissions: ['*'] } } };
  for (const mode of ['OFF', 'SHADOW', 'ENFORCE']) {
    const c = mkWorld(mode); const aa = await kpi(c, custA, 'getActiveUsers');
    ok(aa.label === 'Active Accounts' && aa.value === 3 && aa.unsupported === undefined, mode + ': company A = 3 (Active only: the Inactive, Draft and soft-deleted accounts are not counted)', JSON.stringify(aa));
    ok((await kpi(c, custB, 'getActiveUsers')).value === 2, mode + ": company B = 2 (never A's accounts)");
    ok((await kpi(c, wild, 'getActiveUsers')).value === 3 && (await kpi(c, lookalike, 'getActiveUsers')).value === 3, mode + ': a customer holding "*" (or merely called superadmin) still counts only its own company');
    let denied = null; try { await kpi(c, noCompany, 'getActiveUsers'); } catch (e) { denied = e.getStatus ? e.getStatus() : 500; }
    ok(denied === 403, mode + ': a token without a company is refused (403)', String(denied));
    ok((await kpi(c, superU, 'getActiveUsers')).value === 5, mode + ': platform SuperAdmin counts every company (3 + 2)');
  }
  const aa0 = await kpi(enf, custA, 'getActiveUsers');
  ok(/account status/i.test(aa0.description) && /not actual logins or recent activity/i.test(aa0.description), 'the answer states it is account status, not actual logins or recent activity', aa0.description);
  const et = await kpi(enf, custA, 'getErrorsToday');
  ok(et.value === null && et.unsupported === true, 'errors-today still answers value null + unsupported (no reliable data source; never a made-up 0)', JSON.stringify(et));

  console.log('\n[4] semantics worth knowing (existing behaviour, not changed here)');
  note('pending-invoices counts status DUE only: a PARTIAL_PAID invoice (still owing money) is not counted');
  note('total-revenue is the SUM of invoice_value of every non-deleted invoice, whatever its status (DRAFT / CANCELLED included): it is billed value, not money received');

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS', e); process.exit(1); });
