// Role endpoints and the tenant boundary, in EVERY rollout mode, on a REAL PostgreSQL engine (PGlite, in memory): the REAL RoleController,
// PermissionsController, role use cases / repository and TypeORM entities. Synthetic fictional companies only; no database server, no .env.
// The boundary must hold with tenant_mode OFF, SHADOW and ENFORCE alike (the controllers enforce it themselves, using entitlements.customerScope).
// Env: DIST = compiled backend, PGLITE = PGlite package folder.   Run: DIST=<dist> PGLITE=<...> NODE_PATH=<backend>/node_modules node test/entitlements/test-role-tenant-isolation.js
require('reflect-metadata');
const D = process.env.DIST;
const REQ = (p) => require(D + p);
const { createDataSource } = require('./pglite-typeorm');
const { RoleController } = REQ('/modules/role/presentation/role.controller');
const { PermissionsController } = REQ('/modules/permission/presentation/permissions.controller');
const { RoleEntity } = REQ('/modules/role/infrastructure/persistence/role.entity');
const { PermissionEntity } = REQ('/modules/permission/infrastructure/persistence/permission.entity');
const { RolePermissionEntity } = REQ('/modules/permission/infrastructure/persistence/role-permission.entity');
const { RoleRepository } = REQ('/modules/role/infrastructure/persistence/role.repository');
const { CreateRoleUseCase } = REQ('/modules/role/application/use-cases/create-role.use-case');
const { GetRoleUseCase } = REQ('/modules/role/application/use-cases/get-role.use-case');
const { GetAllRolesUseCase } = REQ('/modules/role/application/use-cases/get-all-roles.use-case');
const { UpdateRoleUseCase } = REQ('/modules/role/application/use-cases/update-role.use-case');
const { DeleteRoleUseCase } = REQ('/modules/role/application/use-cases/delete-role.use-case');
const { EntitlementService } = REQ('/modules/entitlement/application/entitlement.service');
const { SYSTEM_COMPANY_ID } = REQ('/modules/entitlement/domain/entitlement.rules');

let pass = 0, fail = 0;
const ok = (c, n, x) => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : (x || '')); };
const A = 'aaaaaaaa-0000-4000-8000-00000000000a', B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const ROLE_A = 'a1111111-0000-4000-8000-000000000001', ROLE_B = 'b2222222-0000-4000-8000-000000000002';
const status = async (p) => { try { await p; return 200; } catch (e) { return e.getStatus ? e.getStatus() : 500; } };

(async () => {
  const { ds: master, db } = await createDataSource('master', [RoleEntity, PermissionEntity, RolePermissionEntity]);
  const roleRepo = master.getRepository(RoleEntity);
  await roleRepo.insert([{ roleId: ROLE_A, companyId: A, roleName: 'Alpha admin', status: 'Active' }, { roleId: ROLE_B, companyId: B, roleName: 'Beta admin', status: 'Active' }]);
  const repo = new RoleRepository(roleRepo);
  const getUc = new GetRoleUseCase(repo);
  const ent = (tenantMode) => new EntitlementService({ loadCatalogue: async () => [], loadEndpointMap: async () => [], loadCompanyFlags: async () => ({ flags: new Map(), version: 'v' }), getSetting: async (k) => (k === 'mode' ? 'OFF' : tenantMode) }, { get: (k) => (k === 'app' ? { superAdmin: {} } : undefined) }, { flagsTtlMs: 0, modesTtlMs: 0, catalogueTtlMs: 0, endpointMapTtlMs: 0 });
  const roleCtl = (mode) => new RoleController(new CreateRoleUseCase(repo), getUc, new GetAllRolesUseCase(repo), new UpdateRoleUseCase(repo), new DeleteRoleUseCase(repo), ent(mode));
  const permCtl = (mode) => new PermissionsController({ clearRoleCache() {} }, master.getRepository(PermissionEntity), master.getRepository(RolePermissionEntity), roleRepo, ent(mode));
  const reqOf = (user) => ({ user });
  const custA = { userId: 'ca000000-0000-4000-8000-0000000000a1', userName: 'alpha', companyId: A, permissions: ['ROLE_VIEW', 'ROLE_CREATE', 'ROLE_EDIT', 'ROLE_DELETE', 'ROLE_PERMISSIONS_MANAGE'] };
  const custAWildcard = { userId: 'ca000000-0000-4000-8000-0000000000a2', userName: 'alphaowner', companyId: A, permissions: ['*'] }; // a customer user holding '*' is NOT the platform administrator
  const superU = { userId: '00000000-0000-0000-0000-000000000001', userName: 'superadmin', email: 'superadmin@medi-waste.io', companyId: SYSTEM_COMPANY_ID, permissions: [] };
  const noCompany = { userId: 'ca000000-0000-4000-8000-0000000000a3', userName: 'orphan', permissions: ['ROLE_VIEW'] };
  const rowOf = async (id) => (await db.query(`SELECT role_name, is_deleted, company_id FROM roles WHERE role_id = $1`, [id])).rows[0];
  const count = async (companyId) => (await db.query(`SELECT count(*)::int n FROM roles WHERE company_id = $1`, [companyId])).rows[0].n;

  for (const mode of ['OFF', 'SHADOW', 'ENFORCE']) {
    console.log(`\n[tenant_mode ${mode}] the boundary is enforced by the controllers themselves`);
    const rc = roleCtl(mode), pc = permCtl(mode);
    // ---- list
    const own = (await rc.findAll(undefined, undefined, reqOf(custA))).data;
    ok(own.length >= 1 && own.every((r) => r.companyId === A), 'list without a company: only the caller\'s own roles', JSON.stringify(own.map((r) => r.companyId)));
    ok((await status(rc.findAll(B, undefined, reqOf(custA)))) === 403, 'list naming another company: refused (403)');
    ok((await rc.findAll(A, undefined, reqOf(custA))).data.every((r) => r.companyId === A), 'list naming its own company: allowed');
    ok((await rc.findAll(B, undefined, reqOf(superU))).data.some((r) => r.roleId === ROLE_B), 'platform SuperAdmin: may list any company\'s roles');
    // ---- get
    ok((await rc.findOne(ROLE_A, reqOf(custA))).data.roleId === ROLE_A, 'get own role: allowed');
    const foreignGet = await status(rc.findOne(ROLE_B, reqOf(custA))), missingGet = await status(rc.findOne('99999999-0000-4000-8000-000000000009', reqOf(custA)));
    ok(foreignGet === 404 && missingGet === 404, 'get another company\'s role: 404, exactly like a role that does not exist', `${foreignGet}/${missingGet}`);
    ok((await rc.findOne(ROLE_B, reqOf(superU))).data.roleId === ROLE_B, 'platform SuperAdmin: may read any role');
    // ---- update
    const before = await rowOf(ROLE_B);
    ok((await status(rc.update(ROLE_B, { roleName: 'hijacked' }, reqOf(custA)))) === 404 && (await rowOf(ROLE_B)).role_name === before.role_name, 'update another company\'s role: 404 and the row is unchanged');
    ok((await status(rc.update(ROLE_A, { roleName: 'Alpha admin' }, reqOf(custA)))) === 200, 'update own role: allowed');
    // ---- create
    const nBefore = await count(B);
    ok((await status(rc.create({ companyId: B, roleName: 'planted-' + mode }, reqOf(custA)))) === 403 && (await count(B)) === nBefore, 'create naming another company: refused (403), no row created');
    const made = await rc.create({ companyId: A, roleName: 'own-' + mode }, reqOf(custA));
    ok(made.data.companyId === A, 'create for its own company: allowed');
    const forced = await rc.create({ roleName: 'forced-' + mode }, reqOf(custA));
    ok(forced.data.companyId === A, 'create without a company: the caller\'s own company is used (never another)');
    const superMade = await rc.create({ companyId: B, roleName: 'by-super-' + mode }, reqOf(superU));
    ok(superMade.data.companyId === B, 'platform SuperAdmin: may create a role for any company');
    // ---- delete
    ok((await status(rc.remove(ROLE_B, reqOf(custA)))) === 404 && (await rowOf(ROLE_B)).is_deleted === false, 'delete another company\'s role: 404 and the row is still there');
    ok((await status(rc.remove(made.data.roleId, reqOf(custA)))) === 200 && (await status(rc.remove(forced.data.roleId, reqOf(custA)))) === 200, 'delete own roles: allowed (no refusal)');
    const gone = await rowOf(made.data.roleId);
    ok(!gone || gone.is_deleted === true, 'the deleted own role is gone (or soft-deleted)', JSON.stringify(gone));
    const superGone = async () => { const r = await rowOf(superMade.data.roleId); return !r || r.is_deleted === true; };
    ok((await status(rc.remove(superMade.data.roleId, reqOf(superU)))) === 200 && (await superGone()), 'platform SuperAdmin: may delete any company\'s role');
    // ---- role permissions (PermissionsController)
    ok((await status(pc.getRolePermissions(ROLE_B, reqOf(custA)))) === 404 && (await status(pc.replaceRolePermissions(ROLE_B, { permissionCodes: [] }, reqOf(custA)))) === 404, 'role-permissions GET / PUT on another company\'s role: 404');
    ok((await status(pc.getRolePermissions(ROLE_A, reqOf(custA)))) === 200, 'role-permissions GET on its own role: allowed');
    // ---- who is NOT exempt
    ok((await status(rc.findOne(ROLE_B, reqOf(custAWildcard)))) === 404 && (await status(rc.findAll(B, undefined, reqOf(custAWildcard)))) === 403, 'a customer user holding the wildcard permission is still limited to its own company');
    ok((await status(rc.findAll(undefined, undefined, reqOf(noCompany)))) === 403 && (await status(rc.findOne(ROLE_A, reqOf(noCompany)))) === 403, 'a token without a company gets nothing (403)');
  }

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS', e); process.exit(1); });
