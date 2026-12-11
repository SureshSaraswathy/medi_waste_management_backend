// Role-permission save / retrieve / replace on a REAL PostgreSQL engine (PGlite, in memory) with the REAL PermissionsController,
// TypeORM repositories and entities. Synthetic fictional companies / roles / permissions only; no database server, no .env.
// Tenant isolation uses the REAL EntitlementInterceptor + EntitlementService + TenantOwnershipService (endpoint-map row copied from the shipped seed).
// Env: DIST = compiled backend, PGLITE = PGlite package folder.   Run: DIST=<dist> PGLITE=<...> NODE_PATH=<backend>/node_modules node test/entitlements/test-role-permission-persistence.js
require('reflect-metadata');
const fs = require('fs'), path = require('path');
const D = process.env.DIST;
const REQ = (p) => require(D + p);
const { createDataSource } = require('./pglite-typeorm');
const { PermissionsController } = REQ('/modules/permission/presentation/permissions.controller');
const { PermissionEntity } = REQ('/modules/permission/infrastructure/persistence/permission.entity');
const { RolePermissionEntity } = REQ('/modules/permission/infrastructure/persistence/role-permission.entity');
const { RoleEntity } = REQ('/modules/role/infrastructure/persistence/role.entity');
const { EntitlementService } = REQ('/modules/entitlement/application/entitlement.service');
const { EntitlementInterceptor } = REQ('/modules/entitlement/presentation/entitlement.interceptor');
const { TenantOwnershipService } = REQ('/modules/entitlement/application/tenant-ownership.service');
const { PermissionsGuard } = REQ('/modules/auth/guards/permissions.guard');
const { SYSTEM_COMPANY_ID } = REQ('/modules/entitlement/domain/entitlement.rules');
const { Reflector } = require('@nestjs/core');
const { of, lastValueFrom } = require('rxjs');

let pass = 0, fail = 0;
const ok = (c, n, x) => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : (x || '')); };
const A = 'aaaaaaaa-0000-4000-8000-00000000000a', B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const ROLE_A = 'a1111111-0000-4000-8000-000000000001', ROLE_B = 'b2222222-0000-4000-8000-000000000002';
const CODES = ['INVOICE_VIEW', 'INVOICE_CREATE', 'INVOICE_EDIT', 'COMPANY_VIEW', 'HCF_VIEW', 'HCF_EDIT', 'DISTRICT_VIEW', 'ROLE_PERMISSIONS_MANAGE'];

(async () => {
  const { ds: master, db } = await createDataSource('master', [RoleEntity, PermissionEntity, RolePermissionEntity]);
  const { ds: tx } = await createDataSource('transaction', []);
  const roleRepo = master.getRepository(RoleEntity), permRepo = master.getRepository(PermissionEntity), rpRepo = master.getRepository(RolePermissionEntity);
  await roleRepo.insert([{ roleId: ROLE_A, companyId: A, roleName: 'Alpha admin', status: 'Active' }, { roleId: ROLE_B, companyId: B, roleName: 'Beta admin', status: 'Active' }]);
  await permRepo.insert(CODES.map((c) => ({ permissionCode: c, permissionName: c, moduleName: 'Synthetic', isActive: true })));
  await permRepo.insert({ permissionCode: 'LEGACY_INACTIVE', permissionName: 'old', moduleName: 'Synthetic', isActive: false });
  const cleared = [];
  const entFor = (tenantMode) => new EntitlementService({ loadCatalogue: async () => [], loadEndpointMap: async () => [], loadCompanyFlags: async () => ({ flags: new Map(), version: 'v' }), getSetting: async (k) => (k === 'mode' ? 'OFF' : tenantMode || 'OFF') }, { get: (k) => (k === 'app' ? { superAdmin: {} } : undefined) }, { flagsTtlMs: 0, modesTtlMs: 0, catalogueTtlMs: 0, endpointMapTtlMs: 0 });
  const rawController = (tenantMode) => new PermissionsController({ clearRoleCache: (id) => cleared.push(id) }, permRepo, rpRepo, roleRepo, entFor(tenantMode));
  const SUPER_USER = { userId: '00000000-0000-0000-0000-000000000001', userName: 'superadmin', email: 'superadmin@medi-waste.io', companyId: SYSTEM_COMPANY_ID, permissions: [] };
  // sections [1]-[5] test persistence, normalisation and atomicity: they run as the platform SuperAdmin (not company limited); section [6] tests the tenant boundary
  const mkController = () => { const ctl = rawController('OFF'); const SU = { user: SUPER_USER }; return new Proxy(ctl, { get(t, k) { if (k === 'getRolePermissions') return (id) => t.getRolePermissions(id, SU); if (k === 'replaceRolePermissions') return (id, b) => t.replaceRolePermissions(id, b, SU); const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; } }); };
  const stored = async (roleId) => (await db.query(`SELECT p.permission_code c FROM role_permissions rp JOIN permissions p ON p."permissionId" = rp.permission_id WHERE rp.role_id = $1 ORDER BY 1`, [roleId])).rows.map((r) => r.c);
  const status = async (p) => { try { await p; return 200; } catch (e) { return e.getStatus ? e.getStatus() : 500; } };

  console.log('\n[1] catalogue');
  let c = mkController();
  const all = (await c.listAll()).data;
  ok(all.length === CODES.length && !all.some((p) => p.permissionCode === 'LEGACY_INACTIVE'), `GET /permissions lists the ${CODES.length} ACTIVE permissions (the inactive one is hidden)`, String(all.length));

  console.log('\n[2] assign several permissions, save, retrieve, refresh');
  const first = ['INVOICE_VIEW', 'INVOICE_CREATE', 'COMPANY_VIEW', 'HCF_VIEW'];
  const put1 = await c.replaceRolePermissions(ROLE_A, { permissionCodes: first });
  ok(put1.data.length === 4 && JSON.stringify(await stored(ROLE_A)) === JSON.stringify([...first].sort()), 'PUT stores exactly the 4 codes in the database', JSON.stringify(await stored(ROLE_A)));
  c = mkController(); // a brand new controller + repositories = "refresh"
  const got = (await c.getRolePermissions(ROLE_A)).data;
  ok(JSON.stringify([...got].sort()) === JSON.stringify([...first].sort()), 'GET /permissions/roles/:id returns the saved codes after a refresh (persisted, not cached in the controller)', JSON.stringify(got));
  ok(cleared.includes(ROLE_A), 'the permission cache of that role is cleared so the change takes effect immediately');
  ok((await stored(ROLE_B)).length === 0, 'another company\'s role (Beta) was not touched by the save');

  console.log('\n[3] duplicates, whitespace, unknown codes, bad input');
  await c.replaceRolePermissions(ROLE_A, { permissionCodes: ['HCF_VIEW', 'HCF_VIEW', '  HCF_EDIT  ', '', 'HCF_VIEW'] });
  ok(JSON.stringify(await stored(ROLE_A)) === JSON.stringify(['HCF_EDIT', 'HCF_VIEW']), 'duplicates, blanks and surrounding spaces are normalised (2 rows, no duplicate key error)', JSON.stringify(await stored(ROLE_A)));
  const before = await stored(ROLE_A);
  ok((await status(c.replaceRolePermissions(ROLE_A, { permissionCodes: ['HCF_VIEW', 'NOT_A_REAL_CODE'] }))) === 400 && JSON.stringify(await stored(ROLE_A)) === JSON.stringify(before), 'an unknown code is refused (400) and the role keeps its previous permissions', JSON.stringify(await stored(ROLE_A)));
  ok((await status(c.replaceRolePermissions(ROLE_A, { permissionCodes: 'INVOICE_VIEW' }))) === 400 && (await status(c.replaceRolePermissions(ROLE_A, {}))) === 400, 'a non-array / missing permissionCodes is refused (400)');
  ok((await status(c.replaceRolePermissions('99999999-0000-4000-8000-000000000009', { permissionCodes: [] }))) === 404 && (await status(c.getRolePermissions('99999999-0000-4000-8000-000000000009'))) === 404, 'an unknown role is 404 for save and for retrieve');
  await c.replaceRolePermissions(ROLE_A, { permissionCodes: ['INVOICE_VIEW'] });
  ok((await status(c.replaceRolePermissions(ROLE_A, { permissionCodes: ['LEGACY_INACTIVE'] }))) === 200 && JSON.stringify(await stored(ROLE_A)) === JSON.stringify(['LEGACY_INACTIVE']), 'an INACTIVE (obsolete) code can still be mapped (documented behaviour: "active or inactive; allow mapping anyway")');

  console.log('\n[4] remove selected permissions and save again');
  await c.replaceRolePermissions(ROLE_A, { permissionCodes: ['INVOICE_VIEW', 'INVOICE_CREATE', 'INVOICE_EDIT', 'COMPANY_VIEW'] });
  await c.replaceRolePermissions(ROLE_A, { permissionCodes: ['INVOICE_VIEW', 'COMPANY_VIEW'] });
  const after = await stored(ROLE_A);
  ok(JSON.stringify(after) === JSON.stringify(['COMPANY_VIEW', 'INVOICE_VIEW']) && !after.includes('INVOICE_CREATE') && !after.includes('INVOICE_EDIT'), 'the removed permissions (INVOICE_CREATE, INVOICE_EDIT) are gone from the database', JSON.stringify(after));
  ok(JSON.stringify([...(await mkController().getRolePermissions(ROLE_A)).data].sort()) === JSON.stringify(after), 'and a fresh retrieve agrees');
  await c.replaceRolePermissions(ROLE_A, { permissionCodes: [] });
  ok((await stored(ROLE_A)).length === 0, 'an empty list clears every permission of the role');
  await c.replaceRolePermissions(ROLE_A, { permissionCodes: ['INVOICE_VIEW', 'HCF_VIEW'] });

  console.log('\n[5] atomicity: a failure while saving must not leave the role with NO permissions');
  const { EntityManager } = require('typeorm');
  const goodState = await stored(ROLE_A);
  const originalInsert = EntityManager.prototype.insert; // Repository.insert and a transaction's manager.insert both end up here
  EntityManager.prototype.insert = async function (target, ...rest) { if (target === RolePermissionEntity) throw new Error('simulated database failure during insert'); return originalInsert.call(this, target, ...rest); };
  let failing;
  try { failing = await status(c.replaceRolePermissions(ROLE_A, { permissionCodes: ['COMPANY_VIEW', 'HCF_EDIT'] })); } finally { EntityManager.prototype.insert = originalInsert; }
  const afterFail = await stored(ROLE_A);
  ok(failing !== 200 && JSON.stringify(afterFail) === JSON.stringify(goodState), 'a failed save leaves the previous permissions intact (delete + insert are one transaction)', `before=${JSON.stringify(goodState)} after=${JSON.stringify(afterFail)}`);

  console.log('\n[6] tenant isolation (real interceptor + ownership lookup) and SuperAdmin');
  const sql = fs.readFileSync(path.resolve(__dirname, '../../migrations/entitlements_002_catalogue_seed.sql'), 'utf8').replace(/\r/g, '');
  const rowsOf = (route, method) => { const m = new RegExp(`\\('${method}', '${route.replace(/[/:]/g, (x) => '\\' + x)}', '([^']*)', NULL, '[A-Z]+', '[^']*', '([A-Z_]+)', '([A-Z_]+)', '([a-z]+)', '([a-z_]+)', '([a-z_]+)', '([A-Za-z]+)'`).exec(sql); return m; };
  const mm = rowsOf('/permissions/roles/:roleId', 'PUT');
  ok(mm && mm[3] === 'DIRECT' && mm[4] === 'master' && mm[5] === 'roles' && mm[6] === 'role_id' && mm[7] === 'roleId', 'the shipped endpoint map declares DIRECT tenant ownership on master.roles.role_id by :roleId for PUT and GET', mm && mm.slice(1).join('|'));
  const mapRows = ['GET', 'PUT'].map((method) => ({ httpMethod: method, routePattern: '/permissions/roles/:roleId', featureCodes: null, exemptReason: null, mappingSource: 'DERIVED', controller: 'permissions', tenantMode: 'DIRECT', tenantDb: 'master', tenantTable: 'roles', tenantPk: 'role_id', tenantParam: 'roleId', tenantViaSql: null, bodyHasCompany: false, queryHasCompany: false, deprecated: false }));
  const world = (tenantMode) => {
    const repo = { loadCatalogue: async () => [], loadEndpointMap: async () => mapRows, loadCompanyFlags: async () => ({ flags: new Map(), version: 'v' }), getSetting: async (k) => (k === 'mode' ? 'OFF' : tenantMode) };
    const svc = new EntitlementService(repo, { get: (k) => (k === 'app' ? { superAdmin: {} } : undefined) }, { flagsTtlMs: 0, modesTtlMs: 0, catalogueTtlMs: 0, endpointMapTtlMs: 0 });
    return { tenantMode, interceptor: new EntitlementInterceptor(svc, new TenantOwnershipService(master, tx)), guard: new PermissionsGuard(new Reflector(), { get: () => ({ superAdmin: {} }) }) };
  };
  const custA = { userId: 'ua', userName: 'alpha', companyId: A, permissions: ['ROLE_PERMISSIONS_MANAGE'] };
  const superU = { userId: '00000000-0000-0000-0000-000000000001', userName: 'superadmin', email: 'superadmin@medi-waste.io', companyId: SYSTEM_COMPANY_ID, permissions: [] };
  const through = async (w, user, method, roleId, body) => {
    const handler = method === 'PUT' ? PermissionsController.prototype.replaceRolePermissions : PermissionsController.prototype.getRolePermissions;
    const req = { user, method, route: { path: '/permissions/roles/:roleId' }, params: { roleId }, query: {}, body: body || {} };
    const ctx = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => req }), getHandler: () => handler, getClass: () => PermissionsController };
    try { w.guard.canActivate(ctx); await lastValueFrom(w.interceptor.intercept(ctx, { handle: () => of('ran') })); } catch (e) { return { allowed: false, code: e.getResponse ? (e.getResponse().code || e.message) : e.message }; }
    const ctl = rawController(w.tenantMode); // the handler only runs when both guard and interceptor allowed the request; it gets the real caller
    try { await (method === 'PUT' ? ctl.replaceRolePermissions(roleId, body, { user }) : ctl.getRolePermissions(roleId, { user })); } catch (e) { return { allowed: false, code: 'HTTP_' + (e.getStatus ? e.getStatus() : 500) }; }
    return { allowed: true };
  };
  await c.replaceRolePermissions(ROLE_B, { permissionCodes: ['HCF_VIEW'] });
  const beta0 = await stored(ROLE_B);
  const enf = world('ENFORCE');
  const own = await through(enf, custA, 'PUT', ROLE_A, { permissionCodes: ['COMPANY_VIEW'] });
  const crossPut = await through(enf, custA, 'PUT', ROLE_B, { permissionCodes: ['INVOICE_VIEW', 'INVOICE_EDIT'] });
  const crossGet = await through(enf, custA, 'GET', ROLE_B);
  ok(own.allowed && JSON.stringify(await stored(ROLE_A)) === JSON.stringify(['COMPANY_VIEW']), 'ENFORCE: a customer can save its OWN role');
  ok(!crossPut.allowed && crossPut.code === 'TENANT_MISMATCH' && !crossGet.allowed && crossGet.code === 'TENANT_MISMATCH', 'ENFORCE: another company cannot modify (403 TENANT_MISMATCH) or read (403) the role');
  ok(JSON.stringify(await stored(ROLE_B)) === JSON.stringify(beta0), 'ENFORCE: the refused attempt changed nothing in the other company\'s role', JSON.stringify(await stored(ROLE_B)));
  const sup = await through(enf, superU, 'PUT', ROLE_B, { permissionCodes: ['HCF_VIEW', 'HCF_EDIT'] });
  ok(sup.allowed && JSON.stringify(await stored(ROLE_B)) === JSON.stringify(['HCF_EDIT', 'HCF_VIEW']), 'ENFORCE: the platform SuperAdmin can still manage any company\'s role (unchanged)');
  const noPerm = await through(enf, { ...custA, permissions: ['INVOICE_VIEW'] }, 'PUT', ROLE_A, { permissionCodes: [] });
  ok(!noPerm.allowed, 'a user without ROLE_PERMISSIONS_MANAGE is refused by RBAC before any of this');
  // the controller itself enforces the boundary whatever the rollout mode (the interceptor is only the second line of defence)
  for (const mode of ['OFF', 'SHADOW']) {
    const w = world(mode); const before = await stored(ROLE_B);
    const cp = await through(w, custA, 'PUT', ROLE_B, { permissionCodes: ['COMPANY_VIEW'] }); const cg = await through(w, custA, 'GET', ROLE_B);
    ok(!cp.allowed && cp.code === 'HTTP_404' && !cg.allowed && cg.code === 'HTTP_404' && JSON.stringify(await stored(ROLE_B)) === JSON.stringify(before), `tenant_mode ${mode}: another company's role is refused by the controller itself (404, like a missing role) and nothing changes`, JSON.stringify([cp, cg]));
    ok((await through(w, custA, 'PUT', ROLE_A, { permissionCodes: ['COMPANY_VIEW'] })).allowed, `tenant_mode ${mode}: the customer can still save its OWN role`);
    ok((await through(w, superU, 'PUT', ROLE_B, { permissionCodes: before })).allowed, `tenant_mode ${mode}: the platform SuperAdmin can still manage any company's role`);
  }

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS', e); process.exit(1); });
