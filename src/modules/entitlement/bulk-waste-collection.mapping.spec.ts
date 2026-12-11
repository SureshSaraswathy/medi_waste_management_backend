import { spawnSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The four Bulk Waste Collection endpoints in the generated entitlement files (repository files only; nothing here touches a
 * database). The two :batchId routes must be scoped IN CODE: a batch id is not a waste_collection_id, so a direct tenant
 * lookup against waste_collections would be wrong.
 */
describe('Bulk Waste Collection entitlement mapping (generated files)', () => {
  const backend = join(__dirname, '../../..');
  const csv = readFileSync(join(backend, 'docs/entitlements/endpoint-mapping-review.csv'), 'utf8').replace(/\r/g, '').trim().split('\n');
  const sql = readFileSync(join(backend, 'migrations/entitlements_002_catalogue_seed.sql'), 'utf8').replace(/\r/g, '');
  const header = csv[0].split('","').map((h) => h.replace(/"/g, ''));
  const rows = csv.slice(1).map((line) => {
    const cells = line.replace(/^"/, '').replace(/"$/, '').split('","');
    return Object.fromEntries(header.map((h, i) => [h, cells[i]]));
  });
  const find = (method: string, route: string) => rows.filter((r) => r.method === method && r.route === route);

  const REQUIRED = [
    { method: 'POST', route: '/waste-collections/bulk/validate', handler: 'bulkValidate', permission: 'WASTE_COLLECTION_CREATE', feature: 'TRANSACTION.WASTE_COLLECTION.CREATE', tenant: '', body: 'Y' },
    { method: 'POST', route: '/waste-collections/bulk', handler: 'bulkCreate', permission: 'WASTE_COLLECTION_CREATE', feature: 'TRANSACTION.WASTE_COLLECTION.CREATE', tenant: '', body: 'Y' },
    { method: 'GET', route: '/waste-collections/bulk', handler: 'bulkList', permission: 'WASTE_COLLECTION_VIEW', feature: 'TRANSACTION.WASTE_COLLECTION.VIEW', tenant: '', body: '' },
    { method: 'GET', route: '/waste-collections/bulk/:batchId', handler: 'bulkFind', permission: 'WASTE_COLLECTION_VIEW', feature: 'TRANSACTION.WASTE_COLLECTION.VIEW', tenant: 'IN_CODE', body: '' },
    { method: 'POST', route: '/waste-collections/bulk/:batchId/cancel', handler: 'bulkCancel', permission: 'WASTE_COLLECTION_DELETE', feature: 'TRANSACTION.WASTE_COLLECTION.DELETE', tenant: 'IN_CODE', body: '' },
  ];

  it.each(REQUIRED)('maps $method $route exactly once with the right permission and feature', (e) => {
    const hit = find(e.method, e.route);
    expect(hit).toHaveLength(1);
    expect(hit[0]).toMatchObject({ controller: 'waste-collection', handler: e.handler, permission_code: e.permission, mapping_source: 'DERIVED', feature_codes_any_of: e.feature, exempt_reason: '', body_has_company: e.body });
  });

  it('the two :batchId routes are IN_CODE: no table, so no lookup against waste_collections.waste_collection_id', () => {
    for (const route of ['/waste-collections/bulk/:batchId', '/waste-collections/bulk/:batchId/cancel']) {
      const [row] = find(route.endsWith('cancel') ? 'POST' : 'GET', route);
      expect(row.tenant_mode).toBe('IN_CODE');
      expect(row.tenant_table).toBe('');
    }
    const batchSql = sql.split('\n').filter((l) => l.includes('/waste-collections/bulk/:batchId'));
    expect(batchSql).toHaveLength(2);
    for (const line of batchSql) {
      expect(line).toContain("'IN_CODE', NULL, NULL, NULL, 'batchId'"); // tenant_mode, db, table, pk are NULL; only the parameter name is kept
      expect(line).not.toContain('waste_collection_id');
      expect(line).not.toContain("'waste_collections'");
    }
  });

  it('the body routes validate the caller company in the interceptor too (body_has_company) and carry no path lookup', () => {
    for (const route of ['/waste-collections/bulk/validate', '/waste-collections/bulk']) {
      const [row] = find('POST', route);
      expect(row.body_has_company).toBe('Y');
      expect(row.tenant_mode).toBe('');
    }
  });

  it('the existing waste-collection mappings are unchanged', () => {
    const expected: [string, string, string, string, string][] = [
      ['GET', '/waste-collections/barcode/:barcode', 'WASTE_COLLECTION_VIEW', 'TRANSACTION.WASTE_COLLECTION.VIEW', 'DIRECT'],
      ['POST', '/waste-collections', 'WASTE_COLLECTION_CREATE', 'TRANSACTION.WASTE_COLLECTION.CREATE', ''],
      ['POST', '/waste-collections/:id/collect', 'WASTE_COLLECTION_EDIT', 'TRANSACTION.WASTE_COLLECTION.EDIT', 'DIRECT'],
      ['GET', '/waste-collections', 'WASTE_COLLECTION_VIEW', 'TRANSACTION.WASTE_COLLECTION.VIEW', ''],
      ['GET', '/waste-collections/:id', 'WASTE_COLLECTION_VIEW', 'TRANSACTION.WASTE_COLLECTION.VIEW', 'DIRECT'],
      ['PUT', '/waste-collections/:id', 'WASTE_COLLECTION_EDIT', 'TRANSACTION.WASTE_COLLECTION.EDIT', 'DIRECT'],
      ['DELETE', '/waste-collections/:id', 'WASTE_COLLECTION_DELETE', 'TRANSACTION.WASTE_COLLECTION.DELETE', 'DIRECT'],
      ['POST', '/barcode-bags/check', 'BARCODE_LABEL_CREATE', 'TRANSACTION.BARCODE_GENERATION.GENERATE', ''],
      ['POST', '/barcode-bags', 'BARCODE_LABEL_CREATE', 'TRANSACTION.BARCODE_GENERATION.GENERATE', ''],
      ['GET', '/users/username/:userName', 'USER_VIEW', 'ADMINISTRATION.USER_MGMT.VIEW', 'IN_CODE'],
    ];
    for (const [method, route, permission, feature, tenant] of expected) {
      const hit = find(method, route);
      expect(hit).toHaveLength(1);
      expect(hit[0]).toMatchObject({ permission_code: permission, feature_codes_any_of: feature, tenant_mode: tenant });
    }
  });

  it('every route in the CSV is unique (no duplicate method + route)', () => {
    const keys = rows.map((r) => `${r.method} ${r.route}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('the CSV and the seed SQL agree on the number of Bulk Collection rows', () => {
    expect(rows.filter((r) => r.route.startsWith('/waste-collections/bulk'))).toHaveLength(5);
    expect(sql.split('\n').filter((l) => l.includes("'/waste-collections/bulk"))).toHaveLength(5);
  });

  it('the generator is reproducible: running it again in check mode finds nothing to change', () => {
    const run = () => spawnSync(process.execPath, ['scripts/entitlements/build-seed.js', '--check'], { cwd: backend, encoding: 'utf8' });
    const first = run();
    const second = run();
    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    expect(first.stdout).toBe(second.stdout);
    expect(first.stdout).toMatch(/OK: \d+ endpoints mapped, generated files are up to date/);
  });
});
