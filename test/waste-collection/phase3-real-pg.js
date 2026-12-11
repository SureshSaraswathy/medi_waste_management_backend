// Phase 3 integration test on a REAL PostgreSQL server: the four Bulk Waste Collection use cases (validate, save, get, cancel)
// with real transactions, real row locks, real concurrency, lock timeouts and rollback. Plain Node (Jest cannot import TypeORM).
//
// Safety: refuses to run unless the database name ends with "_gbtest" and the host is local. It never deletes a row and never
// updates a row it did not create. It INSERTS only identifiable test rows: barcode_labels.barcode_value LIKE 'P3L%' and
// waste_collections whose notes start with 'PHASE3-INTEGRATION-TEST'. Before/after fingerprints prove the schema and every
// other row (including the Phase 2 test rows) are unchanged.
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
const { BarcodeReuseGuard } = load('modules/waste-collection/application/services/barcode-reuse.guard.js');
const { ValidateBulkCollectionUseCase } = load('modules/waste-collection/application/use-cases/validate-bulk-collection.use-case.js');
const { CreateBulkCollectionUseCase } = load('modules/waste-collection/application/use-cases/create-bulk-collection.use-case.js');
const { GetBulkCollectionUseCase } = load('modules/waste-collection/application/use-cases/get-bulk-collection.use-case.js');
const { CancelBulkCollectionUseCase } = load('modules/waste-collection/application/use-cases/cancel-bulk-collection.use-case.js');
const { CreateWasteCollectionUseCase } = load('modules/waste-collection/application/use-cases/create-waste-collection.use-case.js');
const { CollectWasteUseCase } = load('modules/waste-collection/application/use-cases/collect-waste.use-case.js');

const MARK = 'PHASE3-INTEGRATION-TEST';
const RUN = Date.now().toString(36).toUpperCase();
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '\n        ' + detail : ''}`); };
const body = (e) => (e && e.getResponse ? e.getResponse() : {});
const fail = (p) => p.then((v) => ({ ok: v }), (e) => ({ err: e }));
const codes = (e) => (body(e).violations || []).map((v) => v.code);

(async () => {
  const raw = new Client(cfg); await raw.connect();
  const q = async (sql, params) => (await raw.query(sql, params)).rows;
  if ((await q('select current_database() d'))[0].d !== cfg.database) throw new Error('wrong database');

  const fingerprint = async () => ({
    otherLabels: (await q(`SELECT count(*)::int n, md5(coalesce(string_agg(t::text, '|' ORDER BY barcode_label_id), '')) h FROM barcode_labels t WHERE barcode_value NOT LIKE 'P3L%'`))[0],
    otherCollections: (await q(`SELECT count(*)::int n, md5(coalesce(string_agg(t::text, '|' ORDER BY waste_collection_id), '')) h FROM waste_collections t WHERE notes IS NULL OR notes NOT LIKE $1`, [MARK + '%']))[0],
    schema: (await q(`SELECT md5(string_agg(x, '|' ORDER BY x)) h FROM (
        SELECT table_name||'.'||column_name||':'||data_type||':'||coalesce(numeric_precision::text,'')||','||coalesce(numeric_scale::text,'')||':'||is_nullable AS x FROM information_schema.columns WHERE table_name IN ('barcode_labels','waste_collections')
        UNION ALL SELECT indexdef FROM pg_indexes WHERE tablename IN ('barcode_labels','waste_collections')
        UNION ALL SELECT conrelid::regclass::text||':'||pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid IN ('barcode_labels'::regclass,'waste_collections'::regclass)) s`))[0].h,
  });
  const before = await fingerprint();
  console.log(`database ${cfg.database}: ${before.otherLabels.n} labels and ${before.otherCollections.n} collections outside this test (run id ${RUN})`);

  const base = (await q(`SELECT company_id, hcf_id, hcf_code FROM barcode_labels WHERE is_deleted = false AND barcode_value NOT LIKE 'P%L%' LIMIT 1`))[0];
  const OTHER_COMPANY = '11111111-1111-4111-8111-111111111111', OTHER_HCF = '22222222-2222-4222-8222-222222222222';
  let n = 0;
  const newLabel = async (over = {}) => {
    const v = `P3L${RUN}${String(++n).padStart(4, '0')}`;
    await q(`INSERT INTO barcode_labels (barcode_label_id, hcf_code, hcf_id, company_id, sequence_number, barcode_value, barcode_type, color_block, status, is_deleted, created_on, modified_on)
             VALUES (gen_random_uuid(), $1, $2, $3, 1, $4, 'Barcode', $5, $6, $7, now(), now())`,
      [base.hcf_code, over.hcf_id || base.hcf_id, over.company_id || base.company_id, v, over.color || 'Yellow', over.status || 'Active', !!over.is_deleted]);
    return v;
  };
  const labels = async (count, over) => { const out = []; for (let i = 0; i < count; i++) out.push(await newLabel(over)); return out; };
  const statusOf = async (v) => (await q('SELECT status FROM barcode_labels WHERE barcode_value=$1 ORDER BY is_deleted', [v]))[0]?.status;
  const rowsOf = async (list) => q('SELECT barcode, weight_kg::text w, status, is_deleted, notes, to_char(collection_date, \'YYYY-MM-DD\') d, waste_color FROM waste_collections WHERE barcode = ANY($1) ORDER BY barcode', [list]);
  const countRows = async (list) => (await q('SELECT count(*)::int n FROM waste_collections WHERE barcode = ANY($1)', [list]))[0].n;
  const allStatus = async (list, status) => { for (const b of list) if ((await statusOf(b)) !== status) return false; return true; };

  const ds = new DataSource({ type: 'postgres', host: cfg.host, port: cfg.port, username: cfg.user, password: cfg.password, database: cfg.database, entities: [WasteCollectionEntity, BarcodeLabelEntity], synchronize: false, migrationsRun: false, extra: { max: 25, application_name: 'phase3-integration-test' } });
  await ds.initialize();
  const repo = new WasteCollectionRepository(ds.getRepository(WasteCollectionEntity));
  const guard = new BarcodeReuseGuard();
  const validate = new ValidateBulkCollectionUseCase(guard, ds);
  const create = new CreateBulkCollectionUseCase(repo, guard, ds);
  const getBatch = new GetBulkCollectionUseCase(ds);
  const cancel = new CancelBulkCollectionUseCase(guard, ds);
  const single = new CreateWasteCollectionUseCase(repo, { findAll: async () => [] }, guard, ds);
  const collect = new CollectWasteUseCase(repo);
  const req = (barcodes, total, over = {}) => ({ companyId: base.company_id, hcfId: base.hcf_id, collectionDate: '2026-12-09', barcodes, totalWeightKg: total, notes: MARK, ...over });
  const save = (barcodes, total, over, scope) => create.execute(req(barcodes, total, over), scope, undefined);
  const sumOf = async (list) => (await q('SELECT coalesce(sum(weight_kg),0)::text s FROM waste_collections WHERE barcode = ANY($1)', [list]))[0].s;

  // ---- A. equal allocation, stored on the real numeric(10,2) column ----
  for (const [id, total, count, expected] of [
    ['A1', '1.00', 3, ['0.34', '0.33', '0.33']],
    ['A2', '1.20', 3, ['0.40', '0.40', '0.40']],
    ['A3', '5.00', 7, ['0.72', '0.72', '0.72', '0.71', '0.71', '0.71', '0.71']],
    ['A4', '0.40', 40, Array(40).fill('0.01')],
  ]) {
    const list = await labels(count);
    const r = await fail(save(list, total));
    const rows = r.ok ? await rowsOf(list) : [];
    const byBarcode = new Map(rows.map((x) => [x.barcode, x.w]));
    const stored = list.map((b) => byBarcode.get(b));
    check(id, `${total} KG over ${count} barcodes is stored in scan order as ${expected.slice(0, 3).join('/')}${count > 3 ? '...' : ''} and sums exactly to ${total}`,
      !!r.ok && JSON.stringify(stored) === JSON.stringify(expected) && Number(await sumOf(list)).toFixed(2) === Number(total).toFixed(2) && (await allStatus(list, 'Collected')),
      `stored=${stored.slice(0, 8).join(',')} sum=${await sumOf(list)}`);
  }
  let list = await labels(40);
  let r = await fail(save(list, '0.39'));
  check('A5', '0.39 KG over 40 barcodes is refused; nothing saved, labels untouched', r.err && body(r.err).code === 'WEIGHT_TOO_SMALL_FOR_BARCODES' && (await countRows(list)) === 0 && (await allStatus(list, 'Active')), r.err ? body(r.err).code : 'no error');

  list = await labels(3);
  r = await fail(save(list, '1.20', { collectionDate: '2026-12-07' }));
  const saved = r.ok;
  const rows = saved ? await rowsOf(list) : [];
  const parsedIds = new Set(rows.map((x) => (/\[\[BULK:([0-9a-f-]{36}) TOTAL=1\.20 COUNT=3\]\]$/.exec(x.notes) || [])[1]));
  check('A6', 'saved records are all Pending, on the operator date, same colour, one shared batch marker (TOTAL=1.20 COUNT=3), user notes kept',
    rows.length === 3 && rows.every((x) => x.status === 'Pending' && x.d === '2026-12-07' && x.waste_color === 'Yellow' && x.notes.startsWith(MARK + '\n[[BULK:')) && parsedIds.size === 1 && parsedIds.has(saved.batchId),
    `batch ${saved && saved.batchReference}`);

  // ---- B. barcode rules on the real database: refused as a whole, nothing saved ----
  const refuse = async (id, name, build, expectCode) => {
    const list = await build();
    const statusesBefore = await Promise.all(list.map(statusOf));
    const rowsBefore = await countRows(list); // 0, or 1 where the case itself staged an earlier collection
    const x = await fail(save(list, '3.00'));
    const after = await Promise.all(list.map(statusOf));
    const got = x.err ? (codes(x.err).length ? codes(x.err) : [body(x.err).code]) : [];
    check(id, name, x.err && got.includes(expectCode) && (await countRows(list)) === rowsBefore && JSON.stringify(after) === JSON.stringify(statusesBefore), `got ${got.join(',') || 'no error'}; rows ${rowsBefore} -> ${await countRows(list)} (no change)`);
  };
  await refuse('B1', 'mixed colours refused', async () => { const l = await labels(2); l.push(await newLabel({ color: 'Red' })); return l; }, 'WRONG_COLOUR');
  await refuse('B2', 'another HCF refused', async () => { const l = await labels(2); l.push(await newLabel({ hcf_id: OTHER_HCF })); return l; }, 'WRONG_HCF');
  await refuse('B3', 'another company refused', async () => { const l = await labels(2); l.push(await newLabel({ company_id: OTHER_COMPANY })); return l; }, 'WRONG_COMPANY');
  await refuse('B4', 'Inactive label refused', async () => { const l = await labels(2); l.push(await newLabel({ status: 'Inactive' })); return l; }, 'NOT_ACTIVE');
  await refuse('B5', 'soft-deleted label refused', async () => { const l = await labels(2); l.push(await newLabel({ is_deleted: true })); return l; }, 'NOT_FOUND');
  await refuse('B6', 'unknown barcode refused', async () => { const l = await labels(2); l.push(`P3L${RUN}NOSUCH`); return l; }, 'NOT_FOUND');
  await refuse('B7', 'LEGACY barcode without a label row refused (no advisory lock path in bulk)', async () => { const l = await labels(2); l.push(`LEGACY${RUN}0001`); return l; }, 'NOT_FOUND');
  await refuse('B8', 'barcode collected earlier by the single-scan flow refused', async () => {
    const l = await labels(3); await single.execute({ barcode: l[1], collectionDate: '2026-01-05', companyId: base.company_id, hcfId: base.hcf_id, wasteColor: 'Yellow', status: 'Pending', notes: MARK }, null);
    await q(`UPDATE barcode_labels SET status='Active' WHERE barcode_value=$1`, [l[1]]); // my own test label: reset so history, not status, decides
    return l;
  }, 'ALREADY_COLLECTED');
  await refuse('B9', 'barcode whose only collection was soft-deleted refused', async () => {
    const l = await labels(3); await single.execute({ barcode: l[2], collectionDate: '2026-01-06', companyId: base.company_id, hcfId: base.hcf_id, wasteColor: 'Yellow', status: 'Pending', notes: MARK }, null);
    await q(`UPDATE waste_collections SET is_deleted=true WHERE barcode=$1 AND notes=$2`, [l[2], MARK]); // my own test row
    await q(`UPDATE barcode_labels SET status='Active' WHERE barcode_value=$1`, [l[2]]);
    return l;
  }, 'ALREADY_COLLECTED');
  list = await labels(2);
  r = await fail(save([list[0], list[1], list[0]], '3.00'));
  check('B10', 'barcode repeated in the batch refused before any transaction', r.err && body(r.err).code === 'DUPLICATE_BARCODE_IN_BATCH' && (await countRows(list)) === 0);
  r = await fail(save(Array.from({ length: 41 }, (_, i) => `P3L${RUN}X${i}`), '50.00'));
  check('B11', '41 barcodes refused', r.err && /at most 40/.test(r.err.message || JSON.stringify(body(r.err))));
  const lb = await labels(2);
  const badWeights = [];
  for (const w of ['', '0', '-1', '1.005', 'abc', '0.001']) { const x = await fail(save(lb, w)); badWeights.push(!!x.err && body(x.err).code === 'INVALID_WEIGHT'); }
  check('B12', 'empty, zero, negative, 3-decimal, text and 0.001 weights all refused; nothing saved', badWeights.every(Boolean) && (await countRows(lb)) === 0 && (await allStatus(lb, 'Active')), JSON.stringify(badWeights));
  r = await fail(save(lb, '1.00', {}, OTHER_COMPANY));
  check('B13', 'a customer acting for another company is refused (403) and nothing is saved', r.err && body(r.err).code === 'TENANT_MISMATCH' && (await countRows(lb)) === 0);

  // ---- C. validate: read only, never blocks ----
  list = await labels(3);
  let v = await validate.execute({ companyId: base.company_id, hcfId: base.hcf_id, barcodes: list, totalWeightKg: '1.00' }, undefined);
  check('C1', 'validate previews 0.34 / 0.33 / 0.33 and writes nothing', v.canSave && JSON.stringify(v.allocations.map((a) => a.weightKg)) === JSON.stringify(['0.34', '0.33', '0.33']) && (await countRows(list)) === 0 && (await allStatus(list, 'Active')));
  const holder = new Client(cfg); await holder.connect();
  await holder.query('BEGIN'); await holder.query('SELECT 1 FROM barcode_labels WHERE barcode_value=$1 FOR UPDATE', [list[0]]);
  let t0 = Date.now(); v = await validate.execute({ companyId: base.company_id, hcfId: base.hcf_id, barcodes: list, totalWeightKg: '1.00' }, undefined); let ms = Date.now() - t0;
  await holder.query('ROLLBACK');
  check('C2', 'validate does NOT wait for a row lock held by another session (no FOR UPDATE)', v.canSave && ms < 1500, `${ms} ms`);
  list = [...(await labels(2)), `P3L${RUN}NOPE`];
  v = await validate.execute({ companyId: base.company_id, hcfId: base.hcf_id, barcodes: [list[0], list[2], list[1], list[0]], totalWeightKg: '1.00' }, undefined);
  check('C3', 'validate flags the unknown barcode and the repeat, in scan order', !v.canSave && v.barcodes.map((b) => b.code || 'ok').join(',') === 'ok,NOT_FOUND,ok,DUPLICATE_IN_REQUEST', v.barcodes.map((b) => b.code || 'ok').join(','));

  // ---- D. real concurrency ----
  let [b0, b1, b2, b3, b4] = await labels(5);
  let res = await Promise.all([save([b0, b1, b2], '3.00'), save([b2, b3, b4], '3.00')].map(fail));
  const winners = res.filter((x) => x.ok).length;
  const aWon = (await allStatus([b0, b1, b2], 'Collected')) && (await allStatus([b3, b4], 'Active')) && (await countRows([b0, b1, b2])) === 3 && (await countRows([b3, b4])) === 0;
  const bWon = (await allStatus([b2, b3, b4], 'Collected')) && (await allStatus([b0, b1], 'Active')) && (await countRows([b2, b3, b4])) === 3 && (await countRows([b0, b1])) === 0;
  check('D1', 'two simultaneous batches sharing one barcode: exactly one batch is saved in full, the other leaves NOTHING behind',
    winners === 1 && (aWon || bWon) && (await countRows([b0, b1, b2, b3, b4])) === 3,
    `winners=${winners} aWon=${aWon} bWon=${bWon} loser=${res.find((x) => x.err) ? body(res.find((x) => x.err).err).code : '-'}`);
  [b0, b1] = await labels(2);
  res = await Promise.all([save([b0, b1], '2.00'), save([b1, b0], '2.00')].map(fail));
  check('D2', 'opposite scan order over the same two barcodes: one wins, no deadlock error (labels are locked in one fixed order)', res.filter((x) => x.ok).length === 1 && !res.some((x) => x.err && /deadlock|40P01/.test(String(x.err.code || x.err.message))) && (await countRows([b0, b1])) === 2, res.map((x) => (x.ok ? 'ok' : body(x.err).code || x.err.message)).join(','));
  const shared = await newLabel(); const uniq = await labels(10);
  res = await Promise.all(uniq.map((u) => fail(save([shared, u], '2.00'))));
  check('D3', '10 simultaneous batches sharing one barcode: exactly one succeeds; the other nine leave their own barcodes Active', res.filter((x) => x.ok).length === 1 && (await countRows([shared])) === 1 && (await countRows(uniq)) === 1, `ok=${res.filter((x) => x.ok).length}`);
  const sets = []; for (let i = 0; i < 6; i++) sets.push(await labels(4));
  res = await Promise.all(sets.map((s) => fail(save(s, '2.00'))));
  check('D4', '6 simultaneous batches on different barcodes all succeed', res.every((x) => x.ok) && (await Promise.all(sets.map((s) => countRows(s)))).every((c) => c === 4), `ok=${res.filter((x) => x.ok).length}/6`);
  const mix = await labels(2);
  res = await Promise.all([fail(save(mix, '2.00')), fail(single.execute({ barcode: mix[1], collectionDate: '2026-12-09', companyId: base.company_id, hcfId: base.hcf_id, wasteColor: 'Yellow', status: 'Pending', notes: MARK }, null))]);
  check('D5', 'a bulk batch and a single scan racing for one barcode: exactly one collection exists for it', res.filter((x) => x.ok).length === 1 && (await countRows([mix[1]])) === 1, `ok=${res.filter((x) => x.ok).length}`);

  // ---- E. lock timeout ----
  list = await labels(3);
  await holder.query('BEGIN'); await holder.query('SELECT 1 FROM barcode_labels WHERE barcode_value=$1 FOR UPDATE', [list[1]]);
  t0 = Date.now(); r = await fail(save(list, '1.50')); ms = Date.now() - t0;
  await holder.query('ROLLBACK');
  check('E1', 'a label locked by another session: the batch is refused with BARCODE_IN_USE after about 3 s and nothing is saved', r.err && body(r.err).code === 'BARCODE_IN_USE' && ms >= 2500 && ms < 8000 && (await countRows(list)) === 0 && (await allStatus(list, 'Active')), `${ms} ms ${r.err ? body(r.err).code : ''}`);
  r = await fail(save(list, '1.50'));
  check('E2', 'after the lock is released the same batch saves', !!r.ok && (await countRows(list)) === 3);

  // ---- F. atomicity on the real database ----
  list = await labels(5);
  const failingUpdate = { createQueryRunner: () => { const qr = ds.createQueryRunner(); qr.manager.update = async () => { throw new Error('forced label-update failure'); }; return qr; } };
  const createFailing = new CreateBulkCollectionUseCase(repo, guard, failingUpdate);
  r = await fail(createFailing.execute(req(list, '3.00'), undefined, undefined));
  check('F1', 'label update fails AFTER the 5 records were inserted: all 5 inserts roll back, labels stay Active', r.err && /forced/.test(r.err.message) && (await countRows(list)) === 0 && (await allStatus(list, 'Active')), `rows=${await countRows(list)}`);
  list = await labels(5);
  const shortUpdate = { createQueryRunner: () => { const qr = ds.createQueryRunner(); const orig = qr.manager.update.bind(qr.manager); qr.manager.update = async (...a) => { const x = await orig(...a); return { ...x, affected: x.affected - 1 }; }; return qr; } };
  r = await fail(new CreateBulkCollectionUseCase(repo, guard, shortUpdate).execute(req(list, '3.00'), undefined, undefined));
  check('F2', 'only 4 of 5 labels reported updated: the batch is NOT committed (BATCH_SAVE_INCOMPLETE), inserts and updates all rolled back', r.err && body(r.err).code === 'BATCH_SAVE_INCOMPLETE' && (await countRows(list)) === 0 && (await allStatus(list, 'Active')), r.err ? body(r.err).code : 'no error');
  r = await fail(save(list, '3.00'));
  check('F3', 'the same barcodes can still be saved after the rolled-back attempts', !!r.ok && (await countRows(list)) === 5);

  // ---- G. retrieval ----
  list = await labels(3);
  const batch = await save(list, '1.20');
  let g = await getBatch.execute(batch.batchId, undefined);
  check('G1', 'GET returns original and current totals, 3 active Pending records, cancellable', g.originalTotalKg === '1.20' && g.currentTotalKg === '1.20' && g.originalBarcodeCount === 3 && g.activeCount === 3 && g.canCancel && g.collectionDate === '2026-12-09' && g.batchReference === batch.batchReference && g.records.every((x) => x.status === 'Pending' && x.notes === MARK));
  const rec1 = (await q('SELECT waste_collection_id id FROM waste_collections WHERE barcode=$1', [list[0]]))[0].id;
  await collect.execute(rec1, 0.5, null); // the existing Edit workflow
  g = await getBatch.execute(batch.batchId, undefined);
  check('G2', 'after an Edit the ORIGINAL total stays 1.20, the current total is recalculated (0.50 + 0.40 + 0.40 = 1.30), and the batch is no longer cancellable', g.originalTotalKg === '1.20' && g.currentTotalKg === '1.30' && !g.canCancel, `current=${g.currentTotalKg}`);
  const gAfterEdit = await rowsOf([list[0]]);
  check('G3', 'Edit kept the batch marker in the notes (the existing collect endpoint does not touch notes)', /\[\[BULK:/.test(gAfterEdit[0].notes));
  const foreign = await fail(getBatch.execute(batch.batchId, OTHER_COMPANY));
  const unknown = await fail(getBatch.execute('3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c11', undefined));
  const malformed = await fail(getBatch.execute("x'; DROP TABLE waste_collections;--", undefined));
  check('G4', 'another customer, an unknown id and a malformed id: 404 / 404 / 400 (no data revealed, no injection)', foreign.err && foreign.err.getStatus() === 404 && unknown.err && unknown.err.getStatus() === 404 && malformed.err && malformed.err.getStatus() === 400);

  // ---- H. cancellation ----
  r = await fail(cancel.execute(batch.batchId, undefined, undefined));
  check('H1', 'a batch with an Edited (Collected) record cannot be cancelled: 409 and nothing changes', r.err && body(r.err).code === 'BATCH_NOT_CANCELLABLE' && (await rowsOf(list)).every((x) => !x.is_deleted));
  list = await labels(4);
  const b2nd = await save(list, '2.00');
  const foreignCancel = await fail(cancel.execute(b2nd.batchId, OTHER_COMPANY, undefined));
  check('H2', "another customer's cancel is a 404 and changes nothing", foreignCancel.err && foreignCancel.err.getStatus() === 404 && (await rowsOf(list)).every((x) => !x.is_deleted));
  const lockRow = new Client(cfg); await lockRow.connect();
  await lockRow.query('BEGIN'); await lockRow.query('SELECT 1 FROM waste_collections WHERE barcode=$1 AND notes LIKE $2 FOR UPDATE', [list[2], MARK + '%']);
  t0 = Date.now(); r = await fail(cancel.execute(b2nd.batchId, undefined, undefined)); ms = Date.now() - t0;
  await lockRow.query('ROLLBACK'); await lockRow.end();
  check('H3', 'a record of the batch locked by another session: cancel gives up after about 3 s with a clean 409 and changes nothing', r.err && r.err.getStatus() === 409 && ms >= 2500 && ms < 8000 && (await rowsOf(list)).every((x) => !x.is_deleted), `${ms} ms ${r.err ? body(r.err).code : ''}`);
  const cancelled = await fail(cancel.execute(b2nd.batchId, undefined, undefined));
  const afterRows = await rowsOf(list);
  check('H4', 'cancel soft-deletes all 4 records in one transaction; labels stay Collected', cancelled.ok && cancelled.ok.cancelledCount === 4 && afterRows.every((x) => x.is_deleted) && (await allStatus(list, 'Collected')));
  const again = await fail(cancel.execute(b2nd.batchId, undefined, undefined));
  check('H5', 'a second cancel is 409 BATCH_ALREADY_CANCELLED', again.err && body(again.err).code === 'BATCH_ALREADY_CANCELLED');
  g = await getBatch.execute(b2nd.batchId, undefined);
  check('H6', 'a cancelled batch is still retrievable: cancelled=true, original total kept, 0 active, 4 deleted', g.cancelled && g.originalTotalKg === '2.00' && g.activeCount === 0 && g.deletedCount === 4 && g.currentTotalKg === '0.00');
  r = await fail(save(list, '2.00', { collectionDate: '2027-03-01' }));
  const viaSingle = await fail(single.execute({ barcode: list[0], collectionDate: '2027-03-02', companyId: base.company_id, hcfId: base.hcf_id, wasteColor: 'Yellow', status: 'Pending', notes: MARK }, null));
  check('H7', 'cancelled barcodes stay permanently unavailable, in bulk AND in single scan', r.err && codes(r.err).every((c) => c === 'ALREADY_COLLECTED' || c === 'NOT_ACTIVE') && viaSingle.err && (await countRows(list)) === 4);

  // ---- I. integrity ----
  await ds.destroy(); await holder.end();
  const idle = (await q(`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND state LIKE 'idle in transaction%' AND application_name='phase3-integration-test'`))[0].n;
  const adv = (await q(`SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND granted`))[0].n;
  check('I1', 'nothing left locked or open (0 idle-in-transaction sessions of the test, 0 advisory locks)', idle === 0 && adv === 0, `idle=${idle} advisory=${adv}`);
  const after = await fingerprint();
  check('I2', 'database schema fingerprint (columns, indexes, constraints of both tables) identical before and after', before.schema === after.schema, `${before.schema} / ${after.schema}`);
  check('I3', 'every barcode_labels row outside this test (incl. Phase 2 test rows) is byte-identical', before.otherLabels.n === after.otherLabels.n && before.otherLabels.h === after.otherLabels.h, `${before.otherLabels.n} rows`);
  check('I4', 'every waste_collections row outside this test (incl. Phase 2 test rows) is byte-identical', before.otherCollections.n === after.otherCollections.n && before.otherCollections.h === after.otherCollections.h, `${before.otherCollections.n} rows`);
  const ident = (await q(`SELECT (SELECT count(*)::int FROM barcode_labels WHERE barcode_value LIKE 'P3L%') l, (SELECT count(*)::int FROM waste_collections WHERE notes LIKE $1) c, (SELECT count(*)::int FROM waste_collections WHERE notes LIKE $1 AND is_deleted) d`, [MARK + '%']))[0];
  console.log(`\ntest data in ${cfg.database} (identifiable, none removed): labels LIKE 'P3L%' = ${ident.l}; collections with notes starting '${MARK}' = ${ident.c} (${ident.d} soft-deleted by the cancel / history tests)`);
  await raw.end();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n==== Phase 3 real-PostgreSQL: ${results.length - failed.length} passed, ${failed.length} failed of ${results.length} ====`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e.message, e.stack && e.stack.split('\n')[1]); process.exit(2); });
