// Bulk ZIP Downloads report vs Finance: can the report be switched off independently of Finance? NO database, NO network.
// Real pieces: the shipped seed (catalogue + endpoint map), EntitlementService, EntitlementInterceptor, PermissionsGuard and the
// real InvoiceController route / permission metadata. Only the repository is an in-memory fake that serves the parsed seed.
// It runs every scenario against the SHIPPED mapping (the regenerated seed: history list -> the report item) and against the LEGACY
// mapping (that one row set back to the Finance item, in memory only) to show what the correction changes. Nothing is written anywhere.
// Env: DIST = compiled backend.  Run: DIST=<dist> NODE_PATH=<backend>/node_modules node test/entitlements/test-bulk-zip-isolation.js
require('reflect-metadata');
const fs = require('fs'), path = require('path');
const D = process.env.DIST;
const REQ = (p) => require(D + p);
const { EntitlementService } = REQ('/modules/entitlement/application/entitlement.service');
const { EntitlementInterceptor } = REQ('/modules/entitlement/presentation/entitlement.interceptor');
const { PermissionsGuard } = REQ('/modules/auth/guards/permissions.guard');
const { PERMISSIONS_KEY } = REQ('/modules/auth/decorators/require-permissions.decorator');
const { InvoiceController } = REQ('/modules/invoice/presentation/invoice.controller');
const { SYSTEM_COMPANY_ID } = REQ('/modules/entitlement/domain/entitlement.rules');
const { Reflector } = require('@nestjs/core');
const { of, lastValueFrom } = require('rxjs');

let pass = 0, fail = 0;
const ok = (c, n, x) => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : (x || '')); };

// ------------------------------------------------------------------ the shipped seed
const SQL = fs.readFileSync(path.resolve(__dirname, '../../migrations/entitlements_002_catalogue_seed.sql'), 'utf8').replace(/\r/g, '');
const section = (from, to) => { const a = SQL.indexOf(from); const b = SQL.indexOf(to, a + 1); return SQL.slice(a, b < 0 ? undefined : b); };
const modSql = section('INSERT INTO application_modules', 'INSERT INTO application_submodules');
const subSql = section('INSERT INTO application_submodules', 'INSERT INTO application_features');
const featSql = section('INSERT INTO application_features', 'INSERT INTO endpoint_feature_map');
const epSql = section('INSERT INTO endpoint_feature_map', 'INSERT INTO entitlement_settings');
const nodes = [];
for (const m of modSql.matchAll(/\('([A-Z_]+)', '([^']*)', (\d+), (TRUE|FALSE), '[\d.]+'\)/g)) nodes.push({ code: m[1], type: 'MODULE', name: m[2], parent: null, core: m[4] === 'TRUE', active: true, sort: +m[3] });
for (const m of subSql.matchAll(/\('([A-Z_]+)', '([A-Z_.]+)', '([^']*)', '([^']*)', (\d+), (TRUE|FALSE), '[\d.]+'\)/g)) nodes.push({ code: m[2], type: 'SUBMODULE', name: m[3], parent: m[1], core: m[6] === 'TRUE', active: true, sort: +m[5], route: m[4] });
for (const m of featSql.matchAll(/\('([A-Z_.]+)', '([A-Z_.]+)', '([^']*)', '(\w+)', '(\w+)', (NULL|'[A-Z_]+'), (\d+), '[\d.]+'\)/g)) nodes.push({ code: m[2], type: 'FEATURE', name: m[3], parent: m[1], core: false, active: true, sort: +m[7], featureType: m[4], enforcement: m[5] });
const endpointRows = [];
for (const m of epSql.matchAll(/\('(GET|POST|PUT|DELETE|PATCH)', '([^']+)', (NULL|'[^']*'), (NULL|'[^']*'), '(\w+)', (NULL|'[^']*'), (NULL|'[^']*'),/g)) {
  const s = (v) => (v === 'NULL' ? null : v.slice(1, -1));
  endpointRows.push({ httpMethod: m[1], routePattern: m[2], featureCodes: s(m[3]) ? s(m[3]).split('|') : null, exemptReason: s(m[4]), mappingSource: m[5], controller: s(m[6]), permission: s(m[7]), tenantMode: null, tenantDb: null, tenantTable: null, tenantPk: null, tenantParam: null, tenantViaSql: null, bodyHasCompany: false, queryHasCompany: false, deprecated: false });
}

const F = 'FINANCE.INVOICE_MGMT.BULK_ZIP';            // Finance: Bulk PDF / ZIP download (generation + token download)
const R = 'REPORTS.FINANCE_BILLING.BULK_ZIP_REPORT';   // Reports: Bulk ZIP Download Report
const LIST = { method: 'GET', key: 'GET /invoices/pdf/bulk-downloads', handler: 'getBulkDownloadHistory' };
const CREATE = { method: 'POST', key: 'POST /invoices/pdf/bulk', handler: 'createBulkPdfJob' };
const FIN_LIST = { method: 'GET', key: 'GET /invoices', handler: null };

ok(nodes.some((n) => n.code === F) && nodes.some((n) => n.code === R), 'seed parsed: both entitlement items exist', `${nodes.length} nodes, ${endpointRows.length} endpoints`);
const rowOf = (rows, key) => rows.find((r) => `${r.httpMethod} ${r.routePattern}` === key);
// ---- what the shipped seed says, and what the code says
const curList = rowOf(endpointRows, LIST.key), curCreate = rowOf(endpointRows, CREATE.key);
ok(curList && curList.featureCodes.join('|') === R && curList.permission === 'INVOICE_VIEW', 'SHIPPED: GET /invoices/pdf/bulk-downloads (history list) is mapped ONLY to the report item ' + R + ', permission INVOICE_VIEW unchanged');
ok(curCreate && curCreate.featureCodes.join('|') === F, 'SHIPPED: POST /invoices/pdf/bulk (create the ZIP job) stays on the FINANCE item ' + F);
ok(endpointRows.filter((r) => (r.featureCodes || []).includes(R)).length === 1, 'SHIPPED: exactly one endpoint is mapped to the report item (the history list)');
const reportNode = nodes.find((n) => n.code === R);
ok(reportNode && reportNode.featureType === 'REPORT' && reportNode.enforcement === 'API', 'catalogue declares the report item as an API-enforced REPORT feature (so an API row is expected)');

// real route + permission metadata of the controller
const routeOf = (handler) => '/' + Reflect.getMetadata('path', InvoiceController) + '/' + Reflect.getMetadata('path', InvoiceController.prototype[handler]);
ok(routeOf(LIST.handler) === '/invoices/pdf/bulk-downloads' && Reflect.getMetadata('method', InvoiceController.prototype[LIST.handler]) === 0, 'controller: the history list route is GET /invoices/pdf/bulk-downloads');
ok(routeOf(CREATE.handler) === '/invoices/pdf/bulk' && Reflect.getMetadata('method', InvoiceController.prototype[CREATE.handler]) === 1, 'controller: the create route is POST /invoices/pdf/bulk');
ok((Reflect.getMetadata(PERMISSIONS_KEY, InvoiceController.prototype[LIST.handler]) || []).join() === 'INVOICE_VIEW', 'controller: the history list requires INVOICE_VIEW (role permission, checked by PermissionsGuard before licensing)');

// ---- who uses the list endpoint
const FE = path.resolve(__dirname, '../../../medi_waste_management_frontend_integration/frontend/src');
const walk = (d, acc = []) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f, acc); else if (/\.(tsx?)$/.test(e.name)) acc.push(f); } return acc; };
const callers = fs.existsSync(FE) ? walk(FE).filter((f) => /bulk-downloads/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(FE, f).replace(/\\/g, '/')) : null;
ok(callers === null || (callers.some((c) => c === 'services/invoiceService.ts') && !callers.some((c) => /pages\/(desktop|mobile)\/(?!reports\/)/.test(c) && !/reportPermissions/.test(c))), 'frontend: the history list is requested only by the Bulk ZIP report (through invoiceService.getBulkDownloadHistory)', JSON.stringify(callers));
const dl = fs.readFileSync(path.resolve(__dirname, '../../src/modules/invoice/presentation/invoice-download.controller.ts'), 'utf8');
ok(/shouldDenyDownload\([^)]*\['FINANCE\.INVOICE_MGMT\.BULK_ZIP'\]/.test(dl), 'public token download (/download/bulk/:token) stays on the FINANCE item: a ZIP the customer generated (or was emailed) is still governed by Finance');

// ------------------------------------------------------------------ the real service / interceptor / guard over a fake repository
const buildCatalogue = () => nodes.map((n) => ({ ...n }));
const flagsOf = (disabled) => { const f = new Map(); for (const n of nodes) if (!n.core) f.set(n.code, !disabled.some((d) => n.code === d || n.code.startsWith(d + '.'))); return f; };
const LEGACY_ROWS = endpointRows.map((r) => (`${r.httpMethod} ${r.routePattern}` === LIST.key ? { ...r, featureCodes: [F] } : r)); // the mapping before the correction
const world = (rows, disabled) => {
  const repo = { loadCatalogue: async () => buildCatalogue(), loadEndpointMap: async () => rows, loadCompanyFlags: async () => ({ flags: flagsOf(disabled), version: 'v' }), getSetting: async (k) => (k === 'mode' ? 'ENFORCE' : 'OFF') };
  const svc = new EntitlementService(repo, { get: (k) => (k === 'app' ? { superAdmin: {} } : undefined) }, { flagsTtlMs: 0, modesTtlMs: 0, catalogueTtlMs: 0, endpointMapTtlMs: 0 });
  const interceptor = new EntitlementInterceptor(svc, { isHcfPrincipal: async () => false, ownersOfRefs: async () => new Map() });
  const guard = new PermissionsGuard(new Reflector(), { get: () => ({ superAdmin: {} }) });
  return { svc, interceptor, guard };
};
const CUSTOMER = (permissions) => ({ userId: 'u1', userName: 'cust', email: 'cust@x.test', companyId: 'c-1', permissions });
const SUPER = { userId: '00000000-0000-0000-0000-000000000001', userName: 'superadmin', email: 'superadmin@medi-waste.io', companyId: SYSTEM_COMPANY_ID, permissions: [] };
/** guard (RBAC, 403 "Missing required permissions") then interceptor (licensing, 403 FEATURE_NOT_LICENSED), like the real request pipeline */
const call = async (w, user, ep) => {
  const handlerFn = ep.handler ? InvoiceController.prototype[ep.handler] : function noop() {};
  const req = { user, method: ep.method, route: { path: ep.key.split(' ')[1] }, query: {}, params: {}, body: {} };
  const ctx = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => req }), getHandler: () => handlerFn, getClass: () => (ep.handler ? InvoiceController : class X {}) };
  try { w.guard.canActivate(ctx); } catch (e) { return { allowed: false, by: 'rbac', message: e.message }; }
  try { await lastValueFrom(w.interceptor.intercept(ctx, { handle: () => of('ran') })); return { allowed: true }; } catch (e) { const r = e.getResponse ? e.getResponse() : {}; return { allowed: false, by: 'license', code: r.code, feature: r.feature }; }
};
const PERMS = ['INVOICE_VIEW', 'INVOICE_CREATE', 'FINANCE_VIEW', 'MENU_FINANCE_VIEW', 'MENU_REPORTS_VIEW'];
const scenarios = async (label, rows, expectIndependent) => {
  console.log(`\n== ${label}`);
  const T = async (disabled, user, ep) => call(world(rows, disabled), user, ep);
  // Finance enabled + Bulk ZIP report disabled
  const a1 = await T([R], CUSTOMER(PERMS), LIST), a2 = await T([R], CUSTOMER(PERMS), CREATE), a3 = await T([R], CUSTOMER(PERMS), FIN_LIST);
  if (expectIndependent) ok(!a1.allowed && a1.by === 'license' && a1.code === 'FEATURE_NOT_LICENSED' && a1.feature === R, 'Finance on + Bulk ZIP off: the report API is DENIED (FEATURE_NOT_LICENSED, ' + R + ')', JSON.stringify(a1));
  else ok(a1.allowed, 'Finance on + Bulk ZIP off: the report API is STILL ALLOWED (the defect)', JSON.stringify(a1));
  ok(a2.allowed && a3.allowed, 'Finance on + Bulk ZIP off: Finance keeps working (create ZIP job, list invoices)', JSON.stringify([a2, a3]));
  // both enabled
  const b1 = await T([], CUSTOMER(PERMS), LIST), b2 = await T([], CUSTOMER(PERMS), CREATE);
  ok(b1.allowed && b2.allowed, 'both on + INVOICE_VIEW: report API and Finance both allowed', JSON.stringify([b1, b2]));
  // both disabled
  const c1 = await T([R, F], CUSTOMER(PERMS), LIST), c2 = await T([R, F], CUSTOMER(PERMS), CREATE);
  ok(!c1.allowed && !c2.allowed, 'both off: report API and ZIP generation both denied', JSON.stringify([c1, c2]));
  // report on, Finance bulk ZIP off
  const d1 = await T([F], CUSTOMER(PERMS), LIST), d2 = await T([F], CUSTOMER(PERMS), CREATE);
  if (expectIndependent) ok(d1.allowed && !d2.allowed, 'Finance Bulk ZIP off + report on: report API allowed (independent), ZIP generation denied', JSON.stringify([d1, d2]));
  else ok(!d1.allowed && !d2.allowed, 'Finance Bulk ZIP off + report on: report API is denied too (the two are tied together)', JSON.stringify([d1, d2]));
  // whole modules
  const e1 = await T(['REPORTS'], CUSTOMER(PERMS), LIST), e2 = await T(['FINANCE'], CUSTOMER(PERMS), FIN_LIST);
  ok((expectIndependent ? !e1.allowed : true) && !e2.allowed, 'REPORTS module off: report API denied; FINANCE module off: finance list denied', JSON.stringify([e1, e2]));
  // role permission missing: entitlement alone grants nothing
  const f1 = await T([], CUSTOMER(['FINANCE_VIEW']), LIST);
  ok(!f1.allowed && f1.by === 'rbac' && /Missing required permissions: INVOICE_VIEW/.test(f1.message), 'entitled but INVOICE_VIEW missing: still denied (RBAC), entitlement grants nothing', JSON.stringify(f1));
  // SuperAdmin
  const g1 = await T([R, F, 'REPORTS', 'FINANCE'], SUPER, LIST), g2 = await T([R, F, 'REPORTS', 'FINANCE'], SUPER, CREATE);
  ok(g1.allowed && g2.allowed, 'SuperAdmin: allowed even with everything disabled (unchanged)', JSON.stringify([g1, g2]));
  // customer holding the wildcard is licensed like any customer
  const h1 = await T([R], CUSTOMER(['*']), LIST);
  ok(expectIndependent ? (!h1.allowed && h1.by === 'license') : h1.allowed, 'customer user holding "*": entitlement still applies (not an exemption)', JSON.stringify(h1));
};

(async () => {
  await scenarios('LEGACY mapping (before the correction: history list tied to the Finance item)', LEGACY_ROWS, false);
  await scenarios('SHIPPED mapping (GET /invoices/pdf/bulk-downloads -> ' + R + ' only)', endpointRows, true);

  console.log('\n== The either-of alternative (' + F + ' | ' + R + ') is NOT independent');
  const EITHER = LEGACY_ROWS.map((r) => (`${r.httpMethod} ${r.routePattern}` === LIST.key ? { ...r, featureCodes: [F, R] } : r));
  const x1 = await call(world(EITHER, [R]), CUSTOMER(PERMS), LIST), x2 = await call(world(EITHER, [F]), CUSTOMER(PERMS), LIST);
  ok(x1.allowed, 'either-of: Finance on + Bulk ZIP report OFF -> the report API is still allowed, so the requirement is NOT met (rejected design)', JSON.stringify(x1));
  ok(x2.allowed, 'either-of: Finance Bulk ZIP off + report on -> allowed (fine), but the first result already rules this design out');

  console.log('\n== The correction is exactly one row; Finance regression');
  const changed = endpointRows.filter((r, i) => JSON.stringify(r) !== JSON.stringify(LEGACY_ROWS[i]));
  ok(changed.length === 1 && `${changed[0].httpMethod} ${changed[0].routePattern}` === LIST.key, 'exactly one endpoint row differs', JSON.stringify(changed.map((c) => c.routePattern)));
  const plans = [[], [R], [F], ['FINANCE'], ['REPORTS'], [F, R]];
  let diffs = [];
  for (const row of endpointRows) {
    const key = `${row.httpMethod} ${row.routePattern}`;
    if (key === LIST.key || !row.featureCodes) continue;
    for (const plan of plans) {
      const a = await call(world(LEGACY_ROWS, plan), CUSTOMER(['*']), { method: row.httpMethod, key, handler: null });
      const b = await call(world(endpointRows, plan), CUSTOMER(['*']), { method: row.httpMethod, key, handler: null });
      if (a.allowed !== b.allowed) diffs.push(`${key} plan=${plan}`);
    }
  }
  ok(diffs.length === 0, `every other mapped endpoint (${endpointRows.filter((r) => r.featureCodes).length - 1}) gets the same licensing decision before and after the correction, under ${plans.length} entitlement plans`, diffs.slice(0, 5).join('; '));
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS', e); process.exit(1); });
