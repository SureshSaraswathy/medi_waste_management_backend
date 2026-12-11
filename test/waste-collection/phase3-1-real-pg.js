// Phase 3.1 integration test on a REAL PostgreSQL server: the batch marker survives every supported update path and never
// appears in any API response. It drives the REAL WasteCollectionController (the exact objects that become the HTTP responses)
// over the real use cases, repository and database. Plain Node (Jest cannot import TypeORM here).
//
// Safety: refuses to run unless the database name ends with "_gbtest" and the host is local. It never deletes a row and never
// updates a row it did not create. It INSERTS only identifiable test rows: barcode_labels.barcode_value LIKE 'P31L%' and
// waste_collections whose barcode starts with 'P31L'. Before/after fingerprints prove the schema and every
// other row (including all Phase 2 and Phase 3 test rows) are unchanged.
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
const uc = (n) => load(`modules/waste-collection/application/use-cases/${n}.use-case.js`);
const { WasteCollectionController } = load('modules/waste-collection/presentation/waste-collection.controller.js');

const MARK = 'PHASE3-1-INTEGRATION-TEST';
const RUN = Date.now().toString(36).toUpperCase();
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '\n        ' + detail : ''}`); };
const body = (e) => (e && e.getResponse ? e.getResponse() : {});
const fail = (p) => p.then((v) => ({ ok: v }), (e) => ({ err: e }));
/** every JSON string that would be sent to a client must be free of the raw marker */
const leaks = (value) => /BULK:|\[\[/.test(JSON.stringify(value));

(async () => {
  const raw = new Client(cfg); await raw.connect();
  const q = async (sql, params) => (await raw.query(sql, params)).rows;
  if ((await q('select current_database() d'))[0].d !== cfg.database) throw new Error('wrong database');

  const fingerprint = async () => ({
    otherLabels: (await q(`SELECT count(*)::int n, md5(coalesce(string_agg(t::text, '|' ORDER BY barcode_label_id), '')) h FROM barcode_labels t WHERE barcode_value NOT LIKE 'P31L%'`))[0],
    otherCollections: (await q(`SELECT count(*)::int n, md5(coalesce(string_agg(t::text, '|' ORDER BY waste_collection_id), '')) h FROM waste_collections t WHERE barcode NOT LIKE 'P31L%'`))[0], // this test edits the notes of its OWN rows, so its rows are identified by barcode
    schema: (await q(`SELECT md5(string_agg(x, '|' ORDER BY x)) h FROM (
        SELECT table_name||'.'||column_name||':'||data_type||':'||coalesce(numeric_precision::text,'')||','||coalesce(numeric_scale::text,'')||':'||is_nullable AS x FROM information_schema.columns WHERE table_name IN ('barcode_labels','waste_collections')
        UNION ALL SELECT indexdef FROM pg_indexes WHERE tablename IN ('barcode_labels','waste_collections')
        UNION ALL SELECT conrelid::regclass::text||':'||pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid IN ('barcode_labels'::regclass,'waste_collections'::regclass)) s`))[0].h,
  });
  const before = await fingerprint();
  console.log(`database ${cfg.database}: ${before.otherLabels.n} labels and ${before.otherCollections.n} collections outside this test (run id ${RUN})`);

  const base = (await q(`SELECT company_id, hcf_id, hcf_code FROM barcode_labels WHERE is_deleted = false AND barcode_value NOT LIKE 'P%L%' LIMIT 1`))[0];
  let n = 0;
  const newLabel = async () => {
    const v = `P31L${RUN}${String(++n).padStart(4, '0')}`;
    await q(`INSERT INTO barcode_labels (barcode_label_id, hcf_code, hcf_id, company_id, sequence_number, barcode_value, barcode_type, color_block, status, is_deleted, created_on, modified_on)
             VALUES (gen_random_uuid(), $1, $2, $3, 1, $4, 'Barcode', 'Yellow', 'Active', false, now(), now())`, [base.hcf_code, base.hcf_id, base.company_id, v]);
    return v;
  };
  const labels = async (count) => { const out = []; for (let i = 0; i < count; i++) out.push(await newLabel()); return out; };
  const dbRow = async (barcode) => (await q(`SELECT waste_collection_id id, notes, weight_kg::text w, status, is_deleted FROM waste_collections WHERE barcode=$1`, [barcode]))[0];

  const ds = new DataSource({ type: 'postgres', host: cfg.host, port: cfg.port, username: cfg.user, password: cfg.password, database: cfg.database, entities: [WasteCollectionEntity, BarcodeLabelEntity], synchronize: false, migrationsRun: false, extra: { max: 15, application_name: 'phase3-1-integration-test' } });
  await ds.initialize();
  const repo = new WasteCollectionRepository(ds.getRepository(WasteCollectionEntity));
  const guard = new BarcodeReuseGuard();
  let scope; // what customerScope() returns for the caller
  const controller = new WasteCollectionController(
    new (uc('create-waste-collection').CreateWasteCollectionUseCase)(repo, { findAll: async () => [] }, guard, ds),
    new (uc('get-waste-collection').GetWasteCollectionUseCase)(repo),
    new (uc('get-all-waste-collections').GetAllWasteCollectionsUseCase)(repo),
    new (uc('update-waste-collection').UpdateWasteCollectionUseCase)(repo),
    new (uc('delete-waste-collection').DeleteWasteCollectionUseCase)(repo),
    null,
    new (uc('collect-waste').CollectWasteUseCase)(repo),
    new (uc('validate-bulk-collection').ValidateBulkCollectionUseCase)(guard, ds),
    new (uc('create-bulk-collection').CreateBulkCollectionUseCase)(repo, guard, ds),
    new (uc('get-bulk-collection').GetBulkCollectionUseCase)(ds),
    new (uc('cancel-bulk-collection').CancelBulkCollectionUseCase)(guard, ds),
    new (uc('list-bulk-batches').ListBulkBatchesUseCase)(ds, { query: async () => [] }), // the history is covered by phase5-1-real-pg.js
    { customerScope: () => scope },
  );
  const req = { user: { userId: '00000000-0000-4000-8000-0000000000cc' } }; // a real-looking user id, as in production (uuid columns)
  const bulk = (barcodes, total, notes = MARK) => controller.bulkCreate({ companyId: base.company_id, hcfId: base.hcf_id, collectionDate: '2026-12-09', barcodes, totalWeightKg: total, notes }, req);
  const MARKER_RE = (id) => new RegExp(`\\n\\[\\[BULK:${id} TOTAL=1\\.20 COUNT=3\\]\\]$`);

  // ---- 1. creation stores the marker; responses hide it ----
  const list = await labels(3);
  const created = await bulk(list, '1.20');
  const batchId = created.data.batchId;
  const rows = [];
  for (const b of list) rows.push(await dbRow(b));
  check('M1', 'bulk create stores ONE marker with the original total and count in every record, after the user notes', rows.every((r) => r.notes.startsWith(MARK + '\n') && MARKER_RE(batchId).test(r.notes) && (r.notes.match(/BULK:/g) || []).length === 1));
  check('M2', 'the bulk create response contains no raw marker', !leaks(created));
  const one = await controller.findOne(rows[0].id);
  check('M3', 'GET by id: notes are the user text only, derived fields batchId / batchTotal / batchCount are correct, no raw marker',
    one.data.notes === MARK && one.data.batchId === batchId && one.data.batchTotal === 1.2 && one.data.batchCount === 3 && !leaks(one), JSON.stringify({ n: one.data.notes, b: one.data.batchTotal, c: one.data.batchCount }));
  const all = await controller.findAll(base.company_id, base.hcf_id);
  const batchInList = all.data.filter((x) => x.batchId === batchId);
  check('M4', `LIST: no raw marker anywhere in ${all.data.length} records (all earlier test batches included); this batch shows its derived fields`, !leaks(all) && batchInList.length === 3 && batchInList.every((x) => x.batchTotal === 1.2 && x.batchCount === 3 && x.notes === MARK), `${all.data.filter((x) => x.batchId).length} batch records in the list`);

  // ---- 2. Edit (PUT) ----
  const edited = await controller.update(rows[0].id, { notes: 'edited text' }, req);
  const afterEdit = await dbRow(list[0]);
  check('M5', 'PUT with new notes: the user text changes, the ORIGINAL marker is re-appended unchanged (same id, TOTAL=1.20, COUNT=3); response hides it',
    afterEdit.notes === `edited text\n[[BULK:${batchId} TOTAL=1.20 COUNT=3]]` && edited.data.notes === 'edited text' && edited.data.batchId === batchId && !leaks(edited));
  await controller.update(rows[0].id, { notes: null }, req);
  check('M6', 'PUT clearing the notes keeps the marker', (await dbRow(list[0])).notes === `[[BULK:${batchId} TOTAL=1.20 COUNT=3]]`);
  for (const forged of [`[[BULK:${batchId} TOTAL=999.00 COUNT=1]]`, 'BULK:', `x BULK:${batchId}`]) {
    const x = await fail(controller.update(rows[1].id, { notes: forged }, req));
    check(`M7[${forged.slice(0, 18)}]`, 'PUT with forged marker text -> 400 RESERVED_NOTES_TEXT; the stored record is unchanged', x.err && x.err.getStatus() === 400 && body(x.err).code === 'RESERVED_NOTES_TEXT' && (await dbRow(list[1])).notes === rows[1].notes);
  }
  const wUp = await controller.update(rows[1].id, { weightKg: 0.5 }, req);
  check('M8', 'PUT weight only: notes (and marker) untouched, weight changed', (await dbRow(list[1])).notes === rows[1].notes && Number(wUp.data.weightKg) === 0.5 && !leaks(wUp));

  // ---- 3. Collect (what the Edit screen calls) ----
  const collected = await controller.collect(rows[2].id, { weightKg: 0.01 }, req);
  const afterCollect = await dbRow(list[2]);
  check('M9', 'POST collect: status Collected, weight 0.01, marker byte-identical, response hides it with batchTotal still the ORIGINAL 1.2',
    afterCollect.status === 'Collected' && afterCollect.w === '0.01' && afterCollect.notes === rows[2].notes && collected.data.batchTotal === 1.2 && collected.data.batchCount === 3 && !leaks(collected));

  // ---- 4. batch retrieval keeps the original total after the edits ----
  const got = await controller.bulkFind(batchId, req);
  check('M10', 'GET /bulk/:batchId after the edits: original total 1.20 / 3 barcodes unchanged; current total recalculated (0.40 + 0.50 + 0.01 = 0.91); no marker leak',
    got.data.originalTotalKg === '1.20' && got.data.originalBarcodeCount === 3 && got.data.currentTotalKg === '0.91' && !got.data.canCancel && !leaks(got), `current=${got.data.currentTotalKg}`);
  const refuse = await fail(controller.bulkCancel(batchId, req));
  check('M11', 'cancel is refused (409) because one record is no longer Pending, and changes nothing', refuse.err && refuse.err.getStatus() === 409 && (await dbRow(list[0])).is_deleted === false);

  // ---- 5. single-scan create ----
  const [s1, s2] = await labels(2);
  const forgedSingle = await fail(controller.create({ barcode: s1, collectionDate: '2026-12-09', companyId: base.company_id, hcfId: base.hcf_id, wasteColor: 'Yellow', status: 'Pending', notes: `[[BULK:${batchId} TOTAL=1.20 COUNT=3]]` }, req));
  check('M12', 'single-scan create with forged marker text -> 400; nothing created, the label stays Active', forgedSingle.err && forgedSingle.err.getStatus() === 400 && !(await dbRow(s1)) && (await q('SELECT status FROM barcode_labels WHERE barcode_value=$1', [s1]))[0].status === 'Active');
  const normal = await controller.create({ barcode: s2, collectionDate: '2026-12-09', companyId: base.company_id, hcfId: base.hcf_id, wasteColor: 'Yellow', status: 'Pending', notes: MARK + ' single' }, req);
  check('M13', 'a normal single-scan record: response unchanged in shape (no batch fields), notes as typed', normal.data.notes === MARK + ' single' && !('batchId' in normal.data) && !('batchTotal' in normal.data) && !('batchCount' in normal.data) && !leaks(normal));
  const editedNormal = await controller.update(normal.data.id, { notes: MARK + ' single edited' }, req);
  check('M14', 'editing a non-batch record behaves exactly as before (notes stored as typed)', (await dbRow(s2)).notes === MARK + ' single edited' && editedNormal.data.notes === MARK + ' single edited' && !('batchId' in editedNormal.data));
  const collectNormal = await controller.collect(normal.data.id, { weightKg: 1.25 }, req);
  check('M15', 'Collect on a non-batch record: weight 1.25 stored, no batch fields', (await dbRow(s2)).w === '1.25' && Number(collectNormal.data.weightKg) === 1.25 && !('batchId' in collectNormal.data));

  // ---- 6. delete ----
  const delList = await labels(2);
  const delBatch = await bulk(delList, '1.00');
  const delRow = await dbRow(delList[0]);
  await controller.remove(delRow.id, req);
  const afterDelete = await dbRow(delList[0]);
  check('M16', 'Delete of one batch record: soft-deleted, marker still intact in the database; the other record untouched', afterDelete.is_deleted === true && /\[\[BULK:[0-9a-f-]{36} TOTAL=1\.00 COUNT=2\]\]$/.test(afterDelete.notes) && (await dbRow(delList[1])).is_deleted === false);
  const gotDeleted = await controller.bulkFind(delBatch.data.batchId, req);
  check('M17', 'the batch view shows the deleted record flagged and keeps the original total 1.00 / 2 barcodes; current total 0.50', gotDeleted.data.originalTotalKg === '1.00' && gotDeleted.data.deletedCount === 1 && gotDeleted.data.currentTotalKg === '0.50' && !leaks(gotDeleted));

  // ---- 7. cancellation still works ----
  const cList = await labels(3);
  const cBatch = await bulk(cList, '1.20');
  const cancelled = await controller.bulkCancel(cBatch.data.batchId, req);
  check('M18', 'bulk cancel of an all-Pending batch still works; response has no marker; records soft-deleted, marker kept for audit', cancelled.data.cancelledCount === 3 && !leaks(cancelled) && (await dbRow(cList[0])).is_deleted === true && /\[\[BULK:/.test((await dbRow(cList[0])).notes));
  const bulkAgain = await fail(bulk(cList, '1.20'));
  check('M19', 'cancelled barcodes remain permanently unavailable', bulkAgain.err && bulkAgain.err.getStatus() === 409);

  // ---- 8. tenant scope still enforced through the controller ----
  scope = '11111111-1111-4111-8111-111111111111'; // a different customer
  const foreignGet = await fail(controller.bulkFind(batchId, req));
  const foreignCancel = await fail(controller.bulkCancel(batchId, req));
  const foreignSave = await fail(bulk(await labels(1), '1.00'));
  check('M20', "another customer: its view and cancel of this batch are 404 and its save is 403; nothing changes", foreignGet.err && foreignGet.err.getStatus() === 404 && foreignCancel.err && foreignCancel.err.getStatus() === 404 && foreignSave.err && foreignSave.err.getStatus() === 403 && (await dbRow(list[0])).is_deleted === false);
  scope = base.company_id; // the owning customer
  const own = await controller.bulkFind(batchId, req);
  check('M21', 'the owning customer sees its batch', own.data.batchId === batchId);
  scope = undefined;

  // ---- 9. the whole test dataset: no raw marker in ANY list response ----
  const everything = await controller.findAll(base.company_id, base.hcf_id);
  const withBatch = everything.data.filter((x) => x.batchId).length;
  check('M22', `no raw marker in any of the ${everything.data.length} records the list API returns now (${withBatch} of them are batch records with derived fields)`, !leaks(everything) && withBatch > 0);

  // ---- 10. integrity ----
  await ds.destroy();
  const idle = (await q(`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND state LIKE 'idle in transaction%' AND application_name='phase3-1-integration-test'`))[0].n;
  check('I1', 'nothing left open (0 idle-in-transaction sessions of the test)', idle === 0, `idle=${idle}`);
  const after = await fingerprint();
  check('I2', 'database schema fingerprint (columns, indexes, constraints of both tables) identical before and after', before.schema === after.schema, `${before.schema} / ${after.schema}`);
  check('I3', 'every barcode_labels row outside this test (incl. Phase 2 and Phase 3 test rows) is byte-identical', before.otherLabels.n === after.otherLabels.n && before.otherLabels.h === after.otherLabels.h, `${before.otherLabels.n} rows`);
  check('I4', 'every waste_collections row outside this test (incl. Phase 2 and Phase 3 test rows, and the 99999999.99 record) is byte-identical', before.otherCollections.n === after.otherCollections.n && before.otherCollections.h === after.otherCollections.h, `${before.otherCollections.n} rows`);
  const ident = (await q(`SELECT (SELECT count(*)::int FROM barcode_labels WHERE barcode_value LIKE 'P31L%') l, (SELECT count(*)::int FROM waste_collections WHERE barcode LIKE 'P31L%') c`))[0];
  console.log(`\ntest data created by this run (identifiable, none removed): labels LIKE 'P31L%' = ${ident.l}; collections with barcode LIKE 'P31L%' = ${ident.c}`);
  await raw.end();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n==== Phase 3.1 real-PostgreSQL: ${results.length - failed.length} passed, ${failed.length} failed of ${results.length} ====`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e.message, e.stack && e.stack.split('\n')[1]); process.exit(2); });
