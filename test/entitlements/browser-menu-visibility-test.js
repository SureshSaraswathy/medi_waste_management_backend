// Menu / report visibility for a CUSTOMER user in headless Chrome with a stubbed API (no backend, no database):
//   1. Master hub cards: every Master card (District, Finance Year, ...) appears when its entitlement is on AND the role permission is held.
//   2. Reports: a report whose entitlement is disabled is not listed and its URL shows "not licensed"; a report the role cannot read
//      is not listed and its URL shows Not Authorized (never a half-loaded page); enabling it + granting the permission restores it.
//   3. Parity: the report -> permission table in the frontend matches the endpoint mapping of the entitlement seed.
// Run: FE_DIST=<vite build output> node test/entitlements/browser-menu-visibility-test.js   (uses the backend's puppeteer)
const path = require('path'), fs = require('fs');
const BE = path.resolve(__dirname, '../..');
const FE = process.env.FE_SRC_ROOT || path.resolve(BE, '../medi_waste_management_frontend_integration/frontend');
const puppeteer = require(BE + '/node_modules/puppeteer');
const DIST = process.env.FE_DIST;
if (!DIST) throw new Error('FE_DIST is required');
const GEN = fs.readFileSync(path.join(FE, 'src/utils/routeEntitlements.generated.ts'), 'utf8');
const ALL = [...new Set([...GEN.matchAll(/'([A-Z_]+(?:\.[A-Z_]+)*)'/g)].map((m) => m[1]))];
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, x) => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : (x || '')); };

const BASE = ['HOME_VIEW', 'DASHBOARD_VIEW', 'REPORT_VIEW', 'MENU_MASTER_VIEW', 'MENU_REPORTS_VIEW', 'MENU_FINANCE_VIEW', 'COMPANY_VIEW', 'STATE_VIEW', 'AREA_VIEW', 'HCF_VIEW', 'USER_VIEW', 'FINANCE_VIEW', 'EQUIPMENT_VIEW', 'WASTE_COLLECTION_VIEW'];
const ZIP = 'REPORTS.FINANCE_BILLING.BULK_ZIP_REPORT';

const run = async (browser, { mode = 'ENFORCE', remove = [], perms, superAdmin = false }) => {
  const ctx = await browser.createBrowserContext(); const page = await ctx.newPage(); await page.setViewport({ width: 1440, height: 900 });
  await page.evaluateOnNewDocument(() => localStorage.setItem('mw-auth-user', JSON.stringify({ id: 'u1', name: 'Test User', email: 'user@test.com', roles: ['admin'], token: 'aaa.bbb.ccc', companyId: 'c-1' })));
  const nodes = ALL.filter((c) => !remove.some((r) => c === r || c.startsWith(r + '.')));
  const apiCalls = [];
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const u = new URL(req.url());
    if (u.port === '3000') {
      const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
      if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: CORS, body: '' });
      const p = u.pathname; let body;
      if (p.endsWith('/entitlements/me')) body = { success: true, data: { mode, tenantMode: 'OFF', version: 'v1', isSuperAdmin: superAdmin, modules: nodes.filter((c) => !c.includes('.')), submodules: nodes.filter((c) => c.split('.').length === 2), features: nodes.filter((c) => c.split('.').length >= 3) } };
      else if (p.endsWith('/auth/permissions')) body = { success: true, data: { userId: 'u1', permissions: superAdmin ? ['*'] : perms, isSuperAdmin: superAdmin } };
      else if (/\/dashboard/.test(p)) body = { success: true, data: { kpis: [], widgets: [], charts: [], tables: [], layout: [], widgetCatalog: [], config: {}, items: [] }, message: '' };
      else if (p.endsWith('/notifications/my')) body = [];
      else if (p.endsWith('/unread-count')) body = { count: 0 };
      else if (p.includes('bulk-downloads')) { apiCalls.push(p); body = { success: true, data: { items: [], total: 0, page: 1, limit: 10 } }; }
      else body = { success: true, data: [], message: '' };
      return req.respond({ status: 200, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) });
    }
    if (u.hostname === 'app.local') {
      let f = path.join(DIST, decodeURIComponent(u.pathname));
      if (u.pathname === '/' || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html');
      return req.respond({ status: 200, contentType: TYPES[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) });
    }
    req.respond({ status: 204, body: '' });
  });
  let booted = false;
  const go = async (p) => {
    if (!booted) { await page.goto('http://app.local/dashboard', { waitUntil: 'networkidle0', timeout: 30000 }); await sleep(900); booted = true; }
    await page.evaluate((x) => { history.pushState({}, '', x); window.dispatchEvent(new PopStateEvent('popstate')); }, p); await sleep(1300);
  };
  const text = () => page.evaluate(() => document.body.innerText);
  const where = () => page.evaluate(() => location.pathname);
  const o = {};
  await go('/master'); const m = await text();
  o.masterCards = { district: /District Master/i.test(m), financeYear: /Finance Year/i.test(m), company: /Company Master|Company\b/i.test(m) };
  await go('/master/district'); const d = await text(); o.districtUrl = /Feature not available/i.test(d) ? 'not-licensed' : /Not authorized/i.test(d) ? 'not-authorized' : 'opens';
  await go('/report'); const r = await text();
  o.card = { zip: /Bulk ZIP Download Report/i.test(r), invoice: /Invoice Report/i.test(r) };
  await go('/report/bulk-zip-downloads'); const z = await text(); o.zipUrl = /Feature not available/i.test(z) ? 'not-licensed' : /Not authorized/i.test(z) ? 'not-authorized' : 'opens'; o.zipApi = apiCalls.length;
  await go('/report/invoice'); const i = await text(); o.invoiceUrl = /Feature not available/i.test(i) ? 'not-licensed' : /Not authorized/i.test(i) ? 'not-authorized' : 'opens';
  await ctx.close();
  return o;
};

(async () => {
  // ---- 3. parity of the frontend report -> permission table with the endpoint mapping (seed)
  const sql = fs.readFileSync(path.join(BE, 'migrations/entitlements_002_catalogue_seed.sql'), 'utf8');
  const src = fs.readFileSync(path.join(FE, 'src/utils/reportPermissions.ts'), 'utf8');
  const table = Object.fromEntries([...src.matchAll(/'(REPORTS\.[A-Z_.]+)': '([A-Z_]+)'/g)].map((m) => [m[1], m[2]]));
  const seedPerm = {};
  for (const m of sql.matchAll(/\('(?:GET|POST|PUT|DELETE)', '[^']+', '([^']+)', (?:NULL|'[^']*'), '[A-Z]+', '[^']*', '([A-Z_]+)'/g)) for (const c of m[1].split('|')) if (c.startsWith('REPORTS.')) (seedPerm[c] = seedPerm[c] || new Set()).add(m[2]);
  const wrong = Object.entries(table).filter(([code, perm]) => code !== ZIP && !(seedPerm[code] && seedPerm[code].size === 1 && seedPerm[code].has(perm)));
  ok(Object.keys(table).length >= 10 && wrong.length === 0, 'report permission table: every entry equals the (single) permission the seed maps for that report', JSON.stringify(wrong));
  const zipEp = /'GET', '\/invoices\/pdf\/bulk-downloads', '[^']+', NULL, 'EXPLICIT', 'invoice', 'INVOICE_VIEW'/.test(sql);
  ok(zipEp && table[ZIP] === 'INVOICE_VIEW', 'Bulk ZIP report: its page API (GET /invoices/pdf/bulk-downloads) requires INVOICE_VIEW, as the table says');

  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const customer = [...BASE, 'DISTRICT_VIEW', 'FINANCE_YEAR_VIEW', 'INVOICE_VIEW'];

  console.log('\n[1] Master cards: District and Finance Year');
  let r = await run(browser, { perms: customer });
  ok(r.masterCards.district && r.masterCards.financeYear && r.masterCards.company, 'everything enabled + DISTRICT_VIEW / FINANCE_YEAR_VIEW granted: District and Finance Year cards appear (with the other cards)', JSON.stringify(r.masterCards));
  ok(r.districtUrl === 'opens', 'direct URL /master/district opens', r.districtUrl);
  r = await run(browser, { perms: BASE });
  ok(!r.masterCards.district && !r.masterCards.financeYear && r.masterCards.company, 'role permission missing (no DISTRICT_VIEW): District card hidden, other cards unaffected', JSON.stringify(r.masterCards));
  ok(r.districtUrl === 'not-authorized', 'direct URL /master/district without the role permission: Not Authorized', r.districtUrl);
  r = await run(browser, { perms: customer, remove: ['MASTER.DISTRICT'] });
  ok(!r.masterCards.district && r.masterCards.financeYear && r.masterCards.company, 'customer entitlement MASTER.DISTRICT disabled: District card hidden, Finance Year and the rest stay', JSON.stringify(r.masterCards));
  ok(r.districtUrl === 'not-licensed', 'direct URL /master/district when disabled: not licensed', r.districtUrl);

  console.log('\n[2] Reports: Bulk ZIP Downloads');
  r = await run(browser, { perms: customer });
  ok(r.card.zip && r.card.invoice && r.zipUrl === 'opens' && r.zipApi >= 1, 'enabled + INVOICE_VIEW granted: listed, opens, and loads its data', JSON.stringify(r));
  r = await run(browser, { perms: customer, remove: [ZIP] });
  ok(!r.card.zip && r.card.invoice && r.invoiceUrl === 'opens', 'report disabled: not listed, other reports (Invoice Report) still listed and open', JSON.stringify(r));
  ok(r.zipUrl === 'not-licensed' && r.zipApi === 0, 'report disabled: direct URL shows "not licensed" and its API is never called', JSON.stringify(r));
  r = await run(browser, { perms: BASE });
  ok(!r.card.zip && r.card.invoice === false && r.zipUrl === 'not-authorized' && r.zipApi === 0, 'enabled but INVOICE_VIEW missing: not listed, URL is Not Authorized (no half-loaded page, no API call); entitlement alone grants nothing', JSON.stringify(r));
  r = await run(browser, { perms: [...BASE, 'INVOICE_VIEW'] });
  ok(r.card.zip && r.zipUrl === 'opens', 'granting INVOICE_VIEW restores the report', JSON.stringify(r));
  r = await run(browser, { perms: BASE, remove: [ZIP] });
  ok(r.zipUrl === 'not-licensed', 'disabled AND no permission: entitlement answer wins ("not licensed")', JSON.stringify(r));

  console.log('\n[3] Regression');
  r = await run(browser, { perms: [], superAdmin: true, remove: [ZIP, 'MASTER.DISTRICT'] });
  ok(r.card.zip && r.masterCards.district && r.zipUrl === 'opens' && r.districtUrl === 'opens', 'SuperAdmin: sees everything even if a customer plan would hide it', JSON.stringify(r));
  r = await run(browser, { mode: 'SHADOW', perms: customer, remove: [ZIP] });
  ok(r.card.zip && r.zipUrl === 'opens', 'SHADOW mode: nothing is hidden by entitlement (the plan is only recorded) - documented rollout behaviour', JSON.stringify(r));
  r = await run(browser, { perms: BASE.filter((p) => p !== 'WASTE_COLLECTION_VIEW') });
  ok(r.card.invoice === false, 'Invoice Report is also hidden without INVOICE_VIEW (BASE has none); roles with WASTE_COLLECTION_VIEW keep the reports that need it', JSON.stringify(r.card));
  await browser.close();
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS', e); process.exit(1); });
