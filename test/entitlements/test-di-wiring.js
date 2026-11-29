// NestJS dependency-injection wiring of the modules touched by the tenant-isolation / SuperAdmin work, using the REAL module
// classes, controllers, services and providers of the compiled backend in Nest testing modules.
// ONLY the database connections are faked (a fake DataSource per connection name, so TypeOrmModule.forFeature can create its
// repositories) and the configuration is a plain object: no database, no network, nothing is initialised (compile() resolves the
// whole provider graph and instantiates every provider; lifecycle hooks such as onModuleInit are NOT run).
// Env: DIST = compiled backend. Run: DIST=<dist> NODE_PATH=<backend>/node_modules node test/entitlements/test-di-wiring.js
require('reflect-metadata');
const os = require('os'), path = require('path'), fs = require('fs');
const D = process.env.DIST;
const REQ = (p) => require(D + p);
const { Test } = require('@nestjs/testing');
const { ConfigModule, ConfigService } = require('@nestjs/config');
const { getDataSourceToken } = require('@nestjs/typeorm');

let pass = 0, fail = 0;
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : x); };

const upload = fs.mkdtempSync(path.join(os.tmpdir(), 'di-wiring-'));
const appConfig = () => ({
  app: {
    uploadDir: upload,
    jwt: { secret: 'di-test-secret', expiresIn: '1h' },
    superAdmin: { userId: '00000000-0000-0000-0000-000000000001', username: 'superadmin', email: 'superadmin@medi-waste.io', password: 'x', staticOtp: '123456' },
    otp: { enabled: false }, email: { enabled: false }, port: 0,
  },
});

// a fake DataSource: just enough for TypeOrmModule.forFeature / @InjectDataSource to build repositories and for constructors to run
const fakeRepo = (entity) => ({ target: entity, metadata: { name: entity && entity.name }, manager: { getRepository: fakeRepo, query: async () => [] }, createQueryBuilder: () => ({}), find: async () => [], findOne: async () => null });
const fakeDs = (name) => ({ options: { type: 'postgres', name }, entityMetadatas: [], isInitialized: true, name,
  getRepository: fakeRepo, getTreeRepository: fakeRepo, query: async () => [], createQueryBuilder: () => ({}), manager: { getRepository: fakeRepo, query: async () => [] }, createQueryRunner: () => ({}) });
class FakeDb {}
const fakeDbModule = () => ({ module: FakeDb, global: true,
  providers: ['master', 'transaction', 'report'].map((n) => ({ provide: getDataSourceToken(n), useValue: fakeDs(n) })).concat([{ provide: 'BullQueue_invoice-queue', useValue: { add: async () => ({ id: 'job' }), process() {}, on() {} } }]), // the Bull queue (needs Redis) is faked
  exports: ['master', 'transaction', 'report'].map((n) => getDataSourceToken(n)).concat(['BullQueue_invoice-queue']) });

// AppModule imports the @Global EntitlementModule next to every feature module; do the same here, otherwise a feature module would
// (rightly) fail to find EntitlementService / TenantOwnershipService
const { EntitlementModule } = REQ('/modules/entitlement/entitlement.module');
const compile = (Mod) => Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [appConfig] }), fakeDbModule(), ...(Mod === EntitlementModule ? [] : [EntitlementModule]), Mod] }).compile();

const { EntitlementService } = REQ('/modules/entitlement/application/entitlement.service');
const { TenantOwnershipService } = REQ('/modules/entitlement/application/tenant-ownership.service');

const CASES = [
  ['EntitlementModule', '/modules/entitlement/entitlement.module', 'EntitlementModule', async (m) => {
    ok(m.get(EntitlementService, { strict: false }) instanceof EntitlementService, 'EntitlementService is provided');
    ok(m.get(TenantOwnershipService, { strict: false }) instanceof TenantOwnershipService, 'TenantOwnershipService is provided (and exported for other modules)');
    const { EntitlementMeController } = REQ('/modules/entitlement/presentation/entitlement-me.controller');
    ok(m.get(EntitlementMeController, { strict: false }).svc instanceof EntitlementService, 'EntitlementMeController receives EntitlementService');
    const { EntitlementAdminGuard } = REQ('/modules/entitlement/presentation/entitlement-admin.guard');
    ok(m.get(EntitlementAdminGuard, { strict: false }) instanceof EntitlementAdminGuard, 'EntitlementAdminGuard is provided');
  }],
  ['ReportsModule', '/modules/reports/reports.module', 'ReportsModule', async (m) => {
    const { ReportsController } = REQ('/modules/reports/presentation/reports.controller');
    const { OperatorPcbReportQueryService } = REQ('/modules/reports/application/services/operator-pcb-report-query.service');
    ok(m.get(ReportsController, { strict: false }).entitlements instanceof EntitlementService, 'ReportsController receives EntitlementService');
    ok(m.get(OperatorPcbReportQueryService, { strict: false }).ownership instanceof TenantOwnershipService, 'OperatorPcbReportQueryService receives TenantOwnershipService');
  }],
  ['HcfAmendmentModule', '/modules/hcf-amendment/hcf-amendment.module', 'HcfAmendmentModule', async (m) => {
    const { HcfAmendmentController } = REQ('/modules/hcf-amendment/presentation/hcf-amendment.controller');
    const c = m.get(HcfAmendmentController, { strict: false });
    ok(c.entitlements instanceof EntitlementService && c.ownership instanceof TenantOwnershipService, 'HcfAmendmentController receives EntitlementService + TenantOwnershipService');
  }],
  ['DashboardModule', '/modules/dashboard/dashboard.module', 'DashboardModule', async (m) => {
    const { DashboardController } = REQ('/modules/dashboard/dashboard.controller');
    const c = m.get(DashboardController, { strict: false });
    ok(c.entitlements instanceof EntitlementService && c.ownership instanceof TenantOwnershipService, 'DashboardController receives EntitlementService + TenantOwnershipService');
  }],
  ['CompanyModule', '/modules/company/company.module', 'CompanyModule', async (m) => {
    const { CompanyController } = REQ('/modules/company/presentation/company.controller');
    const c = m.get(CompanyController, { strict: false });
    ok(c.configService instanceof ConfigService, 'CompanyController receives ConfigService');
  }],
  ['BrandingModule', '/modules/branding/branding.module', 'BrandingModule', async (m) => {
    const { BrandingController } = REQ('/modules/branding/branding.controller');
    ok(m.get(BrandingController, { strict: false }) instanceof BrandingController, 'BrandingController is provided');
  }],
  ['AgreementModule', '/modules/agreement/agreement.module', 'AgreementModule', async (m) => {
    const { AgreementController } = REQ('/modules/agreement/presentation/agreement.controller');
    const c = m.get(AgreementController, { strict: false });
    ok(c.entitlements instanceof EntitlementService && c.agreementRepository && typeof c.agreementRepository.getContractCompanyId === 'function', 'AgreementController receives EntitlementService + the agreement repository');
  }],
  ['BarcodeLabelModule', '/modules/barcode-label/barcode-label.module', 'BarcodeLabelModule', async (m) => {
    const { BarcodeLabelController } = REQ('/modules/barcode-label/presentation/barcode-label.controller');
    ok(m.get(BarcodeLabelController, { strict: false }).entitlements instanceof EntitlementService, 'BarcodeLabelController receives EntitlementService');
  }],
  ['InvoiceModule', '/modules/invoice/invoice.module', 'InvoiceModule', async (m) => {
    const { InvoiceController } = REQ('/modules/invoice/presentation/invoice.controller');
    const { BatchController } = REQ('/modules/invoice/presentation/batch.controller');
    ok(m.get(InvoiceController, { strict: false }).entitlements instanceof EntitlementService, 'InvoiceController receives EntitlementService');
    ok(m.get(BatchController, { strict: false }).entitlements instanceof EntitlementService, 'BatchController receives EntitlementService');
  }],
  ['PaymentModule', '/modules/payment/payment.module', 'PaymentModule', async (m) => {
    const { PaymentController } = REQ('/modules/payment/presentation/payment.controller');
    ok(m.get(PaymentController, { strict: false }).entitlements instanceof EntitlementService, 'PaymentController receives EntitlementService');
  }],
  ['FinBalanceModule', '/modules/fin-balance/fin-balance.module', 'FinBalanceModule', async (m) => {
    const { FinBalanceController } = REQ('/modules/fin-balance/presentation/fin-balance.controller');
    ok(m.get(FinBalanceController, { strict: false }).entitlements instanceof EntitlementService, 'FinBalanceController receives EntitlementService');
  }],
  ['UserModule', '/modules/user/user.module', 'UserModule', async (m) => {
    const { UserController } = REQ('/modules/user/presentation/user.controller');
    ok(m.get(UserController, { strict: false }).entitlements instanceof EntitlementService, 'UserController receives EntitlementService');
  }],
  ['AuthModule', '/modules/auth/auth.module', 'AuthModule', async (m) => {
    const { PermissionService } = REQ('/modules/auth/services/permission.service');
    const { PermissionsGuard } = REQ('/modules/auth/guards/permissions.guard');
    const { SuperAdminGuard } = REQ('/modules/auth/guards/super-admin.guard');
    ok(m.get(PermissionService, { strict: false }).configService instanceof ConfigService, 'PermissionService receives ConfigService');
    ok(m.get(PermissionsGuard, { strict: false }) instanceof PermissionsGuard, 'PermissionsGuard is provided');
    ok(typeof SuperAdminGuard === 'function', 'SuperAdminGuard class loads');
  }],
];

(async () => {
  for (const [label, file, exportName, check] of CASES) {
    console.log(`[${label}]`);
    let mod;
    try { mod = REQ(file)[exportName]; } catch (e) { ok(false, `${label}: the module file loads`, e.message); continue; }
    let ref;
    try { ref = await compile(mod); ok(true, `${label}: the whole provider graph resolves (real classes, fake connections)`); }
    catch (e) { ok(false, `${label}: the whole provider graph resolves`, String(e.message).split('\n')[0]); continue; }
    try { await check(ref); } catch (e) { ok(false, `${label}: wiring checks ran`, e.message); }
    await ref.close().catch(() => {});
  }
  fs.rmSync(upload, { recursive: true, force: true });
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
