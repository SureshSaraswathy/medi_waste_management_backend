// GET /companies and the tenant boundary, in EVERY rollout mode, on a REAL PostgreSQL engine (PGlite, in memory): the REAL CompanyController,
// CompanyRepository and CompanyEntity with three fictional companies (one inactive). No database server, no .env.
// A customer receives only ITS OWN company whatever the mode and whatever permissions it holds; only the platform SuperAdmin receives all.
// Env: DIST = compiled backend, PGLITE = PGlite package folder.   Run: DIST=<dist> PGLITE=<...> NODE_PATH=<backend>/node_modules node test/entitlements/test-company-list-isolation.js
require('reflect-metadata');
const D = process.env.DIST;
const REQ = (p) => require(D + p);
const { createDataSource } = require('./pglite-typeorm');
const { CompanyController } = REQ('/modules/company/presentation/company.controller');
const { CompanyEntity } = REQ('/modules/company/infrastructure/persistence/company.entity');
const { CompanyRepository } = REQ('/modules/company/infrastructure/persistence/company.repository');
const { EntitlementService } = REQ('/modules/entitlement/application/entitlement.service');
const { SYSTEM_COMPANY_ID } = REQ('/modules/entitlement/domain/entitlement.rules');

let pass = 0, fail = 0;
const ok = (c, n, x) => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : (x || '')); };
const A = 'aaaaaaaa-0000-4000-8000-00000000000a', B = 'bbbbbbbb-0000-4000-8000-00000000000b', C = 'cccccccc-0000-4000-8000-00000000000c';
const status = async (p) => { try { await p; return 200; } catch (e) { return e.getStatus ? e.getStatus() : 500; } };

(async () => {
  const { ds } = await createDataSource('master', [CompanyEntity]);
  const crepo = ds.getRepository(CompanyEntity);
  await crepo.insert([{ companyId: A, companyCode: 'ALPHA', companyName: 'Alpha Medical', status: 'Active' }, { companyId: B, companyCode: 'BETA', companyName: 'Beta Bio', status: 'Active' }, { companyId: C, companyCode: 'GAMMA', companyName: 'Gamma (inactive)', status: 'Inactive' }]);
  const ent = (tenantMode) => new EntitlementService({ loadCatalogue: async () => [], loadEndpointMap: async () => [], loadCompanyFlags: async () => ({ flags: new Map(), version: 'v' }), getSetting: async (k) => (k === 'mode' ? 'OFF' : tenantMode) }, { get: (k) => (k === 'app' ? { superAdmin: {} } : undefined) }, { flagsTtlMs: 0, modesTtlMs: 0, catalogueTtlMs: 0, endpointMapTtlMs: 0 });
  const logoService = { buildUrl: () => null };
  const mk = (mode) => new CompanyController({}, {}, {}, {}, {}, new CompanyRepository(crepo), logoService, { get: (k) => (k === 'app' ? { superAdmin: {} } : undefined) }, ent(mode));
  const reqOf = (user, query) => ({ user, query: query || {} });
  const custA = { userId: 'ca000000-0000-4000-8000-0000000000a1', userName: 'alpha', companyId: A, permissions: ['COMPANY_VIEW'] };
  const custAWildcard = { userId: 'ca000000-0000-4000-8000-0000000000a2', userName: 'alphaowner', companyId: A, permissions: ['*'] };
  const custC = { userId: 'ca000000-0000-4000-8000-0000000000c1', userName: 'gamma', companyId: C, permissions: ['COMPANY_VIEW'] };
  const superU = { userId: '00000000-0000-0000-0000-000000000001', userName: 'superadmin', email: 'superadmin@medi-waste.io', companyId: SYSTEM_COMPANY_ID, permissions: [] };
  const lookalike = { userId: 'ca000000-0000-4000-8000-0000000000a9', userName: 'superadmin', email: 'superadmin@medi-waste.io', companyId: A, permissions: ['*'] }; // a CUSTOMER user that is merely called superadmin
  const noCompany = { userId: 'ca000000-0000-4000-8000-0000000000a3', userName: 'orphan', permissions: ['COMPANY_VIEW'] };
  const ids = async (p) => (await p).data.map((c) => c.id).sort();

  for (const mode of ['OFF', 'SHADOW', 'ENFORCE']) {
    console.log(`\n[tenant_mode ${mode}] GET /companies`);
    const c = mk(mode);
    ok(JSON.stringify(await ids(c.findAll(undefined, reqOf(custA)))) === JSON.stringify([A]), 'customer: only its own company', JSON.stringify(await ids(c.findAll(undefined, reqOf(custA)))));
    ok(JSON.stringify(await ids(c.findAll('true', reqOf(custA)))) === JSON.stringify([A]), 'customer, activeOnly=true: still only its own company');
    ok(JSON.stringify(await ids(c.findAll(undefined, reqOf(custAWildcard)))) === JSON.stringify([A]), 'customer holding the wildcard permission: still only its own company (no bypass)');
    ok(JSON.stringify(await ids(c.findAll(undefined, reqOf(lookalike)))) === JSON.stringify([A]), 'a customer user merely CALLED superadmin / holding "*": only its own company');
    ok(JSON.stringify(await ids(c.findAll(undefined, reqOf(custA, { companyId: B, id: B })))) === JSON.stringify([A]), 'a company id supplied in the request cannot widen the result');
    ok(JSON.stringify(await ids(c.findAll(undefined, reqOf(custC)))) === JSON.stringify([C]) && JSON.stringify(await ids(c.findAll('true', reqOf(custC)))) === JSON.stringify([]), 'an inactive customer still sees only itself (and nothing at all with activeOnly=true)');
    ok((await status(c.findAll(undefined, reqOf(noCompany)))) === 403, 'a token without a company: 403');
    ok((await status(c.findAll(undefined, undefined))) === 403, 'no authenticated user at all: 403');
    ok(JSON.stringify(await ids(c.findAll(undefined, reqOf(superU)))) === JSON.stringify([A, B, C].sort()), 'platform SuperAdmin: every company', JSON.stringify(await ids(c.findAll(undefined, reqOf(superU)))));
    ok(JSON.stringify(await ids(c.findAll('true', reqOf(superU)))) === JSON.stringify([A, B].sort()), 'platform SuperAdmin, activeOnly=true: every ACTIVE company');
  }

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS', e); process.exit(1); });
