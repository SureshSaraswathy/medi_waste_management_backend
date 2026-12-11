// Phase 5.1 integration test on a REAL PostgreSQL server: GET /waste-collections/bulk (Bulk Collection batch history).
// Drives the REAL WasteCollectionController over the real use cases, repository and database, so batches are created, collected,
// partly collected, deleted and cancelled exactly as the application does it, and the history is read back through the API.
// Plain Node (Jest cannot import TypeORM here).
//
// Safety: refuses to run unless the transaction database name ends with "_gbtest" and the host is local. The master database is
// opened READ ONLY (company and HCF names). It never deletes a row and never touches a row it did not create. It INSERTS only
// identifiable test rows (barcode_labels / waste_collections with barcode LIKE 'P51L%'). Before / after fingerprints prove the
// schema and every other row are unchanged.
//
// Env: DIST=<compiled backend dist>  NODE_PATH=<backend>/node_modules
//      PG_HOST PG_PORT PG_USER PG_PASSWORD PG_DATABASE (transaction test DB)  PG_MASTER_DATABASE
const path = require('path');
require('reflect-metadata');
const { DataSource } = require('typeorm');
const { Client } = require('pg');
const { ValidationPipe } = require('@nestjs/common');

const DIST = process.env.DIST;
const cfg = { host: process.env.PG_HOST || 'localhost', port: Number(process.env.PG_PORT || 5432), user: process.env.PG_USER, password: process.env.PG_PASSWORD, database: process.env.PG_DATABASE };
const MASTER_DB = process.env.PG_MASTER_DATABASE || 'medi_waste_management_master';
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
const { ListBulkBatchesQueryDto } = load('modules/waste-collection/application/dto/bulk-batch-list.dto.js');
const { buildBatchPageQuery } = load('modules/waste-collection/application/services/bulk-batch-list.query.js');
const { PERMISSIONS_KEY } = load('modules/auth/decorators/require-permissions.decorator.js');

const RUN = Date.now().toString(36).toUpperCase();
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${!ok && detail ? '\n        ' + detail : detail ? '\n        ' + detail : ''}`); };
const fail = (p) => p.then((v) => ({ ok: v }), (e) => ({ err: e }));
const USER = '00000000-0000-4000-8000-0000000000ee';
const leaks = (v) => /BULK:|\[\[/.test(JSON.stringify(v));

(async () => {
  const raw = new Client(cfg); await raw.connect();
  const master = new Client({ ...cfg, database: MASTER_DB }); await master.connect(); await master.query('SET default_transaction_read_only = on');
  const q = async (sql, params) => (await raw.query(sql, params)).rows;
  if ((await q('select current_database() d'))[0].d !== cfg.database) throw new Error('wrong database');

  const fingerprint = async () => ({
    otherLabels: (await q(`SELECT count(*)::int n, md5(coalesce(string_agg(t::text, '|' ORDER BY barcode_label_id), '')) h FROM barcode_labels t WHERE barcode_value NOT LIKE 'P51L%'`))[0],
    otherCollections: (await q(`SELECT count(*)::int n, md5(coalesce(string_agg(t::text, '|' ORDER BY waste_collection_id), '')) h FROM waste_collections t WHERE barcode NOT LIKE 'P51L%'`))[0],
    schema: (await q(`SELECT md5(string_agg(x, '|' ORDER BY x)) h FROM (
        SELECT table_name||'.'||column_name||':'||data_type||':'||coalesce(numeric_precision::text,'')||','||coalesce(numeric_scale::text,'')||':'||is_nullable AS x FROM information_schema.columns WHERE table_name IN ('barcode_labels','waste_collections')
        UNION ALL SELECT indexdef FROM pg_indexes WHERE tablename IN ('barcode_labels','waste_collections')
        UNION ALL SELECT conrelid::regclass::text||':'||pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid IN ('barcode_labels'::regclass,'waste_collections'::regclass)) s`))[0].h,
  });
  const before = await fingerprint();
  console.log(`database ${cfg.database}: ${before.otherLabels.n} labels and ${before.otherCollections.n} collections outside this test (run id ${RUN})`);

  const base = (await q(`SELECT company_id, hcf_id, hcf_code FROM barcode_labels WHERE is_deleted = false AND barcode_value NOT LIKE 'P%L%' LIMIT 1`))[0];
  const mrow = async (sql, params) => (await master.query(sql, params)).rows;
  const baseCompany = (await mrow('SELECT company_id, company_code, company_name FROM companies WHERE company_id=$1', [base.company_id]))[0];
  const baseHcf = (await mrow('SELECT hcf_id, hcf_code, hcf_name FROM hcfs WHERE hcf_id=$1', [base.hcf_id]))[0];
  const otherHcf = (await mrow('SELECT hcf_id, hcf_code, hcf_name FROM hcfs WHERE company_id=$1 AND hcf_id<>$2 AND is_deleted=false LIMIT 1', [base.company_id, base.hcf_id]))[0];
  const otherCompany = (await mrow('SELECT company_id, company_code, company_name FROM companies WHERE company_id<>$1 AND is_deleted=false ORDER BY company_code LIMIT 1', [base.company_id]))[0];
  const otherCompanyHcf = (await mrow('SELECT hcf_id, hcf_code, hcf_name FROM hcfs WHERE company_id=$1 AND is_deleted=false LIMIT 1', [otherCompany.company_id]))[0] || { hcf_id: '33333333-3333-4333-8333-333333333333', hcf_code: null, hcf_name: null };
  console.log(`companies: base "${baseCompany.company_name}" (${baseCompany.company_code}), other "${otherCompany.company_name}" (${otherCompany.company_code}); HCFs: ${baseHcf.hcf_code}, ${otherHcf.hcf_code}`);

  const ds = new DataSource({ type: 'postgres', host: cfg.host, port: cfg.port, username: cfg.user, password: cfg.password, database: cfg.database, entities: [WasteCollectionEntity, BarcodeLabelEntity], synchronize: false, migrationsRun: false, extra: { max: 10, application_name: 'phase5-1-integration-test' } });
  await ds.initialize();
  const masterDs = new DataSource({ type: 'postgres', host: cfg.host, port: cfg.port, username: cfg.user, password: cfg.password, database: MASTER_DB, entities: [], synchronize: false, migrationsRun: false, extra: { max: 3, application_name: 'phase5-1-master-readonly', options: '-c default_transaction_read_only=on' } });
  await masterDs.initialize();
  const repo = new WasteCollectionRepository(ds.getRepository(WasteCollectionEntity));
  const guard = new BarcodeReuseGuard();
  let scope; // what customerScope() returns for the caller
  const createUc = new (uc('create-bulk-collection').CreateBulkCollectionUseCase)(repo, guard, ds);
  const cancelUc = new (uc('cancel-bulk-collection').CancelBulkCollectionUseCase)(guard, ds);
  const collectUc = new (uc('collect-waste').CollectWasteUseCase)(repo);
  const deleteUc = new (uc('delete-waste-collection').DeleteWasteCollectionUseCase)(repo);
  const controller = new WasteCollectionController(
    null, null, null, null, null, null, null,
    new (uc('validate-bulk-collection').ValidateBulkCollectionUseCase)(guard, ds),
    createUc, new (uc('get-bulk-collection').GetBulkCollectionUseCase)(ds), cancelUc,
    new (uc('list-bulk-batches').ListBulkBatchesUseCase)(ds, masterDs),
    { customerScope: () => scope },
  );
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } });
  const req = { user: { userId: USER } };
  const listRaw = async (query) => (await controller.bulkList(await pipe.transform(query, { type: 'query', metatype: ListBulkBatchesQueryDto }), req)).data;
  // The test batches are dated in 2041, so calls that name no date get that month explicitly (a call with NO date would, correctly, only cover the latest 7 days).
  const list = async (query) => listRaw('fromDate' in query || 'toDate' in query ? query : { fromDate: '2041-03-01', toDate: '2041-03-31', ...query });

  // ---- fixtures: real batches in every state
  let n = 0;
  const newLabel = async (o = {}) => {
    const v = `P51L${RUN}${String(++n).padStart(4, '0')}`;
    await q(`INSERT INTO barcode_labels (barcode_label_id, hcf_code, hcf_id, company_id, sequence_number, barcode_value, barcode_type, color_block, status, is_deleted, created_on, modified_on)
             VALUES (gen_random_uuid(), $1, $2, $3, 1, $4, 'Barcode', $5, 'Active', false, now(), now())`, [base.hcf_code, o.hcfId || base.hcf_id, o.companyId || base.company_id, v, o.color || 'Yellow']);
    return v;
  };
  const batch = async (count, total, date, o = {}) => {
    const barcodes = []; for (let i = 0; i < count; i++) barcodes.push(await newLabel(o));
    const r = await createUc.execute({ companyId: o.companyId || base.company_id, hcfId: o.hcfId || base.hcf_id, collectionDate: date, barcodes, totalWeightKg: total }, undefined, USER);
    return { batchId: r.batchId, ref: r.batchReference, barcodes };
  };
  const recId = async (barcode) => (await q('SELECT waste_collection_id id FROM waste_collections WHERE barcode=$1', [barcode]))[0].id;
  const D1 = '2041-03-10', D2 = '2041-03-11', D3 = '2041-03-12';

  const bPending = await batch(3, '1.20', D1);
  const bCollected = await batch(2, '1.01', D1);
  for (const b of bCollected.barcodes) await collectUc.execute(await recId(b), 0.5, USER);
  const bPartly = await batch(3, '1.00', D2);
  await collectUc.execute(await recId(bPartly.barcodes[0]), 0.5, USER); // 0.50 + 0.33 + 0.33 = 1.16
  const bDeletedOne = await batch(3, '1.20', D2);
  await deleteUc.execute(await recId(bDeletedOne.barcodes[2]), USER); // one record deleted individually, the batch is still Pending
  const bCancelled = await batch(2, '0.90', D3);
  await cancelUc.execute(bCancelled.batchId, undefined, USER);
  const bOtherHcf = await batch(2, '2.00', D3, { hcfId: otherHcf.hcf_id });
  const bBlue = await batch(1, '0.75', D3, { color: 'Blue' });
  const bOtherCompany = await batch(2, '3.00', D3, { companyId: otherCompany.company_id, hcfId: otherCompanyHcf.hcf_id });
  const many = []; for (let i = 0; i < 12; i++) many.push(await batch(1, '0.10', D1));
  console.log(`created 8 named batches + ${many.length} single-barcode batches (run ${RUN})`);

  const mine = (items) => items.filter((b) => b.batchReference && true);
  const all = await list({ search: RUN, limit: '100' });
  const byId = new Map(all.items.map((b) => [b.batchId, b]));
  check('A0', 'all 20 batches created in this run are found by their barcode prefix (search over grouped batches)', all.total === 20 && all.items.length === 20, `total=${all.total} items=${all.items.length}`);

  // ---- 1-7: statuses, counts, totals
  const bp = byId.get(bPending.batchId);
  check('1', 'a normal Pending batch appears with its reference, names, date, colour and 3 / 3 / 0 counts', !!bp && bp.status === 'Pending' && bp.batchReference === bPending.ref && bp.companyName === baseCompany.company_name && bp.companyCode === baseCompany.company_code && bp.hcfCode === baseHcf.hcf_code && bp.hcfName === baseHcf.hcf_name && bp.collectionDate === D1 && bp.wasteColor === 'Yellow' && bp.activeCount === 3 && bp.pendingCount === 3 && bp.collectedCount === 0 && bp.deletedCount === 0 && !!bp.createdOn, JSON.stringify(bp));
  const bc = byId.get(bCollected.batchId);
  check('2', 'a fully Collected batch appears as Collected (0 pending, 2 collected)', !!bc && bc.status === 'Collected' && bc.pendingCount === 0 && bc.collectedCount === 2 && bc.currentTotalKg === '1.00', JSON.stringify(bc));
  const bpy = byId.get(bPartly.batchId);
  check('3', 'a Partly Collected batch appears (1 collected, 2 pending)', !!bpy && bpy.status === 'Partly Collected' && bpy.pendingCount === 2 && bpy.collectedCount === 1, JSON.stringify(bpy));
  const bcx = byId.get(bCancelled.batchId);
  const rowsAfterCancel = await q('SELECT is_deleted FROM waste_collections WHERE barcode = ANY($1)', [bCancelled.barcodes]);
  check('4', 'a CANCELLED batch appears even though every one of its records is soft-deleted (and the ordinary collections list cannot see them)', rowsAfterCancel.length === 2 && rowsAfterCancel.every((r) => r.is_deleted) && !!bcx && bcx.status === 'Cancelled', JSON.stringify(bcx));
  check('5', 'original total and original barcode count come from the stored marker and stay correct in every state', bp.originalTotalKg === '1.20' && bp.originalBarcodeCount === 3 && bc.originalTotalKg === '1.01' && bc.originalBarcodeCount === 2 && bcx.originalTotalKg === '0.90' && bcx.originalBarcodeCount === 2 && byId.get(bBlue.batchId).originalTotalKg === '0.75', `${bp.originalTotalKg}/${bc.originalTotalKg}/${bcx.originalTotalKg}`);
  const bd1 = byId.get(bDeletedOne.batchId);
  check('6', 'the current total excludes deleted records and follows individual edits (partly: 0.50 + 0.33 + 0.33 = 1.16; one record deleted: 0.40 + 0.40 = 0.80; cancelled: 0.00)', bpy.currentTotalKg === '1.16' && bd1.currentTotalKg === '0.80' && bcx.currentTotalKg === '0.00' && bd1.originalTotalKg === '1.20', `${bpy.currentTotalKg} / ${bd1.currentTotalKg} / ${bcx.currentTotalKg}`);
  check('7', 'active and deleted counts are right (one record deleted: 2 active, 1 deleted, still Pending; cancelled: 0 active, 2 deleted)', bd1.activeCount === 2 && bd1.deletedCount === 1 && bd1.pendingCount === 2 && bd1.status === 'Pending' && bcx.activeCount === 0 && bcx.deletedCount === 2 && bcx.pendingCount === 0 && bcx.collectedCount === 0, JSON.stringify([bd1.activeCount, bd1.deletedCount, bcx.activeCount, bcx.deletedCount]));

  // ---- 8-10: filters
  const refs = (r) => r.items.map((b) => b.batchId);
  const d1 = await list({ search: RUN, fromDate: D1, toDate: D1, limit: '100' });
  const d2 = await list({ search: RUN, fromDate: D2, toDate: D2, limit: '100' });
  const d12 = await list({ search: RUN, fromDate: D1, toDate: D2, limit: '100' });
  const dNone = await list({ search: RUN, fromDate: '2041-04-01', toDate: '2041-04-30' });
  const onlyFrom = await list({ search: RUN, fromDate: D3, limit: '100' });
  const onlyTo = await list({ search: RUN, toDate: D1, limit: '100' });
  check('8', 'date filters: a single day, a range, an empty month, fromDate only, toDate only', d1.total === 14 && d2.total === 2 && d2.items.every((b) => b.collectionDate === D2) && d12.total === 16 && dNone.total === 0 && onlyFrom.total === 4 && onlyTo.total === 14, `D1=${d1.total} D2=${d2.total} D1-D2=${d12.total} none=${dNone.total} from=${onlyFrom.total} to=${onlyTo.total}`);
  const cBase = await list({ search: RUN, companyId: base.company_id, limit: '100' });
  const cOther = await list({ search: RUN, companyId: otherCompany.company_id, limit: '100' });
  const hOther = await list({ search: RUN, companyId: base.company_id, hcfId: otherHcf.hcf_id, limit: '100' });
  const hBase = await list({ search: RUN, hcfId: base.hcf_id, limit: '100' });
  check('9', 'company and HCF filters: base company 19 batches, other company 1, the other HCF only its own batch, the base HCF the other 18', cBase.total === 19 && cOther.total === 1 && refs(cOther)[0] === bOtherCompany.batchId && hOther.total === 1 && refs(hOther)[0] === bOtherHcf.batchId && hBase.total === 18, `${cBase.total}/${cOther.total}/${hOther.total}/${hBase.total}`);
  const sP = await list({ search: RUN, status: 'Pending', limit: '100' });
  const sC = await list({ search: RUN, status: 'Collected', limit: '100' });
  const sPy = await list({ search: RUN, status: 'Partly Collected', limit: '100' });
  const sX = await list({ search: RUN, status: 'Cancelled', limit: '100' });
  check('10', 'status filters: Pending 17, Collected 1, Partly Collected 1, Cancelled 1 (the cancelled batch itself)', sP.total === 17 && sC.total === 1 && sPy.total === 1 && sX.total === 1 && refs(sX)[0] === bCancelled.batchId && sP.items.every((b) => b.status === 'Pending'), `${sP.total}/${sC.total}/${sPy.total}/${sX.total}`);

  // ---- 11-13: search
  const sRef = await list({ search: bPartly.ref.toLowerCase() });
  const sBar = await list({ search: bPending.barcodes[1] });
  const sBarPart = await list({ search: bCancelled.barcodes[0].slice(-9) });
  const sCo = await list({ search: baseCompany.company_name.slice(0, 6), fromDate: D3, toDate: D3, limit: '100' });
  const sCode = await list({ search: otherCompany.company_code, fromDate: D3, toDate: D3, limit: '100' });
  const sHcfName = otherHcf.hcf_name ? await list({ search: otherHcf.hcf_name, fromDate: D3, toDate: D3, limit: '100' }) : null;
  const sHcfCode = await list({ search: otherHcf.hcf_code, fromDate: D3, toDate: D3, limit: '100' });
  check('11', 'search by batch reference (case-insensitive) finds exactly that batch', sRef.total === 1 && sRef.items[0].batchId === bPartly.batchId, `${sRef.total}`);
  check('12', 'search by a barcode (full, or part of one) finds its batch - including a cancelled batch whose records are deleted', sBar.total === 1 && sBar.items[0].batchId === bPending.batchId && sBarPart.total === 1 && sBarPart.items[0].batchId === bCancelled.batchId, `${sBar.total}/${sBarPart.total}`);
  check('13', 'search by company name / code and HCF name / code (names live in the master database)', sCo.items.some((b) => b.batchId === bBlue.batchId) && sCo.items.every((b) => b.companyId === base.company_id || b.companyName.toLowerCase().includes(baseCompany.company_name.slice(0, 6).toLowerCase())) && sCode.items.some((b) => b.batchId === bOtherCompany.batchId) && sHcfCode.items.some((b) => b.batchId === bOtherHcf.batchId) && (sHcfName === null || sHcfName.items.some((b) => b.batchId === bOtherHcf.batchId)), `${sCo.total}/${sCode.total}/${sHcfCode.total}`);

  // ---- 14: pagination over grouped batches
  const p1 = await list({ search: RUN, limit: '5', page: '1' });
  const p2 = await list({ search: RUN, limit: '5', page: '2' });
  const p4 = await list({ search: RUN, limit: '5', page: '4' });
  const p9 = await list({ search: RUN, limit: '5', page: '9' });
  const seen = [...p1.items, ...p2.items].map((b) => b.batchId);
  const twenty = []; for (let i = 1; i <= 4; i++) twenty.push(...(await list({ search: RUN, limit: '5', page: String(i) })).items.map((b) => b.batchId));
  const dates = twenty.map((id) => byId.get(id).collectionDate);
  check('14', 'pagination counts grouped batches: 20 batches in pages of 5 = 4 pages (5/5/5/5), no repeats, newest date first, a page past the end is empty with the true total',
    p1.total === 20 && p1.limit === 5 && p1.page === 1 && p1.totalPages === 4 && p1.items.length === 5 && p2.items.length === 5 && p4.items.length === 5 && new Set(twenty).size === 20 && new Set(seen).size === 10 && dates.every((d, i) => i === 0 || dates[i - 1] >= d) && p9.items.length === 0 && p9.total === 20 && p9.totalPages === 4,
    JSON.stringify({ t: p1.total, tp: p1.totalPages, n: [p1.items.length, p2.items.length, p4.items.length], p9: p9.total }));
  const big = await list({ search: RUN, limit: '100' });
  const dflt = await list({ search: RUN });
  check('14b', 'the default page size is 25 and the maximum accepted is 100', dflt.limit === 25 && big.limit === 100 && dflt.items.length === 20);

  // ---- 15: tenant isolation
  scope = otherCompany.company_id;
  const asOther = await list({ search: RUN, limit: '100' });
  const asOtherAsksBase = await fail(list({ companyId: base.company_id }));
  const asOtherByBarcode = await list({ search: bPending.barcodes[0] }); // a barcode of another company's batch
  const asOtherByName = await list({ search: baseCompany.company_name.slice(0, 6), limit: '100' });
  check('15a', "a customer of the other company sees ONLY its own batch, never the base company's 19", asOther.total === 1 && asOther.items[0].batchId === bOtherCompany.batchId && asOther.items.every((b) => b.companyId === otherCompany.company_id), `${asOther.total}`);
  check('15b', "asking for another company's batches by company id is refused (403 TENANT_MISMATCH); its barcodes and company names find nothing", asOtherAsksBase.err && asOtherAsksBase.err.getStatus() === 403 && asOtherAsksBase.err.getResponse().code === 'TENANT_MISMATCH' && asOtherByBarcode.total === 0 && asOtherByName.items.every((b) => b.companyId === otherCompany.company_id), `${asOtherByBarcode.total}`);
  scope = base.company_id;
  const asBase = await list({ search: RUN, limit: '100' });
  const asBaseRestates = await list({ search: RUN, companyId: base.company_id, limit: '100' });
  check('15c', "the base company's customer sees its own 19 batches (not the other company's), and restating its own company id is accepted", asBase.total === 19 && !asBase.items.some((b) => b.batchId === bOtherCompany.batchId) && asBaseRestates.total === 19);
  scope = undefined;
  const asAdmin = await list({ search: RUN, limit: '100' });
  check('15d', 'the platform administrator (no scope) sees all 20 batches', asAdmin.total === 20);

  // ---- 16: authentication and permission
  const proto = Object.getPrototypeOf(controller);
  const perms = Reflect.getMetadata(PERMISSIONS_KEY, proto.bulkList);
  const classGuards = (Reflect.getMetadata('__guards__', WasteCollectionController) || []).map((g) => g.name);
  check('16', 'the route requires WASTE_COLLECTION_VIEW and the class keeps JwtAuthGuard + PermissionsGuard (an unauthenticated HTTP call is refused 401 - see the live probe in the report)', JSON.stringify(perms) === JSON.stringify(['WASTE_COLLECTION_VIEW']) && classGuards.includes('JwtAuthGuard') && classGuards.includes('PermissionsGuard'), JSON.stringify({ perms, classGuards }));

  // ---- 17: malformed and hostile input
  const tableBefore = (await q('SELECT count(*)::int n FROM waste_collections'))[0].n;
  const bads = {};
  for (const [label, qs] of Object.entries({ date: { fromDate: '12/31/2041' }, impossibleDate: { fromDate: '2041-02-30' }, uuid: { companyId: 'abc' }, injectedUuid: { hcfId: "1' OR '1'='1" }, status: { status: 'Done' }, injectedStatus: { status: "Pending'; DROP TABLE waste_collections;--" }, page0: { page: '0' }, pageText: { page: 'x' }, limit101: { limit: '101' }, limit0: { limit: '0' }, longSearch: { search: 'x'.repeat(101) }, reversed: { fromDate: '2041-05-02', toDate: '2041-05-01' }, extra: { admin: 'true' } })) {
    const r = await fail(list(qs)); bads[label] = r.err ? r.err.getStatus() : 'accepted';
  }
  const hostile = await list({ search: "x'; DELETE FROM waste_collections; --" });
  const hostile2 = await list({ search: '%' }); // a literal percent sign, not a wildcard
  const tableAfter = (await q('SELECT count(*)::int n FROM waste_collections'))[0].n;
  check('17', 'malformed filters (dates, uuids, status, page, limit, search length, unknown parameters) are rejected with 400; hostile SQL text is inert; a typed % is literal', Object.values(bads).every((v) => v === 400) && hostile.total === 0 && hostile2.total === 0 && tableBefore === tableAfter, JSON.stringify(bads));

  // ---- 18: no raw marker, no notes
  const everything = [all, asOther, asAdmin, sX, sRef, p1];
  check('18', 'no response contains the raw batch marker or any notes text', everything.every((r) => !leaks(r)) && !JSON.stringify(all).includes('"notes"'));

  // ---- 5.1.1: a request with no date is bounded to the latest 7 days
  const noDates = await listRaw({ search: RUN, limit: '100' });
  const t = new Date(), pad = (n) => String(n).padStart(2, '0'), txt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const expectTo = txt(t), expectFrom = txt(new Date(t.getFullYear(), t.getMonth(), t.getDate() - 6));
  check('20', 'no date at all: only the latest 7 days are searched (the 2041 test batches are outside it), and the response states the range that was applied',
    noDates.total === 0 && noDates.items.length === 0 && noDates.appliedRange.defaultApplied === true && noDates.appliedRange.fromDate === expectFrom && noDates.appliedRange.toDate === expectTo, JSON.stringify(noDates.appliedRange));
  const todayBatch = await batch(1, '0.20', expectTo);
  const todayOldBatch = await batch(1, '0.20', txt(new Date(t.getFullYear(), t.getMonth(), t.getDate() - 7)));
  const noDates2 = await listRaw({ search: RUN, limit: '100' });
  check('21', 'the default window is exactly today and the 6 days before: a batch dated today is included, one dated 7 days ago is not',
    noDates2.items.some((b) => b.batchId === todayBatch.batchId) && !noDates2.items.some((b) => b.batchId === todayOldBatch.batchId) && noDates2.total === 1, `total=${noDates2.total}`);
  const explicit = await listRaw({ search: RUN, fromDate: D1, toDate: D3, limit: '100' });
  const fromOnly2 = await listRaw({ search: RUN, fromDate: D1, limit: '100' });
  const reversed = await fail(listRaw({ fromDate: '2041-03-12', toDate: '2041-03-10' }));
  check('22', 'explicit dates are preserved (a 2041 range finds the 2041 batches, no default is added); fromDate later than toDate is rejected (400)',
    explicit.appliedRange.defaultApplied === false && explicit.appliedRange.fromDate === D1 && explicit.total === 20 && fromOnly2.appliedRange.defaultApplied === false && fromOnly2.appliedRange.toDate === '2041-06-09' && fromOnly2.total >= 20 && reversed.err && reversed.err.getStatus() === 400, `${explicit.total}/${fromOnly2.total}`);
  // ---- 5.1.2: maximum range of 92 inclusive days
  const ok92 = await listRaw({ search: RUN, fromDate: '2041-01-01', toDate: '2041-04-02', limit: '100' }); // Jan 31 + Feb 28 + Mar 31 + Apr 2 = 92
  const over93 = await fail(listRaw({ search: RUN, fromDate: '2041-01-01', toDate: '2041-04-03', limit: '100' }));
  const toOnly2 = await listRaw({ search: RUN, toDate: D3, limit: '100' });
  const fromOnlyEdge = await listRaw({ search: RUN, fromDate: '2041-03-13', limit: '100' }); // window starts after the fixtures
  check('24', '92 inclusive days is accepted exactly as sent and finds the batches; 93 days is rejected (400, nothing clamped)',
    ok92.appliedRange.fromDate === '2041-01-01' && ok92.appliedRange.toDate === '2041-04-02' && ok92.total === 20 && over93.err && over93.err.getStatus() === 400, `${ok92.total}`);
  check('25', 'only toDate: fromDate = toDate - 91 days and the query really used it (2041-03-12 -> 2040-12-11); only fromDate after the batches finds none, with its computed toDate',
    toOnly2.appliedRange.fromDate === '2040-12-11' && toOnly2.appliedRange.toDate === D3 && toOnly2.appliedRange.defaultApplied === false && toOnly2.total === 20 &&
    fromOnlyEdge.appliedRange.toDate === '2041-06-12' && fromOnlyEdge.total === 0, JSON.stringify(toOnly2.appliedRange));
  scope = base.company_id;
  const scopedDefault = await listRaw({ search: RUN, limit: '100' });
  scope = undefined;
  check('23', 'the default range keeps tenant isolation (a customer still only gets its own company inside the 7-day window)', scopedDefault.items.every((b) => b.companyId === base.company_id) && scopedDefault.items.some((b) => b.batchId === todayBatch.batchId));

  // ---- query behaviour on the real planner
  const explain = async (label, filters) => {
    const b = buildBatchPageQuery({ limit: 25, offset: 0, ...filters });
    const plan = (await raw.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${b.sql}`, b.params)).rows.map((r) => r['QUERY PLAN']);
    const exec = /Execution Time: ([\d.]+) ms/.exec(plan.join('\n'));
    const scanLine = plan.find((l) => /Scan on waste_collections/.test(l)) || '';
    console.log(`   plan [${label}]: ${exec ? exec[1] : '?'} ms | ${scanLine.trim().slice(0, 150)}`);
    return { ms: exec ? Number(exec[1]) : null, scan: scanLine };
  };
  const rowsTotal = (await q('SELECT count(*)::int n FROM waste_collections'))[0].n;
  const markerRows = (await q(`SELECT count(*)::int n FROM waste_collections WHERE notes LIKE '%[[BULK:%'`))[0].n;
  console.log(`   table size now: ${rowsTotal} collections, ${markerRows} with a batch marker`);
  const e1 = await explain('no filters, page 1', {});
  await explain('default 7-day window (what a request with no date now runs)', { fromDate: expectFrom, toDate: expectTo });
  const e2 = await explain('date range + company', { fromDate: D1, toDate: D3, companyId: base.company_id });
  const e3 = await explain('search by barcode', { searchPattern: `%${RUN}%`, searchCompanyIds: [], searchHcfIds: [] });
  check('19', 'the history query runs in well under a second on the real planner (EXPLAIN ANALYZE, no filters / filtered / search)', [e1, e2, e3].every((e) => e.ms !== null && e.ms < 1000), JSON.stringify([e1.ms, e2.ms, e3.ms]));

  // ---- integrity
  await ds.destroy(); await masterDs.destroy();
  const after = await fingerprint();
  check('I1', 'database schema fingerprint (columns, indexes, constraints of both tables) identical before and after', before.schema === after.schema, `${before.schema} / ${after.schema}`);
  check('I2', 'every barcode_labels row outside this test is byte-identical', before.otherLabels.n === after.otherLabels.n && before.otherLabels.h === after.otherLabels.h, `${before.otherLabels.n} rows`);
  check('I3', 'every waste_collections row outside this test (all earlier test data, the 99999999.99 record) is byte-identical', before.otherCollections.n === after.otherCollections.n && before.otherCollections.h === after.otherCollections.h, `${before.otherCollections.n} rows`);
  const ident = (await q(`SELECT (SELECT count(*)::int FROM barcode_labels WHERE barcode_value LIKE 'P51L%') l, (SELECT count(*)::int FROM waste_collections WHERE barcode LIKE 'P51L%') c`))[0];
  console.log(`\ntest data created by this harness so far (identifiable, none removed): labels LIKE 'P51L%' = ${ident.l}; collections LIKE 'P51L%' = ${ident.c}`);
  await raw.end(); await master.end();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n==== Phase 5.1 real-PostgreSQL: ${results.length - failed.length} passed, ${failed.length} failed of ${results.length} ====`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e.message, e.stack && e.stack.split('\n')[1]); process.exit(2); });
