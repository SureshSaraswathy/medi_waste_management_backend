// Branding endpoints x entitlement interceptor, in every rollout mode, WITHOUT a database.
// REAL EntitlementInterceptor + REAL SuperAdmin rules; the service is a stand-in whose endpoint map is read from the
// generated review CSV (docs/entitlements/endpoint-mapping-review.csv) so the test checks what the catalogue really says.
// Proves: every route of BrandingController is mapped EXEMPT (so a customer user is never blocked or shadow-logged as
// "unmapped"), public routes pass, licensed routes are still enforced (control), and no mode is changed by the test.
// Env: DIST = compiled backend (tsc --outDir). Run: DIST=<dist> NODE_PATH=<backend>/node_modules node test/entitlements/test-branding-endpoint-mapping.js
require('reflect-metadata');
const fs = require('fs'), path = require('path');
const { lastValueFrom, of } = require('rxjs');
const D = process.env.DIST;
const REQ = (p) => require(D + p);
const { EntitlementInterceptor } = REQ('/modules/entitlement/presentation/entitlement.interceptor');
const { isPlatformAdminUser } = REQ('/modules/entitlement/domain/entitlement.rules');

let pass = 0, fail = 0;
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : x); };

// ---- endpoint map from the CSV
const csv = fs.readFileSync(path.join(__dirname, '../../docs/entitlements/endpoint-mapping-review.csv'), 'utf8').replace(/\r/g, '').trim().split('\n').slice(1)
  .map((l) => l.match(/"((?:[^"]|"")*)"/g).map((c) => c.slice(1, -1).replace(/""/g, '"')));
const baseMap = new Map(csv.map((c) => [`${c[0]} ${c[1]}`, { httpMethod: c[0], routePattern: c[1], controller: c[2], featureCodes: c[6] ? c[6].split('|') : null, tenantMode: c[8] || null }]));

// ---- routes actually declared by the compiled BrandingController
const { BrandingController } = REQ('/modules/branding/branding.controller');
const routes = [];
for (const name of Object.getOwnPropertyNames(BrandingController.prototype)) {
  if (name === 'constructor') continue;
  const fn = BrandingController.prototype[name];
  const m = Reflect.getMetadata('method', fn); const p = Reflect.getMetadata('path', fn);
  if (m === undefined) continue;
  routes.push({ method: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'][m], path: '/branding/' + String(p).replace(/^\//, '') });
}

const CUSTOMER = { userId: 'b1111111-1111-4111-8111-111111111111', companyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', userName: 'admin', roles: ['admin'], permissions: ['COMPANY_VIEW'] };
const SUPER = { userId: '00000000-0000-0000-0000-000000000001', companyId: '00000000-0000-0000-0000-000000000000', userName: 'superadmin', roles: ['superadmin'], permissions: ['*'] };

const make = (mode, map, entitled = false) => {
  const shadow = [];
  const svc = {
    getModes: async () => ({ mode, tenantMode: 'OFF' }),
    getEndpointMap: async () => map,
    isPlatformAdmin: (u) => isPlatformAdminUser(u, { userId: '00000000-0000-0000-0000-000000000001', email: 'superadmin@medi-waste.io', username: 'superadmin' }),
    recordCoverage: () => {},
    recordShadow: (e) => shadow.push(e),
    isEntitled: async () => entitled,
  };
  const ic = new EntitlementInterceptor(svc, { isHcfPrincipal: async () => false });
  const run = async (user, method, route) => {
    const ctx = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ user, method, route: { path: route } }) }) };
    try { await lastValueFrom(ic.intercept(ctx, { handle: () => of('OK') })); return { ok: true }; }
    catch (e) { return { ok: false, code: e.response && e.response.code }; }
  };
  return { run, shadow };
};

(async () => {
  console.log('[1] every BrandingController route is in the catalogue as EXEMPT');
  ok(routes.length >= 5, `controller declares ${routes.length} routes: ${routes.map((r) => r.method + ' ' + r.path).join(', ')}`);
  ok(routes.some((r) => r.method === 'GET' && r.path === '/branding/access'), 'GET /branding/access exists on the controller');
  for (const r of routes) {
    const row = baseMap.get(`${r.method} ${r.path}`);
    ok(!!row && row.controller === 'branding' && !row.featureCodes, `${r.method} ${r.path} mapped EXEMPT`, JSON.stringify(row));
  }

  console.log('[2] a customer user is never blocked or shadow-logged on a branding route, in OFF / SHADOW / ENFORCE');
  for (const mode of ['OFF', 'SHADOW', 'ENFORCE']) {
    const t = make(mode, baseMap);
    for (const r of routes) {
      const res = await t.run(CUSTOMER, r.method, r.path);
      ok(res.ok, `${mode}: ${r.method} ${r.path} passes the interceptor`, JSON.stringify(res));
    }
    ok(t.shadow.length === 0, `${mode}: nothing recorded as UNMAPPED / DISABLED`, JSON.stringify(t.shadow));
  }

  console.log('[3] control: WITHOUT the mapping the old behaviour is what the review found (proves the test can fail)');
  const withoutAccess = new Map(baseMap); withoutAccess.delete('GET /branding/access');
  let t = make('ENFORCE', withoutAccess); let res = await t.run(CUSTOMER, 'GET', '/branding/access');
  ok(!res.ok && res.code === 'ENDPOINT_NOT_MAPPED', 'ENFORCE without mapping -> 403 ENDPOINT_NOT_MAPPED', JSON.stringify(res));
  t = make('SHADOW', withoutAccess); res = await t.run(CUSTOMER, 'GET', '/branding/access');
  ok(res.ok && t.shadow.length === 1 && t.shadow[0].reason === 'UNMAPPED', 'SHADOW without mapping -> request passes, one UNMAPPED shadow record');

  console.log('[4] licensing is still enforced for licensed routes (company logo = MASTER.COMPANY.*), SuperAdmin stays exempt');
  t = make('ENFORCE', baseMap, false); res = await t.run(CUSTOMER, 'GET', '/companies/:id/logo');
  ok(!res.ok && res.code === 'FEATURE_NOT_LICENSED', 'ENFORCE: GET /companies/:id/logo blocked when the feature is not licensed', JSON.stringify(res));
  t = make('ENFORCE', baseMap, true); res = await t.run(CUSTOMER, 'GET', '/companies/:id/logo');
  ok(res.ok, 'ENFORCE: GET /companies/:id/logo allowed when licensed');
  t = make('ENFORCE', baseMap, false); res = await t.run(SUPER, 'GET', '/companies/:id/logo');
  ok(res.ok, 'ENFORCE: SuperAdmin is never licensed away');
  t = make('SHADOW', baseMap, false); res = await t.run(CUSTOMER, 'GET', '/companies/:id/logo');
  ok(res.ok && t.shadow.length === 1 && t.shadow[0].reason === 'DISABLED', 'SHADOW: would-be refusal is recorded, request passes');

  console.log('[5] public routes carry no user: the interceptor never touches them');
  t = make('ENFORCE', new Map());
  res = await t.run(undefined, 'GET', '/branding/app-logo/meta'); ok(res.ok, 'ENFORCE: GET /branding/app-logo/meta (no token) passes');
  res = await t.run(undefined, 'GET', '/branding/app-logo'); ok(res.ok, 'ENFORCE: GET /branding/app-logo (no token) passes');

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
