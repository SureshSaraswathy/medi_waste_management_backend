// Applies the approved one-row correction to an ISOLATED in-memory PostgreSQL (PGlite, synthetic fictional customers):
//   GET /invoices/pdf/bulk-downloads : FINANCE.INVOICE_MGMT.BULK_ZIP  ->  REPORTS.FINANCE_BILLING.BULK_ZIP_REPORT
// It never connects to any real database and never reads a .env file.
// Steps: migrations 001-004 with the PRE-correction seed -> verify the target row -> run the exact UPDATE -> prove exactly one row changed
// and nothing else did -> prove the regenerated seed converges to the same state -> idempotency -> rollback.
// Env: PGLITE=<pglite package folder>.   Run: PGLITE=<...> node test/entitlements/test-bulk-zip-mapping-apply.js
const fs = require('fs'), path = require('path');
const BE = path.resolve(__dirname, '../..');
const { build, adapt, loadReal } = require('./synthetic-replica');
const { runAll, FILES } = require(BE + '/scripts/entitlements/run-migrations.js');

let pass = 0, fail = 0;
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : x); };
const F = 'FINANCE.INVOICE_MGMT.BULK_ZIP', R = 'REPORTS.FINANCE_BILLING.BULK_ZIP_REPORT';
const read = (f) => fs.readFileSync(path.join(BE, 'migrations', f), 'utf8');
const NEW002 = read('entitlements_002_catalogue_seed.sql');
const oldRow = (t) => t.replace(`('GET', '/invoices/pdf/bulk-downloads', '${R}',`, `('GET', '/invoices/pdf/bulk-downloads', '${F}',`);
const OLD002 = oldRow(NEW002.replace(/\r/g, ''));
const files = (v002) => FILES.map(([id, f]) => [id, id === '002' ? v002 : read(f)]);
const q = async (db, sql, p) => (await db.query(sql, p)).rows;
const q1 = async (db, sql, p) => (await q(db, sql, p))[0];
const tableHash = async (db, t, order) => q1(db, `SELECT count(*)::int n, md5(coalesce(string_agg(to_jsonb(x)::text, '|' ORDER BY ${order}), '')) h FROM ${t} x`);
const perRow = async (db) => Object.fromEntries((await q(db, `SELECT http_method||' '||route_pattern k, md5(to_jsonb(x)::text) h FROM endpoint_feature_map x`)).map((r) => [r.k, r.h]));
const TARGET = `http_method = 'GET' AND route_pattern = '/invoices/pdf/bulk-downloads'`;
const UPDATE_SQL = `UPDATE endpoint_feature_map
   SET feature_code = '${R}'
 WHERE http_method = 'GET' AND route_pattern = '/invoices/pdf/bulk-downloads'
   AND feature_code = '${F}'`;
const ROLLBACK_SQL = `UPDATE endpoint_feature_map
   SET feature_code = '${F}'
 WHERE http_method = 'GET' AND route_pattern = '/invoices/pdf/bulk-downloads'
   AND feature_code = '${R}'`;

(async () => {
  ok(OLD002 !== NEW002.replace(/\r/g, '') && OLD002.includes(`'/invoices/pdf/bulk-downloads', '${F}'`), 'pre-correction seed reconstructed (only that one line differs from the regenerated file)');
  const real = await loadReal();
  console.log('\n[1] isolated database: migrations 001-004 with the PRE-correction seed');
  const db = await build(real);
  const r = await runAll({ client: adapt(db), files: files(OLD002), log: () => {} });
  ok(r.ok && !r.rolledBack, 'migrations apply and commit', r.reason);
  const rows0 = await q1(db, 'SELECT count(*)::int n FROM endpoint_feature_map');
  console.log(`   endpoint_feature_map rows: ${rows0.n}`);

  console.log('\n[2] verify the target before changing anything');
  const target = await q(db, `SELECT http_method, route_pattern, feature_code, mapping_source, permission_code FROM endpoint_feature_map WHERE ${TARGET}`);
  console.log('   target row:', JSON.stringify(target));
  ok(target.length === 1 && target[0].feature_code === F && target[0].permission_code === 'INVOICE_VIEW', 'exactly one target row, currently on the FINANCE item, permission INVOICE_VIEW');
  const matching = await q1(db, `SELECT count(*)::int n FROM endpoint_feature_map WHERE ${TARGET} AND feature_code = '${F}'`);
  ok(matching.n === 1, 'the UPDATE would affect exactly 1 row (pre-check count = 1)');
  const post = await q(db, `SELECT feature_code FROM endpoint_feature_map WHERE http_method = 'POST' AND route_pattern = '/invoices/pdf/bulk'`);
  ok(post.length === 1 && post[0].feature_code === F, 'POST /invoices/pdf/bulk (ZIP creation) is on the FINANCE item');
  ok((await q1(db, `SELECT count(*)::int n FROM application_features WHERE feature_code IN ('${F}', '${R}') AND status = 'Active'`)).n === 2, 'both entitlement items exist and are Active');

  const before = { rows: await perRow(db), map: await tableHash(db, 'endpoint_feature_map', 'x.http_method, x.route_pattern'), ce: await tableHash(db, 'company_entitlements', 'x.company_id, x.entity_code'), feat: await tableHash(db, 'application_features', 'x.feature_code'), audit: await q1(db, 'SELECT count(*)::int n FROM company_entitlement_audit').catch(() => null), roles: await tableHash(db, 'role_permissions', 'x."rolePermissionId"'), companies: await tableHash(db, 'companies', 'x.company_id') };

  console.log('\n[3] execute the approved UPDATE (in a transaction)');
  console.log('   SQL executed:\n' + UPDATE_SQL.split('\n').map((l) => '     ' + l).join('\n'));
  await db.query('BEGIN');
  const res = await db.query(UPDATE_SQL);
  console.log(`   affected rows: ${res.affectedRows}`);
  if (res.affectedRows !== 1) { await db.query('ROLLBACK'); ok(false, 'exactly one row affected', String(res.affectedRows)); process.exit(1); }
  await db.query('COMMIT');
  ok(res.affectedRows === 1, 'exactly one row affected (committed)');

  console.log('\n[4] nothing else changed');
  const after = { rows: await perRow(db), map: await tableHash(db, 'endpoint_feature_map', 'x.http_method, x.route_pattern'), ce: await tableHash(db, 'company_entitlements', 'x.company_id, x.entity_code'), feat: await tableHash(db, 'application_features', 'x.feature_code'), roles: await tableHash(db, 'role_permissions', 'x."rolePermissionId"'), companies: await tableHash(db, 'companies', 'x.company_id') };
  const changed = Object.keys(after.rows).filter((k) => after.rows[k] !== before.rows[k]);
  ok(changed.length === 1 && changed[0] === 'GET /invoices/pdf/bulk-downloads', 'exactly one endpoint_feature_map row differs (by row hash)', JSON.stringify(changed));
  ok(after.map.n === before.map.n, `row count unchanged (${after.map.n})`);
  const t2 = await q1(db, `SELECT feature_code, mapping_source, permission_code FROM endpoint_feature_map WHERE ${TARGET}`);
  ok(t2.feature_code === R && t2.mapping_source === 'EXPLICIT' && t2.permission_code === 'INVOICE_VIEW', 'target row now maps to the report item; source EXPLICIT and permission INVOICE_VIEW unchanged', JSON.stringify(t2));
  ok((await q1(db, `SELECT feature_code FROM endpoint_feature_map WHERE http_method='POST' AND route_pattern='/invoices/pdf/bulk'`)).feature_code === F, 'POST /invoices/pdf/bulk (ZIP creation) still on the FINANCE item');
  ok(JSON.stringify(after.ce) === JSON.stringify(before.ce), 'company_entitlements (customer assignments) byte-identical');
  ok(JSON.stringify(after.feat) === JSON.stringify(before.feat), 'application_features (catalogue) byte-identical');
  ok(JSON.stringify(after.roles) === JSON.stringify(before.roles) && JSON.stringify(after.companies) === JSON.stringify(before.companies), 'role_permissions and companies byte-identical');

  console.log('\n[5] the regenerated seed converges to the same state; idempotency');
  const fresh = await build(real);
  const r2 = await runAll({ client: adapt(fresh), files: files(NEW002.replace(/\r/g, '')), log: () => {} });
  ok(r2.ok, 'a fresh isolated database built from the REGENERATED seed applies cleanly', r2.reason);
  const hFresh = await tableHash(fresh, 'endpoint_feature_map', 'x.http_method, x.route_pattern'), hUpd = await tableHash(db, 'endpoint_feature_map', 'x.http_method, x.route_pattern');
  // map_id is a generated uuid, so compare on the meaningful columns
  const cmp = async (d) => (await q(d, `SELECT md5(string_agg(concat_ws('~', http_method, route_pattern, feature_code, exempt_reason, mapping_source, controller, permission_code, tenant_mode, body_has_company, query_has_company), '|' ORDER BY http_method, route_pattern)) h FROM endpoint_feature_map`))[0].h;
  ok((await cmp(fresh)) === (await cmp(db)) && hFresh.n === hUpd.n, 'fresh-from-regenerated-seed and updated-by-UPDATE endpoint maps are identical on every mapping column');
  const again = await db.query(UPDATE_SQL);
  ok(again.affectedRows === 0, 'running the UPDATE again affects 0 rows (idempotent, guarded by the WHERE ... feature_code = old value)');
  await db.exec(NEW002.replace(/\r/g, ''));
  ok((await cmp(db)) === (await cmp(fresh)), 're-running the regenerated seed on the updated database leaves it unchanged (ON CONFLICT upsert agrees with the UPDATE)');

  console.log('\n[6] rollback');
  console.log('   rollback SQL:\n' + ROLLBACK_SQL.split('\n').map((l) => '     ' + l).join('\n'));
  const rb = await db.query(ROLLBACK_SQL);
  const back = await perRow(db);
  ok(rb.affectedRows === 1 && Object.keys(back).every((k) => back[k] === before.rows[k]), 'rollback SQL affects 1 row and restores every row hash to the pre-correction state');
  await db.query(UPDATE_SQL); // leave the isolated database in the corrected state
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS', e); process.exit(1); });
