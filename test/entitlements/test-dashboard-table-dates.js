// Dashboard tables (recent invoices / recent payments / pending receipts) and the overdue alerts: PostgreSQL `date` handling.
// Part 1: the REAL services with recording fake repositories (every input shape, response format, query arguments, error policy).
// Part 2: the overdue alerts (the same date assumption lived in dashboard-task.service.ts).
// Part 3: the REAL entities / repositories / services on PGlite (in-memory PostgreSQL), proving what TypeORM really returns for a `date`
//         column and that the tables are filled. All data is synthetic; no database server is used.
// Run it under several time zones (argument 1) to prove the output does not depend on the machine zone, e.g.
//   node test-dashboard-table-dates.js UTC | Asia/Kolkata | America/Los_Angeles | Pacific/Kiritimati | Pacific/Pago_Pago | Australia/Lord_Howe
// Env: DIST (compiled backend), BE (this repository), PGLITE (PGlite package folder), NODE_PATH=<backend>/node_modules.
if (process.argv[2]) process.env.TZ = process.argv[2]; // time zone for this run, e.g. `node test-dashboard-table-dates.js Asia/Kolkata` (set in-process: the TZ variable is not honoured at start-up on Windows)
require('reflect-metadata');
const fs = require('fs'), path = require('path');
const D = process.env.DIST, BE = process.env.BE;
const REQ = (p) => require(D + p);

let pass = 0, fail = 0;
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : x); };

const { DashboardTableService } = REQ('/modules/dashboard/services/dashboard-table.service');
const { DashboardTaskService } = REQ('/modules/dashboard/services/dashboard-task.service');
const { localCalendarDate } = REQ('/modules/dashboard/utils/calendar-date.util');

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const rec = (rows) => { const f = async (o) => { f.calls.push(o); return typeof rows === 'function' ? rows(o) : rows; }; f.calls = []; return f; };
const quiet = async (fn) => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };
const mkSvc = (invRows, payRows) => { const inv = { find: rec(invRows) }, pay = { find: rec(payRows) }; const s = new DashboardTableService(inv, pay); s.warns = []; s.logger = { warn: (m) => s.warns.push(m) }; return { s, inv, pay }; };
const INV = (o = {}) => ({ invoiceId: 'inv-1', invoiceNumber: 'INV-1', invoiceDate: '2026-11-29', hcfId: 'hcf-1', invoiceValue: 118.5, status: 'DUE', ...o });
const PAY = (o = {}) => ({ paymentId: 'pay-1', paymentDate: '2026-11-29', paymentAmount: 40, paymentMode: 'UPI', referenceNumber: 'REF1', status: 'COMPLETED', companyId: A, ...o });

(async () => {
  console.log(`time zone of this run: ${process.env.TZ || '(system)'}  offset now ${-new Date().getTimezoneOffset()} min  local date ${JSON.stringify(localCalendarDate())}`);

  // ------------------------------------------------------------------------------------------------------------------ Part 1
  console.log('[1] the three table methods: every date input, one by one');
  const CASES = [
    ['PostgreSQL date string', '2026-11-29', '2026-11-29', false],
    ['date string, first day of the year', '2026-01-01', '2026-01-01', false],
    ['date string, last day of the year', '2026-12-31', '2026-12-31', false],
    ['date string, leap day', '2028-02-29', '2028-02-29', false],
    ['JavaScript Date (timestamp)', new Date('2026-11-29T10:15:30.000Z'), '2026-11-29', false],
    ['Date at 00:00:00.000 UTC (no shift to the previous day)', new Date('2026-11-29T00:00:00.000Z'), '2026-11-29', false],
    ['Date at 23:59:59.999 UTC (no shift to the next day)', new Date('2026-11-29T23:59:59.999Z'), '2026-11-29', false],
    ['ISO date-time string, UTC midnight', '2026-11-29T00:00:00.000Z', '2026-11-29', false],
    ['ISO string with a negative offset late in the day', '2026-11-29T23:30:00-05:00', '2026-11-29', false],
    ['null', null, '-', false],
    ['undefined', undefined, '-', false],
    ['empty string', '', '-', false],
    ['Invalid Date', new Date('nope'), '-', true],
    ['garbage string', 'not a date', '-', true],
    ['impossible calendar date', '2026-02-30', '-', true],
    ['a number', 1795910400000, '-', true],
  ];
  const METHODS = [
    ['getRecentInvoices', 'Date', (v) => ({ inv: [INV({ invoiceDate: v })], pay: [] }), 'inv'],
    ['getRecentPayments', 'Payment Date', (v) => ({ inv: [], pay: [PAY({ paymentDate: v })] }), 'pay'],
    ['getPendingReceipts', 'Payment Date', (v) => ({ inv: [], pay: [PAY({ paymentDate: v })] }), 'pay'],
  ];
  for (const [method, cell, rowsFor] of METHODS.map((m) => [m[0], m[1], m[2]])) {
    for (const [label, input, expected, expectWarn] of CASES) {
      const { inv, pay } = rowsFor(input);
      const { s } = mkSvc(inv, pay);
      let out, err = null; try { out = await s[method](10, A); } catch (e) { err = e; }
      ok(!err && out.rows.length === 1 && out.rows[0][cell] === expected && out.total === 1, `${method}: ${label} -> '${expected}'`, err ? err.message : JSON.stringify(out && out.rows));
      ok(expectWarn ? s.warns.length === 1 : s.warns.length === 0, `${method}: ${label} -> ${expectWarn ? 'a warning is logged (not mistaken for "no value")' : 'no warning'}`, JSON.stringify(s.warns));
    }
  }

  console.log('[1b] response format, columns, row fields and totals are unchanged');
  { const { s, inv } = mkSvc([INV(), INV({ invoiceId: 'inv-2', invoiceNumber: null, hcfId: null, invoiceValue: 0, status: null, invoiceDate: null })], []);
    const r = await s.getRecentInvoices(2, A);
    ok(JSON.stringify(r.columns) === JSON.stringify(['Invoice Number', 'Date', 'HCF', 'Amount', 'Status']), 'invoices: columns unchanged');
    ok(JSON.stringify(Object.keys(r.rows[0])) === JSON.stringify(['Invoice Number', 'Date', 'HCF', 'Amount', 'Status']), 'invoices: row field names and order unchanged');
    ok(r.rows[0]['Invoice Number'] === 'INV-1' && r.rows[0].HCF === 'hcf-1' && r.rows[0].Amount === 118.5 && r.rows[0].Status === 'DUE', 'invoices: other cells unchanged');
    ok(r.rows[1]['Invoice Number'] === '-' && r.rows[1].HCF === '-' && r.rows[1].Amount === 0 && r.rows[1].Status === '-' && r.rows[1].Date === '-', 'invoices: empty cells keep their "-" / 0 defaults');
    ok(r.total === 2, 'invoices: total = number of rows returned');
    const q = inv.find.calls[0]; ok(q.take === 2 && q.order.createdOn === 'DESC' && q.where.isDeleted === false && q.where.companyId === A, 'invoices: query arguments unchanged (limit as take, newest first, company filter)');
    await s.getRecentInvoices(); ok(inv.find.calls[1].take === 10 && inv.find.calls[1].where.companyId === undefined, 'invoices: default limit 10 and no company filter when unscoped'); }
  { const { s, pay } = mkSvc([], [PAY(), PAY({ paymentId: 'pay-2', paymentMode: null, referenceNumber: null, status: null, paymentAmount: 0, paymentDate: undefined })]);
    const r = await s.getRecentPayments(5, A);
    ok(JSON.stringify(r.columns) === JSON.stringify(['Payment Date', 'Amount', 'Mode', 'Reference', 'Status']) && JSON.stringify(Object.keys(r.rows[0])) === JSON.stringify(r.columns), 'payments: columns and row fields unchanged');
    ok(r.rows[0].Amount === 40 && r.rows[0].Mode === 'UPI' && r.rows[0].Reference === 'REF1' && r.rows[0].Status === 'COMPLETED', 'payments: other cells unchanged');
    ok(r.rows[1]['Payment Date'] === '-' && r.rows[1].Mode === '-' && r.rows[1].Reference === '-' && r.rows[1].Status === '-' && r.rows[1].Amount === 0, 'payments: empty cells keep their defaults');
    ok(r.total === 2 && pay.find.calls[0].take === 5 && pay.find.calls[0].order.createdOn === 'DESC', 'payments: total and query arguments unchanged'); }
  { const { s, pay } = mkSvc([], [PAY()]);
    const r = await s.getPendingReceipts(3, A);
    ok(JSON.stringify(r.columns) === JSON.stringify(['Payment Date', 'Amount', 'Mode', 'Company']) && JSON.stringify(Object.keys(r.rows[0])) === JSON.stringify(r.columns), 'pending receipts: columns and row fields unchanged');
    ok(r.rows[0].Company === A && r.rows[0].Amount === 40 && r.rows[0].Mode === 'UPI', 'pending receipts: other cells unchanged');
    const q = pay.find.calls[0]; ok(q.take === 3 && q.order.paymentDate === 'DESC' && q.where.isDeleted === false && q.where.companyId === A && q.where.receiptId, 'pending receipts: query arguments unchanged (payments without a receipt, newest payment date first)'); }

  console.log('[1c] error policy: a failing QUERY still answers an empty table; a mapping error is NOT hidden');
  for (const [method, cols] of [['getRecentInvoices', ['Invoice Number', 'Date', 'HCF', 'Amount', 'Status']], ['getRecentPayments', ['Payment Date', 'Amount', 'Mode', 'Reference', 'Status']], ['getPendingReceipts', ['Payment Date', 'Amount', 'Mode', 'Company']]]) {
    const boom = () => { throw new Error('db down'); };
    const { s } = mkSvc(boom, boom);
    const r = await quiet(() => s[method](10, A));
    ok(r.rows.length === 0 && r.total === 0 && JSON.stringify(r.columns) === JSON.stringify(cols), `${method}: query failure -> empty table with the same columns (unchanged behaviour)`);
    const bad = { invoiceId: 'x', invoiceDate: '2026-11-29', paymentId: 'x', paymentDate: '2026-11-29', get invoiceNumber() { throw new Error('mapping bug'); }, get paymentAmount() { throw new Error('mapping bug'); } };
    const { s: s2 } = mkSvc([bad], [bad]);
    let msg = null; try { await s2[method](10, A); } catch (e) { msg = e.message; }
    ok(msg === 'mapping bug', `${method}: an unexpected programming error in the mapping is thrown, not turned into an empty table`, String(msg));
  }

  // ------------------------------------------------------------------------------------------------------------------ Part 2
  console.log('[2] overdue alerts (dashboard-task.service.ts): the same date-only assumption');
  { const today = localCalendarDate(); const shift = (days) => { const d = new Date(Date.UTC(today.year, today.month - 1, today.day) + days * 86400000); return d.toISOString().slice(0, 10); };
    const INVT = (id, due, extra = {}) => ({ invoiceId: id, invoiceNumber: 'N-' + id, dueDate: due, balanceAmount: 500, ...extra });
    const repo = { find: rec([INVT('i10', shift(-10)), INVT('i40', shift(-40)), INVT('i0', shift(0)), INVT('f5', shift(5)), INVT('nul', null), INVT('bad', 'garbage'), INVT('dt', new Date(Date.UTC(today.year, today.month - 1, today.day - 3)))]) };
    const t = new DashboardTaskService(repo, {}); t.invoiceRepository = repo;
    const alerts = await t.getPaymentOverdueAlerts(A);
    const byId = Object.fromEntries(alerts.map((a) => [a.id, a]));
    ok(alerts.length === 3 && byId['overdue-i10'] && byId['overdue-i40'] && byId['overdue-dt'], 'only invoices whose due DATE is before today are alerted (null, invalid, today and future dates are not)', alerts.map((a) => a.id).join());
    ok(byId['overdue-i10'].type === 'warning' && /10 days overdue/.test(byId['overdue-i10'].message) && byId['overdue-i40'].type === 'error' && /40 days overdue/.test(byId['overdue-i40'].message), 'days overdue are whole calendar days (10 -> warning, 40 -> error)');
    ok(byId['overdue-i10'].timestamp instanceof Date && byId['overdue-i10'].timestamp.toISOString() === shift(-10) + 'T00:00:00.000Z', 'timestamp is 00:00:00 UTC of the due date');
    ok(alerts[0].id === 'overdue-dt' && alerts[1].id === 'overdue-i10' && alerts[2].id === 'overdue-i40', 'alerts stay sorted newest due date first');
    ok(repo.find.calls[0].where.companyId === A && repo.find.calls[0].where.isDeleted === false, 'the query (and its company filter) is unchanged'); }

  // ------------------------------------------------------------------------------------------------------------------ Part 3
  console.log('[3] REAL TypeORM + PGlite: what a `date` column really returns, and the three tables filled from real rows');
  let pgOk = true; let createDataSource;
  try { ({ createDataSource } = require(BE + '/test/entitlements/pglite-typeorm')); require(process.env.PGLITE || '@electric-sql/pglite'); } catch (e) { pgOk = false; console.log('  BLOCKED PGlite not available:', e.message); }
  if (pgOk) {
    const InvoiceEntity = REQ('/modules/invoice/infrastructure/transaction/invoice.entity').InvoiceEntity;
    const PaymentEntity = REQ('/modules/payment/infrastructure/transaction/payment.entity').PaymentEntity;
    const { ds, db } = await createDataSource('transaction', [InvoiceEntity, PaymentEntity]);
    await db.exec(`DO $$ DECLARE r record; BEGIN FOR r IN SELECT c.table_name, c.column_name FROM information_schema.columns c WHERE c.table_schema='public' AND c.is_nullable='NO' AND c.column_default IS NULL AND c.column_name NOT IN ('invoice_id','payment_id') LOOP EXECUTE format('ALTER TABLE %I ALTER COLUMN %I DROP NOT NULL', r.table_name, r.column_name); END LOOP; END $$;`);
    const u = (p, n) => `${p}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const DATES = ['2026-11-29', '2026-01-01', '2026-12-31', '2028-02-29', '2026-03-08'];
    await ds.getRepository(InvoiceEntity).insert(DATES.map((d, i) => ({ invoiceId: u('1', i + 1), invoiceNumber: 'INV-' + (i + 1), companyId: A, hcfId: u('2', 1), isDeleted: false, status: 'DUE', invoiceDate: d, dueDate: d, invoiceValue: 100 + i, createdOn: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) })));
    await ds.getRepository(InvoiceEntity).insert([{ invoiceId: u('1', 9), invoiceNumber: 'OTHER', companyId: u('b', 1), isDeleted: false, status: 'DUE', invoiceDate: '2026-06-06', dueDate: '2026-06-06', invoiceValue: 1 }]);
    await ds.getRepository(PaymentEntity).insert(DATES.map((d, i) => ({ paymentId: u('3', i + 1), companyId: A, isDeleted: false, paymentDate: d, paymentAmount: 10 + i, paymentMode: 'UPI', status: 'COMPLETED', receiptId: i < 3 ? null : u('4', i), createdOn: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) })));
    const raw = await ds.getRepository(InvoiceEntity).findOne({ where: { invoiceId: u('1', 1) } });
    ok(typeof raw.invoiceDate === 'string' && raw.invoiceDate === '2026-11-29' && typeof raw.invoiceDate.toISOString === 'undefined', `ROOT CAUSE confirmed on the real driver: a date column hydrates to the string '${raw.invoiceDate}', which has no toISOString`);
    const svc = new DashboardTableService(ds.getRepository(InvoiceEntity), ds.getRepository(PaymentEntity));
    const inv = await svc.getRecentInvoices(10, A);
    ok(inv.rows.length === 5 && inv.total === 5 && inv.rows.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.Date)), 'recent invoices: 5 real rows with YYYY-MM-DD dates (table is no longer empty)', JSON.stringify(inv.rows[0]));
    ok(JSON.stringify(inv.rows.map((r) => r.Date).sort()) === JSON.stringify(DATES.slice().sort()), 'recent invoices: every stored date comes back unchanged (year / month ends, leap day, DST-change day)');
    ok(inv.rows[0]['Invoice Number'] === 'INV-5' && inv.rows[0].Amount === 104 || inv.rows[0].Amount === '104.00' || Number(inv.rows[0].Amount) === 104, 'recent invoices: newest first, amounts intact');
    const pag = await svc.getRecentInvoices(2, A); ok(pag.rows.length === 2 && pag.total === 2, 'recent invoices: the limit (page size) still applies');
    const all = await svc.getRecentInvoices(10); ok(all.rows.length === 6, 'recent invoices: unscoped call still returns every company');
    const pays = await svc.getRecentPayments(10, A);
    ok(pays.rows.length === 5 && pays.rows.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r['Payment Date'])) && JSON.stringify(pays.rows.map((r) => r['Payment Date']).sort()) === JSON.stringify(DATES.slice().sort()), 'recent payments: 5 real rows, every payment date unchanged');
    const pend = await svc.getPendingReceipts(10, A);
    ok(pend.rows.length === 3 && pend.total === 3 && pend.rows.every((r) => r.Company === A) && pend.rows.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r['Payment Date'])), 'pending receipts: only the 3 payments without a receipt, with their dates');
    ok(pend.rows[0]['Payment Date'] >= pend.rows[1]['Payment Date'] && pend.rows[1]['Payment Date'] >= pend.rows[2]['Payment Date'], 'pending receipts: ordered by payment date, newest first');
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone; console.log(`  (real PostgreSQL run in time zone ${tz})`);
  }

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
