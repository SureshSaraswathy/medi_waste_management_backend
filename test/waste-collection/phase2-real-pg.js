// Phase 2 integration test on a REAL PostgreSQL server: single-scan create with BarcodeReuseGuard, legacy barcodes, real
// concurrency, lock timeouts, atomicity, and the Edit weight rule. Plain Node (Jest cannot import TypeORM here).
//
// Safety: refuses to run unless the database name ends with "_gbtest" and the host is local. It never deletes or updates an
// existing row. It INSERTS only identifiable test rows: barcode_labels.barcode_value LIKE 'P2L%' and waste_collections whose
// notes are 'PHASE2-INTEGRATION-TEST'. Before/after fingerprints prove the schema and every other row are unchanged.
//
// Env: DIST=<compiled backend dist>  NODE_PATH=<backend>/node_modules
//      PG_HOST PG_PORT PG_USER PG_PASSWORD PG_DATABASE   (supplied by the caller's process environment)
const path = require('path');
require('reflect-metadata');
const { DataSource } = require('typeorm');
const { Client } = require('pg');

const DIST = process.env.DIST;
const cfg = { host: process.env.PG_HOST || 'localhost', port: Number(process.env.PG_PORT || 5432), user: process.env.PG_USER, password: process.env.PG_PASSWORD, database: process.env.PG_DATABASE };
if (!DIST) throw new Error('DIST is required');
if (!/_gbtest$/.test(cfg.database || '')) throw new Error('REFUSING: database name must end with _gbtest');
if (!/^(localhost|127\.0\.0\.1)$/.test(cfg.host)) throw new Error('REFUSING: host must be local');

const load = (p) => require(path.join(DIST, p));
const { WasteCollectionEntity } = load('modules/waste-collection/infrastructure/transaction/waste-collection.entity.js');
const { BarcodeLabelEntity } = load('modules/barcode-label/infrastructure/transaction/barcode-label.entity.js');
const { WasteCollectionRepository } = load('modules/waste-collection/infrastructure/persistence/waste-collection.repository.js');
const { CreateWasteCollectionUseCase } = load('modules/waste-collection/application/use-cases/create-waste-collection.use-case.js');
const { CollectWasteUseCase } = load('modules/waste-collection/application/use-cases/collect-waste.use-case.js');
const { BarcodeReuseGuard } = load('modules/waste-collection/application/services/barcode-reuse.guard.js');

const MARK = 'PHASE2-INTEGRATION-TEST';
const RUN = Date.now().toString(36).toUpperCase();
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '\n        ' + detail : ''}`); };
const code = (e) => (e && e.getResponse ? e.getResponse() : {});
const fail = (p) => p.then((v) => ({ ok: v }), (e) => ({ err: e }));

(async () => {
  const raw = new Client(cfg); await raw.connect();
  const q = async (sql, params) => (await raw.query(sql, params)).rows;
  if ((await q('select current_database() d'))[0].d !== cfg.database) throw new Error('wrong database');

  const fingerprint = async () => ({
    labelsCount: (await q(`SELECT count(*)::int n FROM barcode_labels`))[0].n,
    collectionsCount: (await q(`SELECT count(*)::int n FROM waste_collections`))[0].n,
    otherLabels: (await q(`SELECT count(*)::int n, md5(coalesce(string_agg(t::text, '|' ORDER BY barcode_label_id), '')) h FROM barcode_labels t WHERE barcode_value NOT LIKE 'P2L%'`))[0],
    otherCollections: (await q(`SELECT count(*)::int n, md5(coalesce(string_agg(t::text, '|' ORDER BY waste_collection_id), '')) h FROM waste_collections t WHERE notes IS DISTINCT FROM $1`, [MARK]))[0],
    schema: (await q(`SELECT md5(string_agg(x, '|' ORDER BY x)) h FROM (
        SELECT table_name||'.'||column_name||':'||data_type||':'||coalesce(numeric_precision::text,'')||','||coalesce(numeric_scale::text,'')||':'||is_nullable AS x FROM information_schema.columns WHERE table_name IN ('barcode_labels','waste_collections')
        UNION ALL SELECT indexdef FROM pg_indexes WHERE tablename IN ('barcode_labels','waste_collections')
        UNION ALL SELECT conrelid::regclass::text||':'||pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid IN ('barcode_labels'::regclass,'waste_collections'::regclass)) s`))[0].h,
  });
  const before = await fingerprint();
  console.log(`database ${cfg.database}: ${before.labelsCount} labels, ${before.collectionsCount} collections before the run (run id ${RUN})`);

  const base = (await q(`SELECT company_id, hcf_id, hcf_code FROM barcode_labels WHERE is_deleted = false AND barcode_value NOT LIKE 'P2L%' LIMIT 1`))[0];
  const OTHER_COMPANY = '11111111-1111-4111-8111-111111111111', OTHER_HCF = '22222222-2222-4222-8222-222222222222';
  let n = 0;
  const newLabel = async (over = {}) => {
    const v = `P2L${RUN}${String(++n).padStart(3, '0')}`;
    await q(`INSERT INTO barcode_labels (barcode_label_id, hcf_code, hcf_id, company_id, sequence_number, barcode_value, barcode_type, color_block, status, is_deleted, created_on, modified_on)
             VALUES (gen_random_uuid(), $1, $2, $3, 1, $4, 'Barcode', $5, $6, $7, now(), now())`,
      [base.hcf_code, over.hcf_id || base.hcf_id, over.company_id || base.company_id, v, over.color || 'Yellow', over.status || 'Active', !!over.is_deleted]);
    return v;
  };
  const statusOf = async (v) => (await q('SELECT status FROM barcode_labels WHERE barcode_value=$1 ORDER BY is_deleted', [v]))[0]?.status;
  const countOf = async (v) => (await q('SELECT count(*)::int n FROM waste_collections WHERE barcode=$1', [v]))[0].n;

  const ds = new DataSource({ type: 'postgres', host: cfg.host, port: cfg.port, username: cfg.user, password: cfg.password, database: cfg.database, entities: [WasteCollectionEntity, BarcodeLabelEntity], synchronize: false, migrationsRun: false, extra: { max: 15, application_name: 'phase2-integration-test' } });
  await ds.initialize();
  const repo = new WasteCollectionRepository(ds.getRepository(WasteCollectionEntity));
  const LEGACY_PREFIX = `P2G${RUN}`;
  const hcfRepo = { findAll: async () => [{ hcfId: base.hcf_id, hcfCode: LEGACY_PREFIX, companyId: base.company_id }] };
  const guard = new BarcodeReuseGuard();
  const useCase = new CreateWasteCollectionUseCase(repo, hcfRepo, guard, ds);
  const dto = (barcode, over = {}) => ({ barcode, collectionDate: '2026-12-09', companyId: base.company_id, hcfId: base.hcf_id, wasteColor: 'Yellow', status: 'Pending', notes: MARK, ...over });

  // ---- A. label-backed ----
  let b = await newLabel();
  let r = await fail(useCase.execute(dto(b), null));
  check('A1', 'valid Active barcode with no history is created; label becomes Collected', !!r.ok && (await countOf(b)) === 1 && (await statusOf(b)) === 'Collected', `status=${await statusOf(b)} rows=${await countOf(b)}`);

  for (const [id, name, over, expect] of [
    ['A2', 'Inactive label refused', { status: 'Inactive' }, 'NOT_ACTIVE'],
    ['A3', 'soft-deleted label refused (not treated as legacy)', { is_deleted: true }, 'NOT_FOUND'],
    ['A5', 'wrong company refused', { company_id: OTHER_COMPANY }, 'WRONG_COMPANY'],
    ['A6', 'wrong HCF refused', { hcf_id: OTHER_HCF }, 'WRONG_HCF'],
    ['A7', 'wrong colour refused', { color: 'Red' }, 'WRONG_COLOUR'],
  ]) {
    const v = await newLabel(over);
    const s0 = await statusOf(v);
    r = await fail(useCase.execute(dto(v), null));
    check(id, name, r.err && code(r.err).violations?.[0]?.code === expect && (await countOf(v)) === 0 && (await statusOf(v)) === s0, `got ${r.err ? code(r.err).violations?.[0]?.code : 'no error'}, rows=${await countOf(v)}, status=${await statusOf(v)}`);
  }
  r = await fail(useCase.execute(dto(`P2L${RUN}UNKNOWN`), null));
  check('A4', 'barcode unknown to labels and to the legacy prefix rule is refused (404)', r.err && r.err.getStatus() === 404 && (await countOf(`P2L${RUN}UNKNOWN`)) === 0, r.err ? `status ${r.err.getStatus()}` : 'no error');

  b = await newLabel();
  await useCase.execute(dto(b, { collectionDate: '2026-01-05' }), null);
  await q(`UPDATE barcode_labels SET status='Active' WHERE barcode_value=$1`, [b]); // test label I created: reset to prove history, not status, decides
  r = await fail(useCase.execute(dto(b, { collectionDate: '2026-12-09' }), null));
  check('A8', 'barcode collected on an earlier date is refused even with an Active label', r.err && code(r.err).violations?.[0]?.code === 'ALREADY_COLLECTED' && (await countOf(b)) === 1, r.err ? code(r.err).violations?.[0]?.code : 'no error');

  b = await newLabel();
  await useCase.execute(dto(b, { collectionDate: '2026-01-05' }), null);
  await q(`UPDATE waste_collections SET is_deleted=true WHERE barcode=$1 AND notes=$2`, [b, MARK]); // my own test row
  await q(`UPDATE barcode_labels SET status='Active' WHERE barcode_value=$1`, [b]);
  r = await fail(useCase.execute(dto(b), null));
  check('A9', 'barcode whose only collection was SOFT-DELETED is still refused', r.err && code(r.err).violations?.[0]?.code === 'ALREADY_COLLECTED' && (await countOf(b)) === 1, r.err ? code(r.err).violations?.[0]?.code : 'no error');

  b = await newLabel();
  await useCase.execute(dto(b), null);
  await q(`UPDATE barcode_labels SET status='Active' WHERE barcode_value=$1`, [b]);
  r = await fail(useCase.execute(dto(b), null));
  check('A10', 'same barcode, same date keeps the existing duplicate message', r.err && /already been collected on 2026-12-09/.test(r.err.message), r.err?.message);

  // ---- B. legacy ----
  const legacy = `${LEGACY_PREFIX}000001`;
  r = await fail(useCase.execute(dto(legacy), null));
  check('B1', 'legacy barcode matching the HCF prefix, no history: created (no label row involved)', !!r.ok && (await countOf(legacy)) === 1 && (await q('SELECT count(*)::int n FROM barcode_labels WHERE barcode_value=$1', [legacy]))[0].n === 0);
  r = await fail(useCase.execute(dto(legacy, { collectionDate: '2026-12-20' }), null));
  check('B2', 'legacy barcode already collected (other date) is refused', r.err && code(r.err).violations?.[0]?.code === 'ALREADY_COLLECTED' && (await countOf(legacy)) === 1, r.err ? code(r.err).violations?.[0]?.code : 'no error');
  await q(`UPDATE waste_collections SET is_deleted=true WHERE barcode=$1 AND notes=$2`, [legacy, MARK]);
  r = await fail(useCase.execute(dto(legacy, { collectionDate: '2026-12-21' }), null));
  check('B3', 'legacy barcode whose only collection was soft-deleted is still refused', r.err && code(r.err).violations?.[0]?.code === 'ALREADY_COLLECTED' && (await countOf(legacy)) === 1, r.err ? code(r.err).violations?.[0]?.code : 'no error');
  r = await fail(useCase.execute(dto(`P2NOMATCH${RUN}01`), null));
  check('B4', 'label-less barcode that matches no HCF code is refused (404)', r.err && r.err.getStatus() === 404, r.err ? `status ${r.err.getStatus()}` : 'no error');

  // ---- C. real concurrency ----
  b = await newLabel();
  let res = await Promise.all([useCase.execute(dto(b), null), useCase.execute(dto(b, { collectionDate: '2026-12-10' }), null)].map(fail));
  check('C1', 'two simultaneous creates of one label-backed barcode: exactly one succeeds', res.filter((x) => x.ok).length === 1 && res.filter((x) => x.err).length === 1 && (await countOf(b)) === 1, `ok=${res.filter((x) => x.ok).length} refused=${res.filter((x) => x.err).length} rows=${await countOf(b)} refusal=${res.find((x) => x.err) ? code(res.find((x) => x.err).err).code : '-'}`);
  b = await newLabel();
  res = await Promise.all(Array.from({ length: 10 }, (_, i) => fail(useCase.execute(dto(b, { collectionDate: `2026-11-${String(10 + i).padStart(2, '0')}` }), null))));
  check('C2', '10 simultaneous creates of one label-backed barcode (different dates): exactly one succeeds', res.filter((x) => x.ok).length === 1 && (await countOf(b)) === 1, `ok=${res.filter((x) => x.ok).length} rows=${await countOf(b)}`);
  const legacy2 = `${LEGACY_PREFIX}000002`;
  res = await Promise.all(Array.from({ length: 10 }, (_, i) => fail(useCase.execute(dto(legacy2, { collectionDate: `2026-10-${String(10 + i).padStart(2, '0')}` }), null))));
  check('C3', '10 simultaneous creates of one LEGACY barcode (different dates, so the date index cannot help): exactly one succeeds', res.filter((x) => x.ok).length === 1 && (await countOf(legacy2)) === 1, `ok=${res.filter((x) => x.ok).length} rows=${await countOf(legacy2)} refusals=${[...new Set(res.filter((x) => x.err).map((x) => code(x.err).code))].join(',')}`);

  // ---- D. lock timeout (a lock held by another session) ----
  b = await newLabel();
  const holder = new Client(cfg); await holder.connect();
  await holder.query('BEGIN'); await holder.query('SELECT 1 FROM barcode_labels WHERE barcode_value=$1 FOR UPDATE', [b]);
  let t0 = Date.now(); r = await fail(useCase.execute(dto(b), null)); let ms = Date.now() - t0;
  await holder.query('ROLLBACK');
  check('D1', 'label row locked by another session: refused with BARCODE_IN_USE after about 3 s, nothing saved', r.err && code(r.err).code === 'BARCODE_IN_USE' && ms >= 2500 && ms < 8000 && (await countOf(b)) === 0 && (await statusOf(b)) === 'Active', `${ms} ms, code=${r.err ? code(r.err).code : 'none'}`);
  r = await fail(useCase.execute(dto(b), null));
  check('D2', 'after the other session rolls back, the same barcode can be collected (lock released)', !!r.ok && (await countOf(b)) === 1);
  const legacy3 = `${LEGACY_PREFIX}000003`;
  await holder.query('BEGIN'); await holder.query('SELECT pg_advisory_xact_lock(7203002, hashtext($1))', [legacy3]);
  t0 = Date.now(); r = await fail(useCase.execute(dto(legacy3), null)); ms = Date.now() - t0;
  await holder.query('ROLLBACK');
  check('D3', 'legacy barcode advisory lock held by another session: refused with BARCODE_IN_USE after about 3 s', r.err && code(r.err).code === 'BARCODE_IN_USE' && ms >= 2500 && ms < 8000 && (await countOf(legacy3)) === 0, `${ms} ms, code=${r.err ? code(r.err).code : 'none'}`);
  r = await fail(useCase.execute(dto(legacy3), null));
  check('D4', 'after release the legacy barcode can be collected (advisory lock was transaction-scoped)', !!r.ok && (await countOf(legacy3)) === 1);
  const idle = (await q(`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND state LIKE 'idle in transaction%' AND application_name='phase2-integration-test'`))[0].n;
  const adv = (await q(`SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND granted`))[0].n;
  check('D5', 'nothing left locked or open (0 idle-in-transaction sessions of the test, 0 advisory locks)', idle === 0 && adv === 0, `idle=${idle} advisory=${adv}`);

  // ---- E. atomicity on the real database ----
  b = await newLabel();
  r = await fail(useCase.execute(dto(b, { weightKg: 1e12 }), null)); // numeric(10,2) overflow raised by the INSERT, after the label is locked
  check('E1', 'insert fails on the real database: no collection row and the label stays Active', !!r.err && (await countOf(b)) === 0 && (await statusOf(b)) === 'Active', `error=${r.err ? (r.err.code || r.err.message).toString().slice(0, 60) : 'none'}`);
  b = await newLabel();
  const patched = { createQueryRunner: () => { const qr = ds.createQueryRunner(); const orig = qr.manager.update.bind(qr.manager); qr.manager.update = async () => { throw new Error('forced label-update failure'); }; qr.manager.__orig = orig; return qr; } };
  const uc2 = new CreateWasteCollectionUseCase(repo, hcfRepo, guard, patched);
  r = await fail(uc2.execute(dto(b), null));
  check('E2', 'the label update fails AFTER the collection insert: the insert is rolled back (no collection without a Collected label)', r.err && /forced label-update failure/.test(r.err.message) && (await countOf(b)) === 0 && (await statusOf(b)) === 'Active', `rows=${await countOf(b)} status=${await statusOf(b)}`);
  r = await fail(useCase.execute(dto(b), null));
  check('E3', 'the same barcode is still collectable after the rolled-back attempts', !!r.ok && (await countOf(b)) === 1 && (await statusOf(b)) === 'Collected');

  // ---- F. Edit weight on the real column ----
  const id = (await q('SELECT waste_collection_id id FROM waste_collections WHERE barcode=$1', [b]))[0].id;
  const collect = new CollectWasteUseCase(repo);
  const weight = async () => (await q('SELECT weight_kg::text w FROM waste_collections WHERE waste_collection_id=$1', [id]))[0].w;
  await collect.execute(id, 1.25, null);
  check('F1', 'valid weight 1.25 is stored exactly', (await weight()) === '1.25', await weight());
  for (const bad of [1.005, 0, -1, '', null, 0.009, 'abc']) {
    const x = await fail(collect.execute(id, bad, null));
    check(`F2[${JSON.stringify(bad)}]`, `weight ${JSON.stringify(bad)} refused (400) and the stored weight is unchanged`, x.err && x.err.getStatus() === 400 && (await weight()) === '1.25', `${x.err ? x.err.message : 'no error'}`);
  }
  await collect.execute(id, 0.01, null); check('F3', 'minimum 0.01 accepted', (await weight()) === '0.01', await weight());
  await collect.execute(id, 99999999.99, null); check('F4', 'column maximum 99999999.99 accepted', (await weight()) === '99999999.99', await weight());

  // ---- G. integrity ----
  await ds.destroy(); await holder.end();
  const after = await fingerprint();
  const created = { labels: after.labelsCount - before.labelsCount, collections: after.collectionsCount - before.collectionsCount };
  check('G1', 'database schema fingerprint (columns, indexes, constraints of both tables) is identical before and after', before.schema === after.schema, `${before.schema} / ${after.schema}`);
  check('G2', 'every existing barcode_labels row is byte-identical (count and hash)', before.otherLabels.n === after.otherLabels.n && before.otherLabels.h === after.otherLabels.h, `${before.otherLabels.n} rows`);
  check('G3', 'every existing waste_collections row is byte-identical (count and hash)', before.otherCollections.n === after.otherCollections.n && before.otherCollections.h === after.otherCollections.h, `${before.otherCollections.n} rows`);
  const ident = (await q(`SELECT (SELECT count(*)::int FROM barcode_labels WHERE barcode_value LIKE 'P2L%') l, (SELECT count(*)::int FROM waste_collections WHERE notes=$1) c`, [MARK]))[0];
  console.log(`\ntest data in ${cfg.database} (all identifiable, none removed): labels LIKE 'P2L%' = ${ident.l}, collections with notes '${MARK}' = ${ident.c}; created this run: ${created.labels} labels, ${created.collections} collections`);
  await raw.end();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n==== Phase 2 real-PostgreSQL: ${results.length - failed.length} passed, ${failed.length} failed of ${results.length} ====`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e.message); process.exit(2); });
