// REAL SQL validation of the tenant-isolation queries on PGlite (an in-memory PostgreSQL 16 engine), with TypeORM running the REAL
// entities, repositories and services of the compiled backend. The schema is created from the real entities (synchronize) in two
// isolated in-memory databases (master / transaction); every row is synthetic. No database server, no dev / production data.
// For test convenience only, NOT NULL / foreign-key constraints of the synthetic tables are relaxed AFTER the schema is created, so a
// row needs only the columns that matter for the query under test (this does not change any query).
// Env: DIST = compiled backend, BE = backend folder, PGLITE = PGlite package folder (or NODE_PATH).
require('reflect-metadata');
const fs = require('fs'), path = require('path');
const D = process.env.DIST, BE = process.env.BE;
const REQ = (p) => require(D + p);
const { createDataSource } = require(BE + '/test/entitlements/pglite-typeorm');

let pass = 0, fail = 0, blocked = 0;
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : x); };
const blockedNote = (n, why) => { blocked++; console.log('  BLOCKED', n, '-', why); };

const u = (p, n) => `${p}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = u('a', 1), B = u('b', 1);
const SA_ID = '00000000-0000-0000-0000-000000000001', SYS = '00000000-0000-0000-0000-000000000000';

function entitiesIn(dir, kind) {
  const out = [];
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/\.entity\.js$/.test(f.name) && p.replace(/\\/g, '/').includes('/infrastructure/' + kind + '/')) { try { for (const v of Object.values(require(p))) if (typeof v === 'function' && /Entity$/.test(v.name) && !out.includes(v)) out.push(v); } catch { /* not loadable alone */ } } } };
  walk(dir); return out;
}
const RELAX = `DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT conrelid::regclass AS t, conname FROM pg_constraint WHERE contype = 'f' LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.t, r.conname); END LOOP;
  FOR r IN SELECT c.table_name, c.column_name FROM information_schema.columns c WHERE c.table_schema = 'public' AND c.is_nullable = 'NO' AND c.column_default IS NULL
    AND NOT EXISTS (SELECT 1 FROM information_schema.key_column_usage k JOIN information_schema.table_constraints t ON t.constraint_name = k.constraint_name AND t.table_name = k.table_name WHERE t.constraint_type = 'PRIMARY KEY' AND k.table_name = c.table_name AND k.column_name = c.column_name)
  LOOP EXECUTE format('ALTER TABLE %I ALTER COLUMN %I DROP NOT NULL', r.table_name, r.column_name); END LOOP; END $$;`;

const config = { get: (k) => (k === 'app' ? { superAdmin: { userId: SA_ID, username: 'superadmin', email: 'superadmin@medi-waste.io' } } : undefined) };
const { EntitlementService } = REQ('/modules/entitlement/application/entitlement.service');
const mkEnt = (tenantMode) => { const e = Object.create(EntitlementService.prototype); e.config = config; e.shadow = []; e.getModes = async () => ({ mode: 'OFF', tenantMode }); e.recordShadow = (x) => e.shadow.push(x); return e; };
const USERS = { own: { userId: 'u-a', companyId: A, permissions: ['*'] }, sa: { userId: SA_ID, companyId: SYS, permissions: ['*'] } };
const refused = async (fn) => { try { await fn(); return false; } catch (e) { return !!(e && e.getStatus && e.getStatus() === 403); } };

(async () => {
  const master = await createDataSource('master', entitiesIn(D + '/modules', 'persistence'));
  const trans = await createDataSource('transaction', entitiesIn(D + '/modules', 'transaction'));
  await master.db.exec(RELAX); await trans.db.exec(RELAX);
  const M = master.ds, T = trans.ds;
  console.log(`schema created from the real entities: master ${M.entityMetadatas.length} tables, transaction ${T.entityMetadatas.length} tables`);
  const E = (mod, name) => REQ('/modules/' + mod)[name];
  const insert = (ds, Entity, rows) => ds.getRepository(Entity).insert(rows);
  const now = new Date(), today = now.toISOString().slice(0, 10);

  // ----------------------------------------------------------------------------------------------------------- synthetic data
  const InvoiceEntity = E('invoice/infrastructure/transaction/invoice.entity', 'InvoiceEntity');
  const PaymentEntity = E('payment/infrastructure/transaction/payment.entity', 'PaymentEntity');
  const ContractEntity = E('contract/infrastructure/transaction/contract.entity', 'ContractEntity');
  const AgreementEntity = E('agreement/infrastructure/transaction/agreement.entity', 'AgreementEntity');
  const BarcodeLabelEntity = E('barcode-label/infrastructure/transaction/barcode-label.entity', 'BarcodeLabelEntity');
  const WasteTransactionEntity = E('waste-transaction/infrastructure/transaction/waste-transaction.entity', 'WasteTransactionEntity');
  const VwcEntity = E('vehicle-waste-collection/infrastructure/transaction/vehicle-waste-collection.entity', 'VehicleWasteCollectionEntity');
  const RouteAssignmentEntity = E('route-assignment/infrastructure/transaction/route-assignment.entity', 'RouteAssignmentEntity');
  const FinBalanceEntity = E('fin-balance/infrastructure/transaction/fin-balance.entity', 'FinBalanceEntity');
  const ReceiptEntity = E('payment/infrastructure/transaction/receipt.entity', 'ReceiptEntity');
  const HcfEntity = E('hcf/infrastructure/persistence/hcf.entity', 'HcfEntity');
  const HcfAmendmentEntity = E('hcf-amendment/infrastructure/persistence/hcf-amendment.entity', 'HcfAmendmentEntity');
  const FleetEntity = E('fleet/infrastructure/persistence/fleet.entity', 'FleetEntity');

  const id = { hcfA: u('1', 1), hcfB: u('1', 2), fleetA: u('2', 1), fleetB: u('2', 2), conA: u('3', 1), conB: u('3', 2), agrA: u('4', 1), agrB: u('4', 2),
    invA1: u('5', 1), invA2: u('5', 2), invB1: u('5', 3), payA: u('6', 1), payB: u('6', 2), amA: u('7', 1), amB: u('7', 2), finA: u('8', 1), finB: u('8', 2) };

  await insert(M, HcfEntity, [{ hcfId: id.hcfA, companyId: A, hcfCode: 'HA', hcfName: 'Hospital A', isDeleted: false }, { hcfId: id.hcfB, companyId: B, hcfCode: 'HB', hcfName: 'Hospital B', isDeleted: false }]);
  await insert(M, FleetEntity, [{ fleetId: id.fleetA, companyId: A }, { fleetId: id.fleetB, companyId: B }]);
  await insert(M, HcfAmendmentEntity, [{ hcfAmendmentId: id.amA, hcfId: id.hcfA, isDeleted: false, status: 'Active' }, { hcfAmendmentId: id.amB, hcfId: id.hcfB, isDeleted: false, status: 'Active' }]);
  await insert(T, ContractEntity, [{ contractId: id.conA, companyId: A, isDeleted: false }, { contractId: id.conB, companyId: B, isDeleted: false }]);
  await insert(T, AgreementEntity, [{ agreementId: id.agrA, contractId: id.conA, isDeleted: false, status: 'Active' }, { agreementId: id.agrB, contractId: id.conB, isDeleted: false, status: 'Active' }]);
  await insert(T, InvoiceEntity, [
    { invoiceId: id.invA1, companyId: A, hcfId: id.hcfA, isDeleted: false, status: 'DUE', invoiceDate: now, dueDate: now, invoiceValue: 100, totalPaidAmount: 0, balanceAmount: 100 },
    { invoiceId: id.invA2, companyId: A, hcfId: id.hcfA, isDeleted: false, status: 'PAID', invoiceDate: now, dueDate: now, invoiceValue: 50, totalPaidAmount: 50, balanceAmount: 0 },
    { invoiceId: id.invB1, companyId: B, hcfId: id.hcfB, isDeleted: false, status: 'DUE', invoiceDate: now, dueDate: now, invoiceValue: 1000, totalPaidAmount: 0, balanceAmount: 1000 }]);
  await insert(T, PaymentEntity, [{ paymentId: id.payA, companyId: A, isDeleted: false, paymentDate: now, paymentAmount: 10 }, { paymentId: id.payB, companyId: B, isDeleted: false, paymentDate: now, paymentAmount: 99 }]);
  await insert(T, BarcodeLabelEntity, [1, 2].map((n) => ({ barcodeLabelId: u('9', n), companyId: A, hcfId: id.hcfA, hcfCode: 'HA', barcodeValue: 'A' + n, sequenceNumber: n, isDeleted: false, status: 'Active', barcodeType: 'Barcode' }))
    .concat([{ barcodeLabelId: u('9', 3), companyId: B, hcfId: id.hcfB, hcfCode: 'HB', barcodeValue: 'B1', sequenceNumber: 3, isDeleted: false, status: 'Active', barcodeType: 'Barcode' }]));
  await insert(T, WasteTransactionEntity, [{ wasteTransactionId: u('a', 1), companyId: A, hcfId: id.hcfA, pickupDate: today, yellowWeightKg: 5, isDeleted: false }, { wasteTransactionId: u('a', 2), companyId: B, hcfId: id.hcfB, pickupDate: today, yellowWeightKg: 7, isDeleted: false }]);
  await insert(T, VwcEntity, [{ vehicleWasteCollectionId: u('b', 1), vehicleId: id.fleetA, collectionDate: today, incinerationWeightKg: 3, autoclaveWeightKg: 1, isDeleted: false }, { vehicleWasteCollectionId: u('b', 2), vehicleId: id.fleetB, collectionDate: today, incinerationWeightKg: 40, autoclaveWeightKg: 20, isDeleted: false }]);
  await insert(T, FinBalanceEntity, [{ finBalanceId: id.finA, companyId: A, hcfId: id.hcfA, isDeleted: false }, { finBalanceId: id.finB, companyId: B, hcfId: id.hcfB, isDeleted: false }]);

  // ----------------------------------------------------------------------------------------------------------- [S1] agreements
  console.log('[S1] Agreement -> contract join (AgreementRepository)');
  { const { AgreementRepository } = REQ('/modules/agreement/infrastructure/persistence/agreement.repository');
    const repo = new AgreementRepository(T.getRepository(AgreementEntity), T);
    const all = await repo.findAll(); const a = await repo.findAll(undefined, undefined, A); const b = await repo.findAll(undefined, undefined, B); const none = await repo.findAll(undefined, undefined, u('f', 9));
    ok(all.length === 2, 'unscoped list returns every company\'s agreements (agreement-number generation keeps its global view)');
    ok(a.length === 1 && a[0].agreementId === id.agrA && b.length === 1 && b[0].agreementId === id.agrB && none.length === 0, 'scoped list returns only the agreements whose CONTRACT belongs to the company');
    ok((await repo.findAll(id.conB, undefined, A)).length === 0, 'asking for another company\'s contract inside a scoped list returns nothing');
    ok((await repo.getContractCompanyId(id.conA)) === A && (await repo.getContractCompanyId(u('f', 9))) === null && (await repo.getAgreementCompanyId(id.agrB)) === B && (await repo.getAgreementCompanyId(u('f', 9))) === null, 'getContractCompanyId / getAgreementCompanyId return the owner (null when unknown)'); }

  // ----------------------------------------------------------------------------------------------------------- [S2] invoices
  console.log('[S2] Invoice company filtering (InvoiceRepository)');
  { const { InvoiceRepository } = REQ('/modules/invoice/infrastructure/persistence/invoice.repository');
    const repo = new InvoiceRepository(T.getRepository(InvoiceEntity));
    const all = await repo.findAll({}); const a = await repo.findAll({ companyId: A }); const b = await repo.findAll({ companyId: B });
    ok(all.length === 3 && a.length === 2 && a.every((i) => i.companyId === A) && b.length === 1 && b[0].companyId === B, 'findAll({companyId}) returns only that company\'s invoices; no filter returns all'); }

  // ----------------------------------------------------------------------------------------------------------- [S3] dashboard
  console.log('[S3] Dashboard KPI / chart / table / task company filtering (real services)');
  { const KPI = REQ('/modules/dashboard/services/dashboard-kpi.service').DashboardKpiService, TBL = REQ('/modules/dashboard/services/dashboard-table.service').DashboardTableService, TASK = REQ('/modules/dashboard/services/dashboard-task.service').DashboardTaskService, CH = REQ('/modules/dashboard/services/dashboard-chart.service').DashboardChartService;
    const ir = T.getRepository(InvoiceEntity), pr = T.getRepository(PaymentEntity);
    const kpi = Object.create(KPI.prototype); kpi.invoiceRepository = ir; kpi.paymentRepository = pr;
    ok((await kpi.getTotalInvoices()).value === 3 && (await kpi.getTotalInvoices(A)).value === 2 && (await kpi.getTotalInvoices(B)).value === 1, 'KPI total invoices: 3 unscoped / 2 for A / 1 for B');
    ok((await kpi.getPendingInvoices(A)).value === 1 && (await kpi.getPendingInvoices()).value === 2, 'KPI pending (Due) invoices: A=1, unscoped=2');
    const rev = async (c) => Number((await kpi.getTotalRevenue(c)).value); const revAll = await rev(), revA = await rev(A);
    ok(revA < revAll && revA > 0, `KPI total revenue is filtered (A=${revA}, all=${revAll})`);
    ok((await kpi.getPendingPayments(A)).value <= (await kpi.getPendingPayments()).value && (await kpi.getReceiptsToday(A)) !== undefined, 'KPI pending payments / receipts today execute with the company filter');
    // The query is checked through a spy that records the rows each real find() produced (company filter + row counts), and the
    // table output itself is checked below. (Dates: test-dashboard-table-dates.js covers the date formatting in depth.)
    const spy = (repo) => { const calls = []; return { calls, find: async (o) => { const r = await repo.find(o); calls.push({ where: o && o.where, n: r.length }); return r; }, count: (o) => repo.count(o), createQueryBuilder: (a) => repo.createQueryBuilder(a) }; };
    const sI = spy(ir), sP = spy(pr);
    const tbl = Object.create(TBL.prototype); tbl.invoiceRepository = sI; tbl.paymentRepository = sP;
    const quiet = console.error; console.error = () => {};
    try { await tbl.getRecentInvoices(10, A); await tbl.getRecentInvoices(10); await tbl.getRecentPayments(10, B); await tbl.getPendingReceipts(10, A); } finally { console.error = quiet; }
    ok(sI.calls[0].n === 2 && sI.calls[1].n === 3 && sI.calls[0].where.companyId === A, 'recent invoices query: 2 rows for A, 3 unscoped (real SQL)');
    ok(sP.calls[0].n === 1 && sP.calls[0].where.companyId === B, 'recent payments query: 1 row for B (real SQL)');
    const real = new TBL(ir, pr);
    const rA = await real.getRecentInvoices(10, A), rP = await real.getRecentPayments(10, B), rR = await real.getPendingReceipts(10, A);
    ok(rA.rows.length === 2 && rA.total === 2 && rA.rows.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.Date)) && rP.rows.length === 1 && rR.rows.length === 1 && rR.rows[0].Company === A, 'the table output itself is filled from the real rows (invoices A=2, payments B=1, pending receipts A=1) with YYYY-MM-DD dates');
    const task = Object.create(TASK.prototype); const tI = spy(ir); task.invoiceRepository = tI; task.paymentRepository = pr;
    const quiet2 = console.error; console.error = () => {};
    try { await task.getPendingApprovals(A); await task.getPendingApprovals(B); await task.getPendingApprovals(); await task.getPaymentOverdueAlerts(A); } finally { console.error = quiet2; }
    ok(tI.calls[0].n === 1 && tI.calls[1].n === 1 && tI.calls[2].n === 2 && tI.calls[3].where.companyId === A, 'pending-approvals / overdue-alert queries: filtered by company (A=1, B=1, unscoped=2)');
    const ch = Object.create(CH.prototype); ch.invoiceRepository = ir; ch.paymentRepository = pr;
    let chartOk = true; try { await ch.getMonthlyRevenue(A); await ch.getPaymentStatus(A); await ch.getInvoiceAging(A); } catch (e) { chartOk = String(e.message); }
    ok(chartOk === true, 'chart queries (monthly revenue, payment status, invoice aging) execute with the company filter', String(chartOk)); }

  // ----------------------------------------------------------------------------------------------------------- [S4] barcode
  console.log('[S4] Barcode company filtering (BarcodeLabelRepository)');
  { const { BarcodeLabelRepository } = REQ('/modules/barcode-label/infrastructure/persistence/barcode-label.repository');
    const repo = new BarcodeLabelRepository(T.getRepository(BarcodeLabelEntity));
    const all = await repo.findWithPagination({ page: 1, limit: 50 }); const a = await repo.findWithPagination({ page: 1, limit: 50, companyId: A }); const b = await repo.findWithPagination({ page: 1, limit: 50, companyId: B });
    ok(all.total === 3 && a.total === 2 && a.data.every((l) => l.companyId === A) && b.total === 1, 'list: 3 unscoped / 2 for A / 1 for B');
    const sa = await repo.getTotalCounts(A); const sall = await repo.getTotalCounts();
    ok(sa.total === 2 && sall.total === 3 && sa.barcodes === 2, 'summary counts: A=2, unscoped=3');
    ok((await repo.getLastSequenceNumber()) === 3, 'last-sequence stays global (barcode value == global sequence)'); }

  // ----------------------------------------------------------------------------------------------------------- [S5] ownership lookups + HCF amendments
  console.log('[S5] Ownership lookups (TenantOwnershipService) and HCF amendments');
  const { TenantOwnershipService, BODY_REF_SOURCES } = REQ('/modules/entitlement/application/tenant-ownership.service');
  const own = new TenantOwnershipService(M, T);
  { const h = await own.ownersOfRefs('hcf', [id.hcfA, id.hcfB, u('f', 9)]);
    ok(h.get(id.hcfA) === A && h.get(id.hcfB) === B && !h.has(u('f', 9)), 'hcf: owners resolved from hcfs.company_id; an unknown id is simply absent');
    ok((await own.ownersOfRefs('invoice', [id.invA1, id.invB1])).get(id.invB1) === B && (await own.ownersOfRefs('contract', [id.conA])).get(id.conA) === A && (await own.ownersOfRefs('payment', [id.payB])).get(id.payB) === B, 'invoice / contract / payment owners resolved from the transaction database');
    ok((await own.ownersOfRefs('fleet', [id.fleetA])).get(id.fleetA) === A, 'fleet owner resolved');
    ok((await own.ownersOfRefs('hcf', ['not-a-uuid'])).size === 0, 'a malformed id decides nothing (no exception)');
    const fa = await own.fleetIdsOf(A); ok(fa.length === 1 && fa[0] === id.fleetA && (await own.fleetIdsOf(u('f', 9))).length === 0, 'fleetIdsOf(company) returns only that company\'s vehicles');
    // every registered kind: the table, key and company_id column exist in the REAL schema (one real query each)
    let allKinds = true; const bad = [];
    for (const [kind, src] of Object.entries(BODY_REF_SOURCES)) { try { await own.sources[src.db].query(`SELECT "${src.pk}", company_id FROM "${src.table}" LIMIT 1`); } catch (e) { allKinds = false; bad.push(kind + ': ' + String(e.message).split('\n')[0]); } }
    ok(allKinds, `body-reference registry: all ${Object.keys(BODY_REF_SOURCES).length} kinds (table / key / company_id) exist in the real entity schema`, bad.join('; ')); }
  { const { HcfAmendmentRepository } = REQ('/modules/hcf-amendment/infrastructure/persistence/hcf-amendment.repository');
    const repo = new HcfAmendmentRepository(M.getRepository(HcfAmendmentEntity));
    const a = await repo.findForCompany(A); const b = await repo.findForCompany(B, { activeOnly: true }); const x = await repo.findForCompany(A, { hcfId: id.hcfB });
    ok(a.length === 1 && a[0].hcfId === id.hcfA && b.length === 1 && b[0].hcfId === id.hcfB, 'amendments joined to hcfs: each company sees only the amendments of its own HCFs');
    ok(x.length === 0, 'a foreign ?hcfId inside a scoped list returns nothing');
    ok((await repo.findAll()).length === 2, 'unscoped findAll keeps returning everything (SuperAdmin / OFF)'); }

  // ----------------------------------------------------------------------------------------------------------- [S6] reports
  console.log('[S6] Report company filtering (real report services)');
  { const WT = T.getRepository(WasteTransactionEntity);
    const H = REQ('/modules/reports/application/services/hcf-waste-collection-history-query.service').HcfWasteCollectionHistoryQueryService;
    const h = Object.create(H.prototype); h.wasteTransactionRepository = WT;
    const ra = await h.getReport({}, A), rall = await h.getReport({});
    ok(ra.data.length === 1 && rall.data.length === 2, 'HCF waste collection history: 1 row for A, 2 unscoped');
    const O = REQ('/modules/reports/application/services/operator-pcb-report-query.service').OperatorPcbReportQueryService;
    const op = new O(WT, T.getRepository(VwcEntity), own);
    const oa = await op.getReport({ fromDate: today, toDate: today }, A); const ob = await op.getReport({ fromDate: today, toDate: today }, B); const oall = await op.getReport({ fromDate: today, toDate: today });
    const sum = (r, k) => r.data.reduce((s, x) => s + Number(x[k] || 0), 0);
    ok(sum(oa, 'collectedYellowKg') === 5 && sum(ob, 'collectedYellowKg') === 7 && sum(oall, 'collectedYellowKg') === 12, 'Operator-PCB collected weight: A=5, B=7, all=12 (waste_transactions.company_id)');
    ok(sum(oa, 'treatedYellowKg') === 3 && sum(ob, 'treatedYellowKg') === 40 && sum(oall, 'treatedYellowKg') === 43, 'Operator-PCB treated weight follows FLEET ownership: A=3 (fleet A), B=40 (fleet B), all=43');
    const L = REQ('/modules/reports/application/services/hcf-ledger-statement-query.service').HcfLedgerStatementQueryService;
    const ledger = Object.create(L.prototype); ledger.invoiceRepository = T.getRepository(InvoiceEntity); ledger.receiptRepository = T.getRepository(ReceiptEntity); ledger.hcfRepository = M.getRepository(HcfEntity);
    ledger.receiptInvoiceMappingRepository = T.getRepository(REQ('/modules/payment/infrastructure/transaction/receipt-invoice-mapping.entity').ReceiptInvoiceMappingEntity);
    const opts = await ledger.getReport({ fromDate: today, toDate: today, hcfId: '' }, A);
    ok(opts.meta.hcfOptions.length === 1 && opts.meta.hcfOptions[0].hcfId === id.hcfA, 'HCF ledger: HCF options limited to the company\'s HCFs');
    ok(await refused(() => ledger.getReport({ fromDate: today, toDate: today, hcfId: id.hcfB }, A)), 'HCF ledger: the statement of another company\'s HCF is refused (403)');
    const own1 = await ledger.getReport({ fromDate: today, toDate: today, hcfId: id.hcfA }, A);
    ok(Number(own1.totals.totalDr) === 150, `HCF ledger: own HCF statement is produced (debits ${own1.totals.totalDr})`); }
  { const C = REQ('/modules/reports/application/services/pcb-compliance-report-query.service').PcbComplianceReportQueryService;
    const WC = REQ('/modules/waste-collection/infrastructure/transaction/waste-collection.entity').WasteCollectionEntity;
    const AreaEntity = E('area/infrastructure/persistence/area.entity', 'AreaEntity'), HcfTypeEntity = E('hcf-type/infrastructure/persistence/hcf-type.entity', 'HcfTypeEntity');
    const c = Object.create(C.prototype); c.wasteTransactionRepository = T.getRepository(WasteTransactionEntity); c.wasteCollectionRepository = T.getRepository(WC); c.hcfRepository = M.getRepository(HcfEntity); c.areaRepository = M.getRepository(AreaEntity); c.hcfTypeRepository = M.getRepository(HcfTypeEntity);
    let a, all, err = null; try { a = await c.getReport({ fromDate: today, toDate: today }, A); all = await c.getReport({ fromDate: today, toDate: today }); } catch (e) { err = e; }
    ok(!err && a.data.length === 1 && all.data.length === 2, 'PCB compliance: 1 HCF row for A, 2 unscoped', err && err.message); }

  // ----------------------------------------------------------------------------------------------------------- [S7] fin balance ownership
  console.log('[S7] Financial balance ownership checks (real FinBalance / HCF repositories, ENFORCE)');
  { const { FinBalanceRepository } = REQ('/modules/fin-balance/infrastructure/persistence/fin-balance.repository');
    const { HcfRepository } = REQ('/modules/hcf/infrastructure/persistence/hcf.repository');
    const { FinBalanceController } = REQ('/modules/fin-balance/presentation/fin-balance.controller');
    const finRepo = new FinBalanceRepository(T.getRepository(FinBalanceEntity)), hcfRepo = new HcfRepository(M.getRepository(HcfEntity));
    const mk = (mode) => { const c = Object.create(FinBalanceController.prototype); c.entitlements = mkEnt(mode); c.finBalanceRepository = finRepo; c.hcfRepository = hcfRepo; c.toResponseDto = async (x) => x;
      let wrote = 0; c.bulkUploadFinBalanceUseCase = { execute: async () => { wrote++; return { created: [], updated: [] }; } }; c.wrote = () => wrote; return c; };
    const run = async (mode, preview, who = 'own') => { const c = mk(mode); let r = 'DONE'; try { await c.executeBulkUpload({ preview }, { user: USERS[who] }); } catch (e) { r = e && e.getStatus && e.getStatus() === 403 ? 'REFUSED' : 'ERR:' + e.message; } return { r, wrote: c.wrote() }; };
    let t = await run('ENFORCE', { inserts: [{ companyId: A, hcfId: id.hcfA }], updates: [{ finBalanceId: id.finA, data: { companyId: A, hcfId: id.hcfA } }] });
    ok(t.r === 'DONE' && t.wrote === 1, 'own company, own HCF, own balance record -> executed');
    t = await run('ENFORCE', { inserts: [{ companyId: A, hcfId: id.hcfB }], updates: [] });
    ok(t.r === 'REFUSED' && t.wrote === 0, 'own company + another company\'s HCF (real hcfs lookup) -> refused, nothing written');
    t = await run('ENFORCE', { inserts: [{ companyId: A, hcfId: id.hcfA }], updates: [{ finBalanceId: id.finB, data: { companyId: A, hcfId: id.hcfA } }] });
    ok(t.r === 'REFUSED' && t.wrote === 0, 'update of another company\'s balance record (real fin_balance lookup) -> refused although the insert was valid, nothing written');
    t = await run('ENFORCE', { inserts: [{ companyId: B, hcfId: id.hcfB }], updates: [] }, 'sa'); ok(t.r === 'DONE' && t.wrote === 1, 'SuperAdmin may upload for any company');
    t = await run('OFF', { inserts: [{ companyId: B, hcfId: id.hcfB }], updates: [] }); ok(t.r === 'DONE' && t.wrote === 1, 'OFF: unchanged behaviour');
    t = await run('SHADOW', { inserts: [{ companyId: B, hcfId: id.hcfB }], updates: [] }); ok(t.r === 'DONE' && t.wrote === 1, 'SHADOW: executed (and recorded)'); }

  // ----------------------------------------------------------------------------------------------------------- [S8] interceptor with real lookups
  console.log('[S8] Body-reference ownership through the interceptor with REAL lookups (ENFORCE)');
  { const { EntitlementInterceptor } = REQ('/modules/entitlement/presentation/entitlement.interceptor'); const { lastValueFrom, of } = require('rxjs');
    const e = mkEnt('ENFORCE'); const map = new Map([['POST /invoices/generate', { httpMethod: 'POST', routePattern: '/invoices/generate', controller: 'x', featureCodes: null, tenantMode: null, tenantParam: null, bodyHasCompany: false, queryHasCompany: false }]]);
    e.getEndpointMap = async () => map; e.recordCoverage = () => {}; e.isEntitled = async () => true;
    const ic = new EntitlementInterceptor(e, own);
    const call = async (user, body) => { const ctx = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ user, method: 'POST', route: { path: '/invoices/generate' }, body, params: {}, query: {} }) }) }; try { await lastValueFrom(ic.intercept(ctx, { handle: () => of('OK') })); return 'PASS'; } catch (x) { return x && x.getStatus && x.getStatus() === 403 ? 'DENY' : 'ERR:' + x.message; } };
    ok(await call(USERS.own, { hcfIds: [id.hcfA] }) === 'PASS', 'own HCF id in the body passes');
    ok(await call(USERS.own, { hcfIds: [id.hcfA, id.hcfB] }) === 'DENY', 'one foreign HCF id among own ones is refused (real hcfs lookup)');
    ok(await call(USERS.sa, { hcfIds: [id.hcfB] }) === 'PASS', 'SuperAdmin passes'); }

  console.log(`\nRESULT: ${pass} passed, ${fail} failed, ${blocked} blocked`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
