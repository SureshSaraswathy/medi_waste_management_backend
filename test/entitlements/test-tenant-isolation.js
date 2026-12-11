// Tenant isolation of the remediated endpoints, with NO database and NO network: the REAL controllers / services / repositories
// (compiled backend) are exercised through fakes that record what they receive, so the test proves
//   - which company filter reaches the use case / repository query,
//   - that a refused write reaches NOTHING behind the controller (no partial change),
// in each rollout mode (tenant_mode OFF / SHADOW / ENFORCE), for: own customer, customer holding '*', customer asking for another
// company, the genuine SuperAdmin (system company) and a customer token without a company.
// Env: DIST = compiled backend. Run: DIST=<dist> NODE_PATH=<backend>/node_modules node test/entitlements/test-tenant-isolation.js
require('reflect-metadata');
const D = process.env.DIST;
const REQ = (p) => require(D + p);
const { EntitlementService } = REQ('/modules/entitlement/application/entitlement.service');
const { InvoiceController } = REQ('/modules/invoice/presentation/invoice.controller');
const { BatchController } = REQ('/modules/invoice/presentation/batch.controller');
const { AgreementController } = REQ('/modules/agreement/presentation/agreement.controller');
const { AgreementRepository } = REQ('/modules/agreement/infrastructure/persistence/agreement.repository');
const { BarcodeLabelController } = REQ('/modules/barcode-label/presentation/barcode-label.controller');
const { BarcodeLabelRepository } = REQ('/modules/barcode-label/infrastructure/persistence/barcode-label.repository');
const { DashboardController } = REQ('/modules/dashboard/dashboard.controller');
const { DashboardKpiService } = REQ('/modules/dashboard/services/dashboard-kpi.service');
const { ReportsController } = REQ('/modules/reports/presentation/reports.controller');
const { HcfWasteCollectionHistoryQueryService } = REQ('/modules/reports/application/services/hcf-waste-collection-history-query.service');
const { HcfLedgerStatementQueryService } = REQ('/modules/reports/application/services/hcf-ledger-statement-query.service');
const { PaymentController } = REQ('/modules/payment/presentation/payment.controller');
const { FinBalanceController } = REQ('/modules/fin-balance/presentation/fin-balance.controller');
const { CompanyController } = REQ('/modules/company/presentation/company.controller');
const { HcfAmendmentController } = REQ('/modules/hcf-amendment/presentation/hcf-amendment.controller');
const { GetAllHcfAmendmentsUseCase } = REQ('/modules/hcf-amendment/application/use-cases/get-all-hcf-amendments.use-case');
const { HcfAmendmentRepository } = REQ('/modules/hcf-amendment/infrastructure/persistence/hcf-amendment.repository');
const { EntitlementInterceptor } = REQ('/modules/entitlement/presentation/entitlement.interceptor');
const { TenantOwnershipService, BODY_REF_FIELDS, BODY_REF_SOURCES } = REQ('/modules/entitlement/application/tenant-ownership.service');
const { lastValueFrom, of } = require('rxjs');

let pass = 0, fail = 0;
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : x); };

const SYS = '00000000-0000-0000-0000-000000000000', SA_ID = '00000000-0000-0000-0000-000000000001';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CFG = { userId: SA_ID, email: 'superadmin@medi-waste.io', username: 'superadmin' };
const config = { get: (k) => (k === 'app' ? { superAdmin: CFG } : undefined) };

const USERS = {
  own: { userId: 'u-a', userName: 'adminA', companyId: A, permissions: ['INVOICE_VIEW'] },
  star: { userId: 'u-star', userName: 'bossA', companyId: A, permissions: ['*'], roles: ['superadmin'] },
  sa: { userId: SA_ID, userName: 'superadmin', email: CFG.email, companyId: SYS, permissions: ['*'] },
  noCo: { userId: 'u-x', userName: 'orphan', permissions: ['*'] },
};
const MODES = ['OFF', 'SHADOW', 'ENFORCE'];

function ent(tenantMode) {
  const e = Object.create(EntitlementService.prototype);
  e.config = config; e.shadow = [];
  e.getModes = async () => ({ mode: 'OFF', tenantMode });
  e.recordShadow = (x) => e.shadow.push(x);
  return e;
}
const rec = (ret) => { const f = async (...a) => { f.calls.push(a); return typeof ret === 'function' ? ret(...a) : ret; }; f.calls = []; return f; };
const refused = async (fn) => { try { await fn(); return false; } catch (e) { return !!(e && e.getStatus && e.getStatus() === 403); } };
const refusedWith = async (fn) => { try { await fn(); return null; } catch (e) { return e && e.getStatus && e.getStatus() === 403 ? (e.getResponse && e.getResponse().code) || 'FORBIDDEN' : 'OTHER:' + (e && e.message); } };

(async () => {
  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[1] GET /invoices: the company filter that reaches the repository query');
  for (const mode of MODES) {
    const mk = (u) => { const c = Object.create(InvoiceController.prototype); c.entitlements = ent(mode); c.getAllInvoicesUseCase = { execute: rec([]) }; return c; };
    for (const who of ['own', 'star']) {
      const c = mk(); await c.findAll({}, { user: USERS[who] });
      ok(c.getAllInvoicesUseCase.execute.calls[0][0].companyId === (mode === 'ENFORCE' ? A : undefined), `${mode} ${who}: no companyId asked -> ${mode === 'ENFORCE' ? 'own company forced' : 'unchanged (unscoped)'}`);
      if (mode === 'SHADOW') ok(c.entitlements.shadow.length === 1 && c.entitlements.shadow[0].reason === 'UNSCOPED_RESOURCE', `${mode} ${who}: the unscoped request is recorded for review`);
      const c2 = mk(); const r = await refusedWith(() => c2.findAll({ companyId: B }, { user: USERS[who] }));
      ok(mode === 'ENFORCE' ? r === 'TENANT_MISMATCH' && c2.getAllInvoicesUseCase.execute.calls.length === 0 : r === null && c2.getAllInvoicesUseCase.execute.calls[0][0].companyId === B, `${mode} ${who}: asking for another company -> ${mode === 'ENFORCE' ? '403 TENANT_MISMATCH, nothing queried' : 'unchanged'}`);
      const c3 = mk(); await c3.findAll({ companyId: A }, { user: USERS[who] });
      ok(c3.getAllInvoicesUseCase.execute.calls[0][0].companyId === A, `${mode} ${who}: own company asked -> own company`);
    }
    const c4 = mk(); await c4.findAll({ companyId: B }, { user: USERS.sa }); await c4.findAll({}, { user: USERS.sa });
    ok(c4.getAllInvoicesUseCase.execute.calls[0][0].companyId === B && c4.getAllInvoicesUseCase.execute.calls[1][0].companyId === undefined && c4.entitlements.shadow.length === 0, `${mode} SuperAdmin: any company or none, never limited, never recorded`);
    const c5 = mk(); const r5 = await refusedWith(() => c5.findAll({}, { user: USERS.noCo }));
    ok(mode === 'ENFORCE' ? r5 === 'TENANT_MISMATCH' : r5 === null, `${mode} customer token without company: ${mode === 'ENFORCE' ? 'fails closed (403)' : 'unchanged'}`);
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[2] Agreements: list filter, create / update / read / delete ownership (through the contract)');
  for (const mode of MODES) {
    const owners = { 'contract-A': A, 'contract-B': B, 'agr-A': A, 'agr-B': B };
    const mk = () => {
      const c = Object.create(AgreementController.prototype); c.entitlements = ent(mode);
      c.agreementRepository = { getContractCompanyId: async (id) => owners[id] || null, getAgreementCompanyId: async (id) => owners[id] || null };
      c.getAllUseCase = { execute: rec([]) }; c.createUseCase = { execute: rec({}) }; c.updateUseCase = { execute: rec({}) }; c.deleteUseCase = { execute: rec(undefined) }; c.getUseCase = { execute: rec({}) };
      c.toResponseDto = (x) => x;
      return c;
    };
    for (const who of ['own', 'star']) {
      const c = mk(); await c.findAll(undefined, undefined, { user: USERS[who] });
      ok(c.getAllUseCase.execute.calls[0][2] === (mode === 'ENFORCE' ? A : undefined), `${mode} ${who}: list limited to own company only in ENFORCE`);
      const c1 = mk(); const r1 = await refusedWith(() => c1.create({ contractId: 'contract-B' }, { user: USERS[who] }));
      ok(mode === 'ENFORCE' ? r1 === 'TENANT_MISMATCH' && c1.createUseCase.execute.calls.length === 0 : r1 === null && c1.createUseCase.execute.calls.length === 1, `${mode} ${who}: create on another company's contract -> ${mode === 'ENFORCE' ? 'refused, nothing created' : 'unchanged'}`);
      const c2 = mk(); await c2.create({ contractId: 'contract-A' }, { user: USERS[who] });
      ok(c2.createUseCase.execute.calls.length === 1, `${mode} ${who}: create on own contract works`);
      const c3 = mk(); const r3 = await refusedWith(() => c3.update('agr-B', {}, { user: USERS[who] }));
      ok(mode === 'ENFORCE' ? r3 === 'TENANT_MISMATCH' && c3.updateUseCase.execute.calls.length === 0 : c3.updateUseCase.execute.calls.length === 1, `${mode} ${who}: update of another company's agreement -> ${mode === 'ENFORCE' ? 'refused, nothing updated' : 'unchanged'}`);
      const c4 = mk(); await c4.update('agr-A', {}, { user: USERS[who] });
      ok(c4.updateUseCase.execute.calls.length === 1, `${mode} ${who}: update of own agreement works`);
      const c5 = mk(); const r5 = await refusedWith(() => c5.remove('agr-B', { user: USERS[who] }));
      ok(mode === 'ENFORCE' ? r5 === 'TENANT_MISMATCH' && c5.deleteUseCase.execute.calls.length === 0 : c5.deleteUseCase.execute.calls.length === 1, `${mode} ${who}: delete of another company's agreement -> ${mode === 'ENFORCE' ? 'refused' : 'unchanged'}`);
    }
    const c6 = mk(); await c6.create({ contractId: 'contract-B' }, { user: USERS.sa }); await c6.update('agr-B', {}, { user: USERS.sa }); await c6.findAll(undefined, undefined, { user: USERS.sa });
    ok(c6.createUseCase.execute.calls.length === 1 && c6.updateUseCase.execute.calls.length === 1 && c6.getAllUseCase.execute.calls[0][2] === undefined, `${mode} SuperAdmin: any company's contract / agreement, unlimited list`);
    const c7 = mk(); const r7 = await refusedWith(() => c7.create({ contractId: 'contract-A' }, { user: USERS.noCo }));
    ok(mode === 'ENFORCE' ? r7 === 'TENANT_MISMATCH' && c7.createUseCase.execute.calls.length === 0 : r7 === null, `${mode} no company on the token: ${mode === 'ENFORCE' ? 'refused' : 'unchanged'}`);
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[3] Barcode list / summary: scope reaches the repository');
  for (const mode of MODES) {
    const mk = () => { const c = Object.create(BarcodeLabelController.prototype); c.entitlements = ent(mode); c.hcfRepository = { findById: async () => null }; c.barcodeLabelRepository = { findWithPagination: rec({ data: [], total: 0, page: 1, limit: 50 }), getTotalCounts: rec({ total: 0 }) }; return c; };
    for (const who of ['own', 'star']) {
      const c = mk(); await c.getList('1', '50', undefined, undefined, undefined, undefined, undefined, undefined, undefined, { user: USERS[who] }); await c.getSummary({ user: USERS[who] });
      const exp = mode === 'ENFORCE' ? A : undefined;
      ok(c.barcodeLabelRepository.findWithPagination.calls[0][0].companyId === exp && c.barcodeLabelRepository.getTotalCounts.calls[0][0] === exp, `${mode} ${who}: list + summary company filter = ${exp ? 'own' : 'none'}`);
    }
    const c = mk(); await c.getList('1', '50', undefined, undefined, undefined, undefined, undefined, undefined, undefined, { user: USERS.sa }); await c.getSummary({ user: USERS.sa });
    ok(c.barcodeLabelRepository.findWithPagination.calls[0][0].companyId === undefined && c.barcodeLabelRepository.getTotalCounts.calls[0][0] === undefined, `${mode} SuperAdmin: all companies`);
    const c2 = mk(); const r = await refusedWith(() => c2.getSummary({ user: USERS.noCo }));
    ok(mode === 'ENFORCE' ? r === 'TENANT_MISMATCH' : r === null, `${mode} no company on the token: ${mode === 'ENFORCE' ? 'refused' : 'unchanged'}`);
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[4] Dashboard KPI / chart / table / task handlers pass the caller\'s own company to the services in EVERY mode');
  for (const mode of MODES) {
    const names = [['kpiService', ['getTotalInvoices', 'getPendingInvoices', 'getTotalRevenue', 'getPendingPayments', 'getReceiptsToday']], ['chartService', ['getMonthlyRevenue', 'getPaymentStatus', 'getInvoiceAging']], ['taskService', ['getPendingApprovals', 'getPaymentOverdueAlerts']]];
    const tables = ['getRecentInvoices', 'getRecentPayments', 'getPendingReceipts'];
    const mk = () => { const c = Object.create(DashboardController.prototype); c.entitlements = ent(mode); for (const [svc, ms] of names) { c[svc] = {}; for (const m of ms) c[svc][m] = rec({}); } c.tableService = {}; for (const m of tables) c.tableService[m] = rec({}); return c; };
    for (const who of ['own', 'star', 'sa']) {
      const c = mk(); let good = true; const exp = who === 'sa' ? undefined : A; // a customer is limited to its own company in EVERY mode (customerScope); only the platform SuperAdmin is unlimited
      for (const [svc, ms] of names) for (const m of ms) { await c[m]({ user: USERS[who] }); if (c[svc][m].calls[0][0] !== exp) good = false; }
      for (const m of tables) { await c[m](undefined, { user: USERS[who] }); const call = c.tableService[m].calls[0]; if (call[0] !== 10 || call[1] !== exp) good = false; }
      ok(good, `${mode} ${who}: all 13 data handlers receive ${exp ? 'the own company' : 'no company limit'}`);
    }
    const c = mk(); const r = await refusedWith(() => c.getTotalInvoices({ user: USERS.noCo }));
    ok(r === 'FORBIDDEN' && c.kpiService.getTotalInvoices.calls.length === 0, `${mode} no company on the token: refused (403), whatever the mode`, String(r));
  }

  console.log('[4b] Dashboard KPI service: the where clauses really contain the company');
  { const calls = []; const repo = { count: async (a) => { calls.push(a); return 3; }, createQueryBuilder: () => { const qb = { _w: [], where(s, p) { qb._w.push([s, p]); return qb; }, andWhere(s, p) { qb._w.push([s, p]); return qb; }, select() { return qb; }, addSelect() { return qb; }, getRawOne: async () => ({ total: 0 }), getCount: async () => 0 }; calls.push(qb); return qb; } };
    const svc = Object.create(DashboardKpiService.prototype); svc.invoiceRepository = repo; svc.paymentRepository = repo;
    await svc.getTotalInvoices(A); await svc.getTotalInvoices(); await svc.getPendingInvoices(A); await svc.getPendingPayments(A);
    ok(calls[0].where.companyId === A && calls[1].where.companyId === undefined && calls[2].where.companyId === A && calls[3].where.companyId === A, 'count() queries carry companyId only when a scope is given');
    calls.length = 0; await svc.getTotalRevenue(A);
    ok(calls[0]._w.some(([s, p]) => /invoice\.companyId = :companyId/.test(s) && p.companyId === A), 'revenue query builder filters invoice.companyId'); }

  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[5] Reports: six unflagged reports, route-trip / missed-route / invoices (GET + POST) and export');
  for (const mode of MODES) {
    const svcs = ['hcfWasteCollectionHistoryQueryService.getReport', 'costAnalysisReportQueryService.getCostAnalysisReport', 'hcfLedgerStatementQueryService.getReport', 'operatorPcbReportQueryService.getReport', 'pcbComplianceReportQueryService.getReport', 'wasteCollectionSummaryReportQueryService.getReport'];
    const mk = () => { const c = Object.create(ReportsController.prototype); c.entitlements = ent(mode); for (const s of svcs) { const [o, m] = s.split('.'); c[o] = { [m]: rec({}) }; } c.routeTripReportQueryService = { getRouteTripReport: rec({}) }; c.missedRouteScheduleQueryService = { getMissedRouteSchedule: rec({}) }; c.invoiceReportQueryService = { getInvoiceReport: rec({}) }; return c; };
    const six = [['getHcfWasteCollectionHistoryReport', svcs[0]], ['getCostAnalysisReport', svcs[1]], ['getHcfLedgerStatementReport', svcs[2]], ['getOperatorPcbReport', svcs[3]], ['getPcbComplianceReport', svcs[4]], ['getWasteCollectionSummaryReport', svcs[5]]];
    for (const who of ['own', 'star', 'sa']) {
      const exp = who === 'sa' ? undefined : mode === 'ENFORCE' ? A : undefined;
      const c = mk(); let good = true;
      for (const [h, s] of six) { await c[h]({}, { user: USERS[who] }); const [o, m] = s.split('.'); if (c[o][m].calls[0][1] !== exp) good = false; }
      ok(good, `${mode} ${who}: the six reports receive ${exp ? 'the own company' : 'no company limit'}`);
      const c2 = mk(); await c2.getRouteTripReport({}, { user: USERS[who] }); await c2.getMissedRouteScheduleReport({}, { user: USERS[who] }); await c2.getInvoiceReport({}, { user: USERS[who] });
      ok(c2.routeTripReportQueryService.getRouteTripReport.calls[0][0].companyId === exp && c2.missedRouteScheduleQueryService.getMissedRouteSchedule.calls[0][0].companyId === exp && c2.invoiceReportQueryService.getInvoiceReport.calls[0][0].companyId === exp, `${mode} ${who}: route-trip / missed-route / invoice reports get ${exp ? 'the own company' : 'the requested company (none)'}`);
      const c3 = mk(); await c3.getInvoiceReportLegacy({}, { user: USERS[who] });
      ok(c3.invoiceReportQueryService.getInvoiceReport.calls[0][0].companyId === exp, `${mode} ${who}: legacy GET /reports/invoices without companyId is scoped the same way`);
    }
    const c4 = mk(); const r4 = await refusedWith(() => c4.getInvoiceReport({ companyId: B }, { user: USERS.own }));
    ok(mode === 'ENFORCE' ? r4 === 'TENANT_MISMATCH' && c4.invoiceReportQueryService.getInvoiceReport.calls.length === 0 : c4.invoiceReportQueryService.getInvoiceReport.calls[0][0].companyId === B, `${mode} customer asks for another company's invoice report -> ${mode === 'ENFORCE' ? '403, nothing queried (GET + POST path)' : 'unchanged'}`);
    const c5 = mk(); const r5 = await refusedWith(() => c5.getInvoiceReportLegacy({ companyId: B }, { user: USERS.star }));
    ok(mode === 'ENFORCE' ? r5 === 'TENANT_MISMATCH' : r5 === null, `${mode} customer '*' on the legacy GET with a foreign companyId -> ${mode === 'ENFORCE' ? '403' : 'unchanged'}`);
    const c6 = mk(); await c6.exportReport({ reportType: 'cost-analysis', format: 'csv', filters: {} }, { user: USERS.own }); await c6.exportReport({ reportType: 'route-trip', format: 'csv', filters: {} }, { user: USERS.own });
    ok(c6.costAnalysisReportQueryService.getCostAnalysisReport.calls[0][1] === (mode === 'ENFORCE' ? A : undefined) && c6.routeTripReportQueryService.getRouteTripReport.calls[0][0].companyId === (mode === 'ENFORCE' ? A : undefined), `${mode} POST /reports/export is scoped like the individual report endpoints`);
    const c7 = mk(); const r7 = await refusedWith(() => c7.getCostAnalysisReport({}, { user: USERS.noCo }));
    ok(mode === 'ENFORCE' ? r7 === 'TENANT_MISMATCH' : r7 === null, `${mode} no company on the token: ${mode === 'ENFORCE' ? 'refused' : 'unchanged'}`);
  }

  console.log('[5b] Report services put the company into the query (recording query builder)');
  { const where = []; const qb = { where(s, p) { where.push([s, p]); return qb; }, andWhere(s, p) { where.push([s, p]); return qb; }, orderBy() { return qb; }, addOrderBy() { return qb; }, getMany: async () => [] };
    const svc = Object.create(HcfWasteCollectionHistoryQueryService.prototype); svc.wasteTransactionRepository = { createQueryBuilder: () => qb };
    await svc.getReport({}, A);
    ok(where.some(([s, p]) => /wt\.company_id = :companyId/.test(s) && p.companyId === A), 'hcf-waste-collection-history: wt.company_id = :companyId');
    where.length = 0; await svc.getReport({});
    ok(!where.some(([s]) => /company_id/.test(s)), 'hcf-waste-collection-history: no company predicate when unscoped (SuperAdmin / OFF)'); }
  { const svc = Object.create(HcfLedgerStatementQueryService.prototype);
    svc.hcfRepository = { find: async ({ where }) => (where.companyId === A ? [{ hcfId: 'hcf-A', hcfName: 'A' }] : [{ hcfId: 'hcf-A', hcfName: 'A' }, { hcfId: 'hcf-B', hcfName: 'B' }]) };
    const r = await refusedWith(() => svc.getReport({ fromDate: '2026-01-01', toDate: '2026-01-31', hcfId: 'hcf-B' }, A));
    ok(r === 'TENANT_MISMATCH', 'ledger statement of another company\'s HCF is refused when scoped');
    const r2 = await svc.getReport({ fromDate: '2026-01-01', toDate: '2026-01-31', hcfId: '' }, A);
    ok(r2.meta.hcfOptions.length === 1 && r2.meta.hcfOptions[0].hcfId === 'hcf-A', 'HCF options list only the company\'s HCFs'); }

  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[6] Repositories: the SQL predicates (recording query builders)');
  { const log = []; const qb = () => { const q = { select() { return q; }, where(s, p) { log.push([s, p]); return q; }, andWhere(s, p) { log.push([s, p]); return q; }, innerJoin(e, a, c) { log.push(['JOIN ' + a, c]); return q; }, orderBy() { return q; }, getMany: async () => [] }; return q; };
    const repo = Object.create(AgreementRepository.prototype); repo.repository = { createQueryBuilder: () => qb() };
    await repo.findAll(undefined, undefined, A);
    ok(log.some(([s, c]) => /JOIN contract/.test(s) && /contract\.contractId = agreement\.contractId/.test(c)) && log.some(([s, p]) => /contract\.companyId = :companyId/.test(s) && p.companyId === A), 'agreements: joined to the contract, filtered by contract.companyId');
    log.length = 0; await repo.findAll();
    ok(!log.some(([s]) => /JOIN contract|companyId/.test(s)), 'agreements: no join / predicate when unscoped (agreement-number generation keeps working)'); }
  { const log = []; const q = { select() { return q; }, addSelect() { return q; }, where(s, p) { log.push([s, p]); return q; }, andWhere(s, p) { log.push([s, p]); return q; }, setParameters() { return q; }, skip() { return q; }, take() { return q; }, orderBy() { return q; }, getCount: async () => 0, getMany: async () => [], getRawOne: async () => ({}) };
    const repo = Object.create(BarcodeLabelRepository.prototype); repo.barcodeLabelRepo = { createQueryBuilder: () => q };
    await repo.findWithPagination({ page: 1, limit: 10, companyId: A });
    ok(log.some(([s, p]) => /label\.companyId = :companyId/.test(s) && p.companyId === A), 'barcode list: label.companyId = :companyId');
    log.length = 0; await repo.findWithPagination({ page: 1, limit: 10 });
    ok(!log.some(([s]) => /companyId/.test(s)), 'barcode list: no company predicate when unscoped');
    log.length = 0; await repo.getTotalCounts(A);
    ok(log.some(([s, p]) => /label\.companyId = :companyId/.test(s) && p.companyId === A), 'barcode summary: label.companyId = :companyId'); }

  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[7] Payments: record / process / manual receipt (a refusal reaches no use case)');
  for (const mode of MODES) {
    const inv = { 'inv-A': { companyId: A }, 'inv-B': { companyId: B } }; const pay = { 'pay-A': { companyId: A }, 'pay-B': { companyId: B } };
    const mk = () => { const c = Object.create(PaymentController.prototype); c.entitlements = ent(mode); c.invoiceRepository = { findById: async (id) => inv[id] || null }; c.paymentRepository = { findById: async (id) => pay[id] || null };
      const stop = new Error('REACHED_USE_CASE'); c.recordPaymentUseCase = { execute: rec(() => { throw stop; }) }; c.processPaymentUseCase = { execute: rec(() => { throw stop; }) }; c.createManualReceiptUseCase = { execute: rec(() => { throw stop; }) }; return c; };
    const reached = async (fn) => { try { await fn(); return 'DONE'; } catch (e) { if (e && e.message === 'REACHED_USE_CASE') return 'REACHED'; if (e && e.getStatus && e.getStatus() === 403) return 'REFUSED'; return 'ERR:' + (e && e.message); } };
    for (const who of ['own', 'star']) {
      const c = mk(); ok(await reached(() => c.recordPayment({ invoiceId: 'inv-B' }, { user: USERS[who] })) === (mode === 'ENFORCE' ? 'REFUSED' : 'REACHED'), `${mode} ${who}: POST /payments/record on another company's invoice -> ${mode === 'ENFORCE' ? 'refused before the use case' : 'unchanged'}`);
      const c1 = mk(); ok(await reached(() => c1.recordPayment({ invoiceId: 'inv-A' }, { user: USERS[who] })) === 'REACHED', `${mode} ${who}: own invoice reaches the use case`);
      const c2 = mk(); ok(await reached(() => c2.processPayment({ companyId: A, invoiceAllocations: [{ invoiceId: 'inv-A' }, { invoiceId: 'inv-B' }] }, { user: USERS[who] })) === (mode === 'ENFORCE' ? 'REFUSED' : 'REACHED'), `${mode} ${who}: POST /payments allocating to another company's invoice -> ${mode === 'ENFORCE' ? 'refused' : 'unchanged'}`);
      const c2b = mk(); ok(await reached(() => c2b.processPayment({ companyId: B, invoiceAllocations: [] }, { user: USERS[who] })) === (mode === 'ENFORCE' ? 'REFUSED' : 'REACHED'), `${mode} ${who}: POST /payments for another company -> ${mode === 'ENFORCE' ? 'refused' : 'unchanged'}`);
      const c3 = mk(); ok(await reached(() => c3.createManualReceipt({ paymentId: 'pay-B' }, { user: USERS[who] })) === (mode === 'ENFORCE' ? 'REFUSED' : 'REACHED'), `${mode} ${who}: POST /payments/receipts/manual for another company's payment -> ${mode === 'ENFORCE' ? 'refused' : 'unchanged'}`);
      const c4 = mk(); ok(await reached(() => c4.createManualReceipt({ paymentId: 'pay-A' }, { user: USERS[who] })) === 'REACHED', `${mode} ${who}: own payment reaches the use case`);
    }
    const c5 = mk(); ok(await reached(() => c5.recordPayment({ invoiceId: 'inv-B' }, { user: USERS.sa })) === 'REACHED' && await reached(() => mk().createManualReceipt({ paymentId: 'pay-B' }, { user: USERS.sa })) === 'REACHED', `${mode} SuperAdmin: any company's invoice / payment`);
    const c6 = mk(); ok(await reached(() => c6.recordPayment({ invoiceId: 'inv-A' }, { user: USERS.noCo })) === (mode === 'ENFORCE' ? 'REFUSED' : 'REACHED'), `${mode} no company on the token: ${mode === 'ENFORCE' ? 'refused' : 'unchanged'}`);
    const c7 = mk(); ok(await reached(() => c7.recordPayment({ invoiceId: 'unknown' }, { user: USERS.own })) === 'REACHED', `${mode} unknown invoice id: the existing use case answers (behaviour unchanged)`);
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[8] Batch posting + bulk PDF: one foreign invoice refuses the whole request, nothing is posted / queued');
  for (const mode of MODES) {
    const inv = { 'inv-A1': { companyId: A }, 'inv-A2': { companyId: A }, 'inv-B1': { companyId: B } };
    const mkBatch = () => { const c = Object.create(BatchController.prototype); c.entitlements = ent(mode);
      c.batchService = { findInvoiceOwners: async (ids) => new Map(ids.filter((i) => inv[i]).map((i) => [i, inv[i].companyId])), postDraftInvoices: rec({ success: 1, failed: 0, invoiceIds: [] }) }; return c; };
    for (const who of ['own', 'star']) {
      const c = mkBatch(); const r = await refusedWith(() => c.postDraftInvoices({ invoiceIds: ['inv-A1', 'inv-B1', 'inv-A2'], invoiceDate: '2026-01-01' }, { user: USERS[who] }));
      ok(mode === 'ENFORCE' ? r === 'TENANT_MISMATCH' && c.batchService.postDraftInvoices.calls.length === 0 : r === null && c.batchService.postDraftInvoices.calls.length === 1, `${mode} ${who}: mixed own + foreign invoices -> ${mode === 'ENFORCE' ? 'whole request refused, NOTHING posted' : 'unchanged'}`);
      const c2 = mkBatch(); await c2.postDraftInvoices({ invoiceIds: ['inv-A1', 'inv-A2'], invoiceDate: '2026-01-01' }, { user: USERS[who] });
      ok(c2.batchService.postDraftInvoices.calls.length === 1, `${mode} ${who}: own invoices are posted`);
    }
    const c3 = mkBatch(); await c3.postDraftInvoices({ invoiceIds: ['inv-B1', 'inv-A1'], invoiceDate: '2026-01-01' }, { user: USERS.sa });
    ok(c3.batchService.postDraftInvoices.calls.length === 1, `${mode} SuperAdmin: may post any company's invoices`);
    const c4 = mkBatch(); const r4 = await refusedWith(() => c4.postDraftInvoices({ invoiceIds: ['inv-A1'], invoiceDate: '2026-01-01' }, { user: USERS.noCo }));
    ok(mode === 'ENFORCE' ? r4 === 'TENANT_MISMATCH' && c4.batchService.postDraftInvoices.calls.length === 0 : c4.batchService.postDraftInvoices.calls.length === 1, `${mode} no company on the token: ${mode === 'ENFORCE' ? 'refused' : 'unchanged'}`);

    const mkPdf = () => { const c = Object.create(InvoiceController.prototype); c.entitlements = ent(mode);
      c.getInvoiceUseCase = { execute: async (id) => { if (!inv[id]) throw new Error('not found'); return inv[id]; } }; c.invoiceQueueService = { addBulkJob: rec({ jobId: 'j1' }) }; return c; };
    for (const who of ['own', 'star']) {
      const c = mkPdf(); const r = await refusedWith(() => c.createBulkPdfJob({ invoiceIds: ['inv-A1', 'inv-B1'] }, { user: USERS[who] }));
      ok(mode === 'ENFORCE' ? r === 'TENANT_MISMATCH' && c.invoiceQueueService.addBulkJob.calls.length === 0 : r === null && c.invoiceQueueService.addBulkJob.calls.length === 1, `${mode} ${who}: bulk PDF with a foreign invoice -> ${mode === 'ENFORCE' ? 'refused, no job queued' : 'unchanged'}`);
      const c2 = mkPdf(); await c2.createBulkPdfJob({ invoiceIds: ['inv-A1', 'inv-A2', 'unknown'] }, { user: USERS[who] });
      ok(c2.invoiceQueueService.addBulkJob.calls.length === 1, `${mode} ${who}: own (and unknown) invoice ids are queued as before`);
    }
    const c5 = mkPdf(); await c5.createBulkPdfJob({ invoiceIds: ['inv-B1'] }, { user: USERS.sa });
    ok(c5.invoiceQueueService.addBulkJob.calls.length === 1, `${mode} SuperAdmin: any company's invoices`);
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[9] Financial balance bulk upload: preview maps and execute ownership');
  for (const mode of MODES) {
    const companies = [{ companyId: A, companyCode: 'CA' }, { companyId: B, companyCode: 'CB' }];
    const hcfs = [{ hcfId: 'h-A', hcfCode: 'H1', companyId: A }, { hcfId: 'h-B', hcfCode: 'H1', companyId: B }];
    const mk = () => { const c = Object.create(FinBalanceController.prototype); c.entitlements = ent(mode); c.seen = {};
      c.companyRepository = { findAll: async () => companies }; c.hcfRepository = { findAll: async () => hcfs, findById: async (id) => hcfs.find((h) => h.hcfId === id) || null };
      c.finBalanceRepository = { findById: async (id) => (id === 'fb-A' ? { companyId: A } : id === 'fb-B' ? { companyId: B } : null) };
      c.excelParserService = { parseFinBalanceExcel: () => [], mapExcelRowsToDto: async (rows, cm, hm) => { c.seen = { companies: [...cm.keys()], hcfs: [...hm.entries()] }; return { valid: [], errors: [] }; } };
      c.bulkUploadFinBalanceUseCase = { preview: rec({ inserts: [], updates: [], errors: [] }), execute: rec({ created: [], updated: [] }) }; c.toResponseDto = async (x) => x; return c; };
    for (const who of ['own', 'star']) {
      const c = mk(); await c.previewBulkUpload({ buffer: Buffer.alloc(0), originalname: 'x.xlsx', mimetype: 'x' }, { user: USERS[who] });
      const exp = mode === 'ENFORCE';
      ok(exp ? c.seen.companies.join() === 'CA' && c.seen.hcfs.length === 1 && c.seen.hcfs[0][1] === 'h-A' : c.seen.companies.length === 2 && c.seen.hcfs.length === 1, `${mode} ${who}: preview maps ${exp ? 'contain only the own company and its HCFs (code H1 resolves to the own HCF)' : 'unchanged'}`);
    }
    const c0 = mk(); await c0.previewBulkUpload({ buffer: Buffer.alloc(0), originalname: 'x.xlsx', mimetype: 'x' }, { user: USERS.sa });
    ok(c0.seen.companies.length === 2, `${mode} SuperAdmin: preview sees every company`);
    const exec = async (who, preview) => { const c = mk(); const r = await refusedWith(() => c.executeBulkUpload({ preview }, { user: USERS[who] })); return { c, r }; };
    for (const who of ['own', 'star']) {
      let t = await exec(who, { inserts: [{ companyId: B, hcfId: 'h-B' }], updates: [] });
      ok(mode === 'ENFORCE' ? t.r === 'TENANT_MISMATCH' && t.c.bulkUploadFinBalanceUseCase.execute.calls.length === 0 : t.c.bulkUploadFinBalanceUseCase.execute.calls.length === 1, `${mode} ${who}: execute with a foreign company -> ${mode === 'ENFORCE' ? 'refused, nothing written' : 'unchanged'}`);
      t = await exec(who, { inserts: [{ companyId: A, hcfId: 'h-B' }], updates: [] });
      ok(mode === 'ENFORCE' ? t.r === 'TENANT_MISMATCH' && t.c.bulkUploadFinBalanceUseCase.execute.calls.length === 0 : t.c.bulkUploadFinBalanceUseCase.execute.calls.length === 1, `${mode} ${who}: own company but another company's HCF -> ${mode === 'ENFORCE' ? 'refused, nothing written' : 'unchanged'}`);
      t = await exec(who, { inserts: [{ companyId: A, hcfId: 'h-A' }], updates: [{ finBalanceId: 'fb-B', data: { companyId: A, hcfId: 'h-A' } }] });
      ok(mode === 'ENFORCE' ? t.r === 'TENANT_MISMATCH' && t.c.bulkUploadFinBalanceUseCase.execute.calls.length === 0 : t.c.bulkUploadFinBalanceUseCase.execute.calls.length === 1, `${mode} ${who}: update of another company's balance record -> ${mode === 'ENFORCE' ? 'refused, even though the first insert was valid (no partial write)' : 'unchanged'}`);
      t = await exec(who, { inserts: [{ companyId: A, hcfId: 'h-A' }], updates: [{ finBalanceId: 'fb-A', data: { companyId: A, hcfId: 'h-A' } }] });
      ok(t.r === null && t.c.bulkUploadFinBalanceUseCase.execute.calls.length === 1, `${mode} ${who}: a fully own upload is executed`);
    }
    const t2 = await exec('sa', { inserts: [{ companyId: B, hcfId: 'h-B' }], updates: [{ finBalanceId: 'fb-B', data: { companyId: B, hcfId: 'h-B' } }] });
    ok(t2.r === null && t2.c.bulkUploadFinBalanceUseCase.execute.calls.length === 1, `${mode} SuperAdmin: may upload for any company`);
    const t3 = await exec('noCo', { inserts: [{ companyId: A, hcfId: 'h-A' }], updates: [] });
    ok(mode === 'ENFORCE' ? t3.r === 'TENANT_MISMATCH' && t3.c.bulkUploadFinBalanceUseCase.execute.calls.length === 0 : t3.c.bulkUploadFinBalanceUseCase.execute.calls.length === 1, `${mode} no company on the token: ${mode === 'ENFORCE' ? 'refused' : 'unchanged'}`);
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[10] DELETE /companies/:id is the Application Team SuperAdmin only (every mode)');
  for (const who of ['own', 'star', 'noCo', 'sa']) {
    const c = Object.create(CompanyController.prototype); c.configService = config; c.deleteCompanyUseCase = { execute: rec(undefined) }; c.companyRepository = { getEntityById: async () => ({ companyId: A }) }; c.entityToResponseDto = (x) => x; c.dtoWithLogo = async (x) => x;
    let r; try { await c.remove(A, { user: USERS[who] }); r = 'DONE'; } catch (e) { r = e && e.getStatus ? e.getStatus() : 'ERR:' + e.message; }
    const allowed = who === 'sa';
    ok(allowed ? c.deleteCompanyUseCase.execute.calls.length === 1 : r === 403 && c.deleteCompanyUseCase.execute.calls.length === 0, `${who}: ${allowed ? 'may delete (use case reached)' : 'refused 403, nothing deleted'}`, String(r));
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[11] HCF amendments: list scope, HCF ownership on create, repository query');
  for (const mode of MODES) {
    const owners = new Map([['hcf-A', A], ['hcf-B', B]]);
    const mk = () => { const c = Object.create(HcfAmendmentController.prototype); c.entitlements = ent(mode);
      c.ownership = { ownersOfRefs: async (kind, ids) => new Map(ids.filter((i) => owners.has(i)).map((i) => [i, owners.get(i)])) };
      c.createHcfAmendmentUseCase = { execute: rec({}) }; c.getAllHcfAmendmentsUseCase = { execute: rec([]) }; c.toResponseDto = (x) => x; return c; };
    for (const who of ['own', 'star']) {
      const c = mk(); await c.findAll(undefined, undefined, { user: USERS[who] });
      ok(c.getAllHcfAmendmentsUseCase.execute.calls[0][2] === (mode === 'ENFORCE' ? A : undefined), `${mode} ${who}: GET /hcf-amendments is limited to the own company only in ENFORCE`);
      const c1 = mk(); const r1 = await refusedWith(() => c1.findAll('hcf-B', undefined, { user: USERS[who] }));
      ok(mode === 'ENFORCE' ? r1 === 'TENANT_MISMATCH' && c1.getAllHcfAmendmentsUseCase.execute.calls.length === 0 : r1 === null, `${mode} ${who}: filtering by another company's HCF -> ${mode === 'ENFORCE' ? '403, nothing queried' : 'unchanged'}`);
      const c2 = mk(); await c2.findAll('hcf-A', undefined, { user: USERS[who] });
      ok(c2.getAllHcfAmendmentsUseCase.execute.calls.length === 1, `${mode} ${who}: own HCF filter works`);
      const c3 = mk(); const r3 = await refusedWith(() => c3.create({ hcfId: 'hcf-B' }, { user: USERS[who] }));
      ok(mode === 'ENFORCE' ? r3 === 'TENANT_MISMATCH' && c3.createHcfAmendmentUseCase.execute.calls.length === 0 : r3 === null && c3.createHcfAmendmentUseCase.execute.calls.length === 1, `${mode} ${who}: amendment on another company's HCF -> ${mode === 'ENFORCE' ? 'refused, nothing created' : 'unchanged'}`);
      const c4 = mk(); await c4.create({ hcfId: 'hcf-A' }, { user: USERS[who] });
      ok(c4.createHcfAmendmentUseCase.execute.calls.length === 1, `${mode} ${who}: amendment on own HCF is created`);
    }
    const c5 = mk(); await c5.create({ hcfId: 'hcf-B' }, { user: USERS.sa }); await c5.findAll('hcf-B', undefined, { user: USERS.sa });
    ok(c5.createHcfAmendmentUseCase.execute.calls.length === 1 && c5.getAllHcfAmendmentsUseCase.execute.calls[0][2] === undefined, `${mode} SuperAdmin: any HCF, unlimited list`);
    const c6 = mk(); const r6 = await refusedWith(() => c6.findAll(undefined, undefined, { user: USERS.noCo }));
    ok(mode === 'ENFORCE' ? r6 === 'TENANT_MISMATCH' : r6 === null, `${mode} no company on the token: ${mode === 'ENFORCE' ? 'refused' : 'unchanged'}`);
    const c7 = mk(); await c7.create({ hcfId: 'unknown-hcf' }, { user: USERS.own });
    ok(c7.createHcfAmendmentUseCase.execute.calls.length === 1, `${mode} unknown HCF id: the use case answers as before`);
  }
  { const uc = Object.create(GetAllHcfAmendmentsUseCase.prototype); const repoCalls = [];
    uc.hcfAmendmentRepository = { findForCompany: async (...a) => { repoCalls.push(['company', ...a]); return []; }, findByHcf: async (...a) => { repoCalls.push(['hcf', ...a]); return []; }, findAll: async () => { repoCalls.push(['all']); return []; }, findAllActive: async () => { repoCalls.push(['active']); return []; } };
    await uc.execute('h', false, A); await uc.execute('h'); await uc.execute(undefined, true); await uc.execute();
    ok(repoCalls[0][0] === 'company' && repoCalls[0][1] === A && repoCalls[0][2].hcfId === 'h' && repoCalls[1][0] === 'hcf' && repoCalls[2][0] === 'active' && repoCalls[3][0] === 'all', 'use case: scoped call goes to findForCompany, unscoped calls keep the old repository methods'); }
  { const log = []; const qb = { innerJoin(e, a, c) { log.push(['JOIN ' + a, c]); return qb; }, where(s, p) { log.push([s, p]); return qb; }, andWhere(s, p) { log.push([s, p]); return qb; }, orderBy() { return qb; }, addOrderBy() { return qb; }, getMany: async () => [] };
    const repo = Object.create(HcfAmendmentRepository.prototype); repo.hcfAmendmentRepo = { createQueryBuilder: () => qb };
    await repo.findForCompany(A, { hcfId: 'h1', activeOnly: true });
    ok(log.some(([s, c]) => /JOIN hcf/.test(s) && /hcf\.hcfId = a\.hcfId/.test(c)) && log.some(([s, p]) => /hcf\.companyId = :companyId/.test(s) && p.companyId === A) && log.some(([s]) => /a\.hcfId = :hcfId/.test(s)) && log.some(([s]) => /a\.status = :status/.test(s)), 'repository: amendments joined to hcfs and filtered by hcf.companyId (+ hcfId / active filters)'); }

  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[12] Body-supplied record ids (hcfId, routeId, vehicleId, contractId, invoiceId, ...) are ownership checked by the interceptor');
  { const ref = { hcf: { 'hcf-A': A, 'hcf-B': B }, route: { 'route-A': A, 'route-B': B }, fleet: { 'veh-A': A, 'veh-B': B }, user: { 'user-A': A, 'user-B': B }, role: { 'role-A': A, 'role-B': B, 'role-shared': null },
      equipment: { 'eq-A': A, 'eq-B': B }, frequency: { 'fq-A': A, 'fq-B': B }, contract: { 'con-A': A, 'con-B': B }, invoice: { 'inv-A': A, 'inv-B': B }, payment: { 'pay-A': A, 'pay-B': B }, 'route-assignment': { 'ra-A': A, 'ra-B': B } };
    const ownership = { ownersOfRefs: async (kind, ids) => { const m = new Map(); for (const i of ids) if (ref[kind] && Object.prototype.hasOwnProperty.call(ref[kind], i)) m.set(i, ref[kind][i]); return m; }, ownerOf: async () => undefined, fleetCompany: async () => undefined, fleetCompanies: async () => new Map(), isHcfPrincipal: async () => false };
    const ROUTES = [['POST', '/route-assignments'], ['PUT', '/route-assignments/:id'], ['POST', '/barcode-labels'], ['POST', '/contracts'], ['POST', '/invoices/generate'], ['POST', '/route-hcf'], ['POST', '/routes'], ['POST', '/users'], ['POST', '/waste-collections'], ['POST', '/autoclave-registers']];
    const mkIc = (mode) => { const e = ent(mode); const map = new Map(ROUTES.map(([m, r]) => [`${m} ${r}`, { httpMethod: m, routePattern: r, controller: 'x', featureCodes: null, tenantMode: null, tenantParam: null, bodyHasCompany: false, queryHasCompany: false }]));
      e.getEndpointMap = async () => map; e.recordCoverage = () => {}; e.isEntitled = async () => true;
      return { e, ic: new EntitlementInterceptor(e, ownership) }; };
    const call = async (mode, user, method, route, body) => { const { e, ic } = mkIc(mode);
      const ctx = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ user, method, route: { path: route }, body, params: {}, query: {} }) }) };
      let r; try { await lastValueFrom(ic.intercept(ctx, { handle: () => of('OK') })); r = 'PASS'; } catch (ex) { r = ex && ex.getStatus && ex.getStatus() === 403 && ex.getResponse().code === 'TENANT_MISMATCH' ? 'DENY' : 'ERR:' + (ex && ex.message); }
      return { r, e }; };
    const CASES = [
      ['POST', '/route-assignments', { routeId: 'route-B', vehicleId: 'veh-A', driverId: 'user-A' }, 'routeId of another company'],
      ['POST', '/route-assignments', { routeId: 'route-A', vehicleId: 'veh-B', driverId: 'user-A' }, 'vehicleId (fleet) of another company'],
      ['POST', '/route-assignments', { routeId: 'route-A', vehicleId: 'veh-A', driverId: 'user-B' }, 'driverId (user) of another company'],
      ['POST', '/route-assignments', { routeId: 'route-A', vehicleId: 'veh-A', driverId: 'user-A', pickerId: 'user-A', supervisorId: 'user-B' }, 'supervisorId of another company'],
      ['PUT', '/route-assignments/:id', { pickerId: 'user-B' }, 'pickerId on UPDATE'],
      ['POST', '/barcode-labels', { companyId: A, hcfId: 'hcf-B' }, 'own companyId but another company\'s hcfId'],
      ['POST', '/contracts', { companyId: A, hcfId: 'hcf-B' }, 'contract on another company\'s HCF'],
      ['POST', '/invoices/generate', { hcfIds: ['hcf-A', 'hcf-B'] }, 'hcfIds array with one foreign HCF'],
      ['POST', '/route-hcf', { routeId: 'route-A', hcfId: 'hcf-B' }, 'route-HCF mapping to a foreign HCF'],
      ['POST', '/routes', { frequencyId: 'fq-B' }, 'frequencyId of another company'],
      ['POST', '/users', { userRoleId: 'role-B' }, 'role of another company assigned to a user'],
      ['POST', '/waste-collections', { hcfId: 'hcf-A', routeAssignmentId: 'ra-B' }, 'routeAssignmentId of another company'],
      ['POST', '/autoclave-registers', { equipmentId: 'eq-B' }, 'equipmentId of another company'],
    ];
    for (const mode of MODES) {
      for (const [m, r, body, label] of CASES) {
        for (const who of ['own', 'star']) {
          const x = await call(mode, USERS[who], m, r, { ...body });
          const exp = mode === 'ENFORCE' ? 'DENY' : 'PASS';
          ok(x.r === exp, `${mode} ${who}: ${m} ${r} with ${label} -> ${exp === 'DENY' ? '403 TENANT_MISMATCH' : 'passes (unchanged)'}`, x.r);
          if (mode === 'SHADOW') ok(x.e.shadow.some((s) => s.reason === 'TENANT_MISMATCH'), `SHADOW ${who}: ${label} is recorded`);
        }
        const sa = await call(mode, USERS.sa, m, r, { ...body });
        ok(sa.r === 'PASS' && sa.e.shadow.length === 0, `${mode} SuperAdmin: ${m} ${r} with ${label} -> allowed, not recorded`);
      }
      const goods = [['POST', '/route-assignments', { routeId: 'route-A', vehicleId: 'veh-A', driverId: 'user-A', pickerId: 'user-A', supervisorId: 'user-A' }], ['POST', '/invoices/generate', { hcfIds: ['hcf-A'] }], ['POST', '/users', { userRoleId: 'role-A' }], ['POST', '/users', { userRoleId: 'role-shared' }], ['POST', '/routes', { frequencyId: 'fq-A' }], ['POST', '/barcode-labels', { companyId: A, hcfId: 'hcf-A' }]];
      for (const [m, r, body] of goods) for (const who of ['own', 'star']) ok((await call(mode, USERS[who], m, r, body)).r === 'PASS', `${mode} ${who}: ${m} ${r} ${JSON.stringify(Object.keys(body))} with own (or shared, ownerless) records -> passes`);
      ok((await call(mode, USERS.own, 'POST', '/routes', { frequencyId: 'unknown-id' })).r === 'PASS', `${mode} unknown ids are left to the controller (404 / 400 as before)`);
      ok((await call(mode, USERS.own, 'POST', '/users', { userRoleId: null, hcfId: undefined })).r === 'PASS', `${mode} null / missing references are ignored`);
      ok((await call(mode, USERS.own, 'POST', '/users', { userId: 'user-B' })).r === 'PASS', `${mode} 'userId' is deliberately not treated as a reference (also used by HCF accounts)`);
    }
    const reg = Object.keys(BODY_REF_FIELDS); const kinds = new Set(Object.values(BODY_REF_FIELDS));
    ok(kinds.size === Object.keys(BODY_REF_SOURCES).length && [...kinds].every((k) => BODY_REF_SOURCES[k] && /^[a-z_]+$/.test(BODY_REF_SOURCES[k].table) && /^[a-z_]+$/.test(BODY_REF_SOURCES[k].pk)), `reference registry: ${reg.length} body fields map to ${kinds.size} kinds with plain table / key names`);
    // the lookup SQL itself (recording master / transaction data sources)
    const sqlLog = []; const mkDs = (name) => ({ query: async (sql, params) => { sqlLog.push([name, sql, params]); return [{ id: 'x', company_id: A }]; } });
    const os = Object.create(TenantOwnershipService.prototype); os.sources = { master: mkDs('master'), transaction: mkDs('transaction') }; os.logger = { debug() {} };
    const m1 = await os.ownersOfRefs('hcf', ['x', 'x']); const m2 = await os.ownersOfRefs('invoice', ['y']); const m3 = await os.ownersOfRefs('role', []);
    ok(sqlLog.length === 2 && sqlLog[0][0] === 'master' && /FROM "hcfs" WHERE "hcf_id" = ANY\(\$1::uuid\[\]\)/.test(sqlLog[0][1]) && sqlLog[0][2][0].length === 1 && sqlLog[1][0] === 'transaction' && /FROM "invoices" WHERE "invoice_id" = ANY/.test(sqlLog[1][1]) && m1.get('x') === A && m3.size === 0, 'ownership lookup: one parameterised query per kind against the right database; duplicates removed; empty input makes no query'); }

  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[13] GET /dashboard/user-overrides/:userId');
  for (const mode of MODES) {
    const owners = new Map([['user-A', A], ['user-B', B]]);
    const mk = () => { const c = Object.create(DashboardController.prototype); c.entitlements = ent(mode); c.ownership = { ownersOfRefs: async (k, ids) => new Map(ids.filter((i) => owners.has(i)).map((i) => [i, owners.get(i)])) }; return c; };
    for (const who of ['own', 'star']) {
      const r = await refusedWith(() => mk().getUserOverrides('user-B', { user: USERS[who] }));
      ok(mode === 'ENFORCE' ? r === 'TENANT_MISMATCH' : r === null, `${mode} ${who}: another company's user -> ${mode === 'ENFORCE' ? '403' : 'unchanged'}`);
      const r2 = await mk().getUserOverrides('user-A', { user: USERS[who] });
      ok(r2.success === true && r2.data.userId === 'user-A', `${mode} ${who}: a user of the own company is answered`);
    }
    const r3 = await mk().getUserOverrides('user-B', { user: USERS.sa });
    ok(r3.success === true, `${mode} SuperAdmin: any company's user`);
    const r4 = await mk().getUserOverrides(SA_ID, { user: USERS.own });
    ok(r4.success === true, `${mode} an id that is not in the users table (e.g. the SuperAdmin identity) is answered as before`);
    const e = ent(mode); const c5 = mk(); c5.entitlements = e; await c5.getUserOverrides('user-B', { user: USERS.own }).catch(() => {});
    if (mode === 'SHADOW') ok(e.shadow.some((s) => s.reason === 'TENANT_MISMATCH'), 'SHADOW: the foreign read is recorded');
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  console.log('[14] Dashboard configuration is GLOBAL (one row per role name): only the Application Team SuperAdmin may write it');
  const WHO = {
    ...USERS,
    customerNamedSuperadmin: { userId: 'c-sa', userName: 'superadmin', email: 'superadmin@medi-waste.io', companyId: A, permissions: ['DASHBOARD_CONFIG_UPDATE'], roles: ['admin'] },
    customerSuperRole: { userId: 'c-role', userName: 'boss', companyId: A, permissions: ['DASHBOARD_CONFIG_UPDATE'], roles: ['superadmin', 'SUPER_ADMIN'] },
    customerWithPermission: { userId: 'c-perm', userName: 'dash', companyId: A, permissions: ['DASHBOARD_CONFIG_UPDATE', 'DASHBOARD_VIEW'] },
    superadminIdOnCustomerToken: { userId: SA_ID, userName: 'superadmin', companyId: A, permissions: ['*'] },
    superadminNoCompany: { userId: SA_ID, userName: 'superadmin', permissions: ['*'] },
  };
  for (const mode of MODES) {
    const mk = () => { const c = Object.create(DashboardController.prototype); c.entitlements = ent(mode);
      c.dashboardService = { updateDashboardConfig: rec({ role: 'x', widgets: [] }), getDashboardConfig: rec({ role: 'x', widgets: [] }) }; return c; };
    const attempt = async (c, fn) => { try { await fn(c); return 'DONE'; } catch (e) { return e && e.getStatus && e.getStatus() === 403 ? 'REFUSED' : 'ERR:' + (e && e.message); } };
    const put = (who) => (c) => c.updateDashboardConfig('manager', { widgets: [] }, { user: WHO[who] });
    const post = (who) => (c) => c.createOrUpdateDashboardConfig({ role: 'manager', widgets: [] }, { user: WHO[who] });
    for (const who of ['own', 'star', 'customerNamedSuperadmin', 'customerSuperRole', 'customerWithPermission', 'superadminIdOnCustomerToken', 'superadminNoCompany', 'noCo']) {
      for (const [label, fn] of [['PUT /dashboard/config/:role', put], ['POST /dashboard/config', post]]) {
        const c = mk(); const r = await attempt(c, fn(who));
        ok(r === 'REFUSED' && c.dashboardService.updateDashboardConfig.calls.length === 0, `${mode} ${who}: ${label} -> 403, nothing saved`, r);
      }
    }
    for (const [label, fn] of [['PUT /dashboard/config/:role', put], ['POST /dashboard/config', post]]) {
      const c = mk(); const r = await attempt(c, fn('sa'));
      ok(r === 'DONE' && c.dashboardService.updateDashboardConfig.calls.length === 1 && c.dashboardService.updateDashboardConfig.calls[0][0] === 'manager', `${mode} genuine SuperAdmin: ${label} saves the configuration`, r);
    }
    for (const who of ['own', 'star', 'customerWithPermission', 'sa']) {
      const c = mk(); const r = await c.getDashboardConfig('manager', undefined).then(() => 'DONE', (e) => 'ERR:' + e.message);
      ok(r === 'DONE' && c.dashboardService.getDashboardConfig.calls.length === 1, `${mode} ${who}: GET /dashboard/config/:role (viewing the customer dashboard) is unchanged`);
    }
  }

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
