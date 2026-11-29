// SuperAdmin identity: who is the platform administrator? REAL EntitlementService predicates, REAL EntitlementAdminGuard,
// REAL EntitlementInterceptor (licensing exemption) and the REAL Application Branding guard, no database.
// Entitlement MANAGEMENT and licensing EXEMPTION are asserted separately. Rollout mode is a stand-in value (ENFORCE) inside
// the test only; nothing is read from or written to any configuration or database.
// Env: DIST = compiled backend (tsc --outDir). Run: DIST=<dist> NODE_PATH=<backend>/node_modules node test/entitlements/test-superadmin-identity.js
require('reflect-metadata');
const { lastValueFrom, of } = require('rxjs');
const D = process.env.DIST;
const REQ = (p) => require(D + p);
const { EntitlementService } = REQ('/modules/entitlement/application/entitlement.service');
const { EntitlementAdminGuard } = REQ('/modules/entitlement/presentation/entitlement-admin.guard');
const { EntitlementInterceptor } = REQ('/modules/entitlement/presentation/entitlement.interceptor');
const { SuperAdminGuard } = REQ('/modules/auth/guards/super-admin.guard');
const { PermissionService } = REQ('/modules/auth/services/permission.service');
const { PermissionsGuard } = REQ('/modules/auth/guards/permissions.guard');
const { CompanyController } = REQ('/modules/company/presentation/company.controller');
const { EntitlementMeController } = REQ('/modules/entitlement/presentation/entitlement-me.controller');

let pass = 0, fail = 0;
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : x); };

// the trusted configuration (app.superAdmin) - the same shape and defaults as src/config/app.config.ts
const CFG = { userId: '00000000-0000-0000-0000-000000000001', email: 'superadmin@medi-waste.io', username: 'superadmin' };
const SYS = '00000000-0000-0000-0000-000000000000';
const C1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const config = { get: (k) => (k === 'app' ? { superAdmin: CFG } : undefined) };
const svc = Object.create(EntitlementService.prototype); svc.config = config;
const adminGuard = new EntitlementAdminGuard(svc);
const brandingGuard = new SuperAdminGuard(config);

const ctx = (user, extra = {}) => ({ getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ user, method: 'GET', route: { path: '/invoices' }, ...extra }) }) });
const manage = (u) => { try { return adminGuard.canActivate(ctx(u)) === true; } catch { return false; } };
const branding = (u) => { try { return brandingGuard.canActivate(ctx(u)) === true; } catch { return false; } };
// licensing exemption: a LICENSED route whose feature the customer does NOT have, in ENFORCE. Passing = exempt.
const exempt = async (u) => {
  const map = new Map([['GET /invoices', { httpMethod: 'GET', routePattern: '/invoices', controller: 'invoice', featureCodes: ['FINANCE.INVOICE.VIEW'] }]]);
  const fake = {
    getModes: async () => ({ mode: 'ENFORCE', tenantMode: 'OFF' }), getEndpointMap: async () => map, isPlatformAdmin: (x) => svc.isPlatformAdmin(x),
    recordCoverage: () => {}, recordShadow: () => {}, isEntitled: async () => false,
  };
  const ic = new EntitlementInterceptor(fake, { isHcfPrincipal: async () => false });
  try { await lastValueFrom(ic.intercept(ctx(u), { handle: () => of('OK') })); return true; } catch (e) { return false; }
};
const scope = (u) => { try { return svc.customerScope(u); } catch { return 'THROWS'; } };

// the seven scenarios of the security review (+ variants of the mismatched-identity case)
const S = [
  { n: '1 designated SuperAdmin (configured user id, system company, wildcard)', u: { userId: CFG.userId, userName: 'superadmin', email: CFG.email, companyId: SYS, permissions: ['*'], roles: ['superadmin'] }, admin: true },
  { n: '2a system-company token, designated user name only', u: { userId: 'x-1', userName: 'SuperAdmin', companyId: SYS }, admin: true },
  { n: '2b system-company token, designated e-mail only', u: { userId: 'x-2', email: 'SuperAdmin@Medi-Waste.io', companyId: SYS }, admin: true },
  { n: '3 CUSTOMER user named "superadmin"', u: { userId: 'c-3', userName: 'superadmin', companyId: C1, roles: ['admin'], permissions: ['COMPANY_VIEW'] }, admin: false },
  { n: '4 CUSTOMER user with e-mail superadmin@medi-waste.io', u: { userId: 'c-4', email: 'superadmin@medi-waste.io', companyId: C1 }, admin: false },
  { n: '5 customer admin holding the wildcard "*"', u: { userId: 'c-5', userName: 'boss', companyId: C1, permissions: ['*'], roles: ['admin'] }, admin: false },
  { n: '5b customer user with role superadmin / SUPER_ADMIN', u: { userId: 'c-5b', userName: 'r', companyId: C1, roles: ['superadmin', 'SUPER_ADMIN'] }, admin: false },
  { n: '6 customer admin, normal permissions', u: { userId: 'c-6', userName: 'admin', companyId: C1, permissions: ['COMPANY_EDIT', 'INVOICE_VIEW'], roles: ['admin'] }, admin: false },
  { n: '7a MISMATCH: designated user id on a customer company token', u: { userId: CFG.userId, userName: 'superadmin', companyId: C1, permissions: ['*'] }, admin: false },
  { n: '7b MISMATCH: designated identity with no company', u: { userId: CFG.userId, userName: 'superadmin' }, admin: false },
  { n: '7c MISMATCH: designated identity, null company', u: { userId: CFG.userId, userName: 'superadmin', companyId: null }, admin: false },
  { n: '7d MISMATCH: system company but a different identity', u: { userId: 'x-7', userName: 'someone', email: 'someone@x.io', companyId: SYS, permissions: ['*'], roles: ['superadmin'] }, admin: false },
  { n: '7e MISMATCH: look-alike company id', u: { userId: CFG.userId, userName: 'superadmin', companyId: '00000000-0000-0000-0000-000000000002' }, admin: false },
  { n: '7f no user', u: undefined, admin: false },
];

(async () => {
  console.log('[A] entitlement MANAGEMENT (EntitlementAdminGuard) - only the designated SuperAdmin');
  for (const s of S) ok(manage(s.u) === s.admin, `${s.n} -> manage ${s.admin ? 'ALLOWED' : 'DENIED'}`);

  console.log('[B] licensing EXEMPTION (interceptor, ENFORCE, unlicensed feature) - only the designated SuperAdmin');
  // A token WITHOUT a company never reaches the licensing step (the interceptor has no customer to license, and the JWT
  // strategy already rejects such a token with 401), so 7b / 7c are covered by [A] and [C] only.
  for (const s of S) { if (!s.u || !s.u.companyId) continue; ok((await exempt(s.u)) === s.admin, `${s.n} -> ${s.admin ? 'exempt (passes)' : 'licensed like any customer (blocked)'}`); }

  console.log('[C] platform-admin predicate and customer scoping (never list another customer)');
  for (const s of S) { ok(svc.isPlatformAdmin(s.u) === s.admin, `${s.n} -> isPlatformAdmin ${s.admin}`); }
  for (const s of S) { if (!s.u || !s.u.companyId) continue; const sc = scope(s.u); ok(s.admin ? sc === undefined : sc === s.u.companyId, `${s.n} -> customerScope ${s.admin ? 'unlimited' : 'limited to own company'}`, String(sc)); }
  ok(scope({ userId: 'z', userName: 'superadmin' }) === 'THROWS', 'no company and not designated -> customerScope refuses');

  console.log('[D] Application Branding authorization uses the SAME single rule (identity + system company)');
  const brandingExpect = { '1': true, '2a': true, '2b': true, '3': false, '4': false, '5': false, '5b': false, '6': false, '7a': false, '7b': false, '7c': false, '7d': false, '7e': false };
  // Branding no longer accepts the configured user id on its own: every platform check needs the system-company context.
  for (const s of S) { if (!s.u) continue; const k = s.n.split(' ')[0]; ok(branding(s.u) === brandingExpect[k], `${s.n} -> branding SuperAdmin ${brandingExpect[k]}`); }

  console.log('[E] everything the designated SuperAdmin can do is still possible (the real login token shape)');
  const loginToken = { userId: CFG.userId, userName: CFG.username, email: CFG.email, companyId: SYS, userRoleId: null, permissions: ['*'], channel: 'DESKTOP' };
  ok(manage(loginToken) && branding(loginToken) && (await exempt(loginToken)) && svc.isPlatformAdmin(loginToken), 'the exact claims LoginUseCase issues for SuperAdmin pass every check');

  console.log('[F] PermissionService: the platform wildcard is granted ONLY to the SuperAdmin identity on a system-company token');
  const permSvc = Object.create(PermissionService.prototype); permSvc.configService = config;
  for (const s of S) { if (!s.u) continue; const p = await permSvc.loadUserPermissions(s.u.userId, null, s.u.email, s.u.userName, s.u.companyId); ok(p.includes('*') === s.admin, `${s.n} -> receives '*' ${s.admin}`, JSON.stringify(p)); }
  ok(!(await permSvc.loadUserPermissions(CFG.userId, null, CFG.email, CFG.username)).includes('*'), 'no company context at all -> no wildcard (fails closed)');
  ok((await permSvc.loadUserPermissions(CFG.userId, null, CFG.email, CFG.username, SYS)).includes('*'), 'the login call for the SuperAdmin (system company) -> wildcard');

  console.log('[G] PermissionsGuard: SuperAdmin bypasses everything; a customer wildcard is ordinary RBAC; names and roles never bypass');
  const guard = new PermissionsGuard({ getAllAndOverride: () => ['SOME_PERMISSION_THE_USER_LACKS'] }, config);
  const gctx = (u) => ({ ...ctx(u), getHandler: () => function handler() {}, getClass: () => class Ctl {} });
  const guardOk = (u) => { try { return guard.canActivate(gctx(u)) === true; } catch (e) { if (!(e && e.getStatus)) throw e; return false; } };
  for (const s of S) { if (!s.u) continue; const exp = s.admin || (s.u.permissions || []).includes('*'); ok(guardOk(s.u) === exp, `${s.n} -> permission check ${exp ? 'passes' : 'refused'}`); }
  ok(!guardOk({ userId: 'c', userName: 'x', companyId: C1, roles: ['superadmin'], permissions: ['OTHER'] }), 'a roles claim of superadmin never bypasses');

  console.log('[H] CompanyController logo/company scope (assertOwnCompany): only the SuperAdmin crosses companies');
  const cc = Object.create(CompanyController.prototype); cc.configService = config;
  const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const own = (u, id) => { try { cc.assertOwnCompany(u, id); return true; } catch { return false; } };
  for (const s of S) { if (!s.u || !s.u.companyId) continue; ok(own(s.u, OTHER) === s.admin, `${s.n} -> another company's logo ${s.admin ? 'ALLOWED' : 'DENIED'}`); }
  ok(own(S[5].u, C1) && own(S[3].u, C1), 'customer users (even with * or the name) still manage their OWN company');

  console.log('[I] reserved identities cannot be registered as customer accounts');
  const reserved = (i) => { try { svc.assertIdentityNotReserved(i); return false; } catch (e) { return !!(e && e.getStatus && e.getStatus() === 400); } };
  ok(reserved({ userName: 'superadmin' }) && reserved({ userName: ' SuperAdmin ' }), 'user name superadmin (any case/spacing) is refused');
  ok(reserved({ email: 'superadmin@medi-waste.io' }) && reserved({ userName: 'ok', email: 'SuperAdmin@Medi-Waste.io' }), 'the configured SuperAdmin e-mail is refused');
  ok(!reserved({ userName: 'john', email: 'john@customer.com' }) && !reserved({}) && !reserved({ userName: null, email: undefined }), 'ordinary identities and empty values are accepted');

  console.log('[J] GET /entitlements/me reports isSuperAdmin from the same rule');
  const me = new EntitlementMeController({ isPlatformAdmin: (u) => svc.isPlatformAdmin(u), getCatalogue: async () => ({ byCode: new Map() }), getModes: async () => ({ mode: 'ENFORCE', tenantMode: 'OFF' }), effectiveFor: async () => ({ modules: [], submodules: [], features: [] }) });
  for (const s of S) { if (!s.u) continue; const r = await me.me({ user: s.u }); ok(r.data.isSuperAdmin === s.admin, `${s.n} -> /me isSuperAdmin ${s.admin}`); }

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
