// Direct URL / refresh / new-tab authorization in headless Chrome with a stubbed API (no backend, no database).
// A protected URL must follow the SAME rules whether it is opened directly, refreshed, opened in a new tab, or reached by in-app navigation:
// wait for authentication + permissions + entitlements, then allow / show Not Authorized / show "not licensed" / go to login (remembering the URL).
// Run: FE_DIST=<vite build output> node test/entitlements/browser-direct-url-test.js   (uses the backend's puppeteer)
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

const MASTER_PERMS = ['HOME_VIEW', 'DASHBOARD_VIEW', 'MENU_MASTER_VIEW', 'COMPANY_VIEW', 'STATE_VIEW', 'DISTRICT_VIEW', 'USER_VIEW'];
const GOOD = 'aaa.bbb.ccc', EXPIRED = 'expired.tok.en';

/** One browser context with its own stubbed API. `state` can be changed between page loads. */
const makeWorld = async (browser, state) => {
  const ctx = await browser.createBrowserContext();
  const calls = [];
  const wire = async (page) => {
    await page.setViewport({ width: 1440, height: 900 });
    await page.setRequestInterception(true);
    page.on('request', async (req) => {
      const u = new URL(req.url());
      if (u.port === '3000') {
        const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
        if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: CORS, body: '' });
        const p = u.pathname.replace('/api/v1', ''); let status = 200, body;
        const auth = req.headers().authorization || '';
        const tokenOk = auth === `Bearer ${GOOD}`;
        calls.push(`${req.method()} ${p}`);
        if (p === '/auth/login' && req.method() === 'POST') body = { success: true, data: { userId: 'u1', userName: 'cust', email: 'cust@x.test', userRoleId: 'admin', token: GOOD, requiresOTP: false, companyId: 'c-1', userType: 'USER' } };
        else if (p.endsWith('/entitlements/me')) {
          if (!tokenOk && !state.superAdmin) { status = 401; body = { message: 'Unauthorized' }; }
          else { const off = state.disabled || []; const nodes = ALL.filter((c) => !off.some((d) => c === d || c.startsWith(d + '.'))); body = { success: true, data: { mode: state.mode || 'ENFORCE', tenantMode: 'OFF', version: 'v', isSuperAdmin: !!state.superAdmin, modules: nodes.filter((c) => !c.includes('.')), submodules: nodes.filter((c) => c.split('.').length === 2), features: nodes.filter((c) => c.split('.').length >= 3) } }; }
        } else if (p.endsWith('/auth/permissions')) {
          if (state.permsDelay) await sleep(state.permsDelay);
          if (!tokenOk) { status = 401; body = { message: 'Unauthorized' }; } else body = { success: true, data: { userId: 'u1', permissions: state.superAdmin ? ['*'] : state.perms, isSuperAdmin: !!state.superAdmin } };
        } else if (/\/dashboard/.test(p)) body = { success: true, data: { kpis: [], widgets: [], charts: [], tables: [], layout: [], widgetCatalog: [], config: {}, items: [] }, message: '' };
        else if (p.endsWith('/notifications/my')) body = []; else if (p.endsWith('/unread-count')) body = { count: 0 };
        else body = { success: true, data: [], message: '' };
        return req.respond({ status, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) });
      }
      if (u.hostname === 'app.local') { let f = path.join(DIST, decodeURIComponent(u.pathname)); if (u.pathname === '/' || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html'); return req.respond({ status: 200, contentType: TYPES[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) }); }
      req.respond({ status: 204, body: '' });
    });
  };
  const newPage = async () => { const page = await ctx.newPage(); await wire(page); return page; };
  const seedUser = async (page, token) => page.evaluateOnNewDocument((t) => { if (!localStorage.getItem('mw-auth-user')) localStorage.setItem('mw-auth-user', JSON.stringify({ id: 'u1', name: 'cust', email: 'cust@x.test', roles: ['admin'], token: t, companyId: 'c-1' })); }, token);
  return { ctx, calls, newPage, seedUser };
};
const where = (page) => page.evaluate(() => location.pathname);
const text = (page) => page.evaluate(() => document.body.innerText);
const classify = async (page) => { const t = await text(page); const p = await where(page); return { path: p, notAuthorized: /Not authorized/i.test(t) && /\/not-authorized/.test(p), notLicensed: /Feature not available/i.test(t), login: /^\/login/.test(p), spinner: /Loading\.\.\./.test(t) }; };
const cold = async (page, p) => { await page.goto('http://app.local' + p, { waitUntil: 'networkidle0', timeout: 30000 }); await sleep(1500); return classify(page); };

(async () => {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });

  console.log('\n[1] logged-in customer: in-app navigation, direct URL, refresh, new tab, back / forward');
  let st = { perms: MASTER_PERMS };
  let w = await makeWorld(browser, st);
  let page = await w.newPage(); await w.seedUser(page, GOOD);
  await page.goto('http://app.local/dashboard', { waitUntil: 'networkidle0' }); await sleep(900);
  await page.evaluate(() => { history.pushState({}, '', '/master'); window.dispatchEvent(new PopStateEvent('popstate')); }); await sleep(1200);
  let c = await classify(page);
  ok(c.path === '/master' && !c.notAuthorized, '1 in-app navigation to /master opens it', JSON.stringify(c));
  await page.evaluate(() => { history.pushState({}, '', '/master/district'); window.dispatchEvent(new PopStateEvent('popstate')); }); await sleep(1000);
  await page.goBack(); await sleep(900); const back = await where(page);
  await page.goForward(); await sleep(900); const fwd = await where(page);
  ok(back === '/master' && fwd === '/master/district', '11 browser back and forward move between /master and /master/district without a redirect', `${back} ${fwd}`);
  await page.reload({ waitUntil: 'networkidle0' }); await sleep(1500); c = await classify(page);
  ok(c.path === '/master/district' && !c.notAuthorized, '4 refreshing a protected module page keeps it', JSON.stringify(c));
  await page.close();
  for (const url of ['/master', '/master/company', '/master/state', '/master/district']) {
    const p = await w.newPage(); await w.seedUser(p, GOOD);
    const navs = []; p.on('framenavigated', (f) => { if (f === p.mainFrame()) navs.push(new URL(f.url()).pathname); });
    const r = await cold(p, url);
    ok(r.path === url && !r.notAuthorized && !r.spinner, `2/3/5 direct URL / new tab ${url} opens (no Not Authorized, no spinner, no redirect)`, JSON.stringify({ ...r, navs }));
    if (url === '/master') ok(navs.filter((n) => n !== '/master').length === 0 && navs.length <= 2, '  and makes no redirect hops at all (no loop)', JSON.stringify(navs));
    await p.close();
  }
  // slow permission response: still no early redirect
  st.permsDelay = 1200; { const p = await w.newPage(); await w.seedUser(p, GOOD); await p.goto('http://app.local/master', { waitUntil: 'domcontentloaded' }); await sleep(600); const mid = await text(p); await sleep(3000); const r = await classify(p); ok(r.path === '/master' && !r.notAuthorized && /Loading/.test(mid), 'slow /auth/permissions: a loading state shows meanwhile, then the page opens (no premature redirect)', JSON.stringify({ mid: mid.slice(0, 40), ...r })); await p.close(); }
  st.permsDelay = 0;
  await w.ctx.close();

  console.log('\n[2] role permission missing, and a permission change followed by refresh');
  st = { perms: MASTER_PERMS.filter((p) => p !== 'DISTRICT_VIEW') }; w = await makeWorld(browser, st);
  page = await w.newPage(); await w.seedUser(page, GOOD);
  c = await cold(page, '/master/district');
  ok(c.notAuthorized && !c.login, '7 genuinely unauthorized user (no DISTRICT_VIEW) sees Not Authorized for the direct URL', JSON.stringify(c));
  st.perms = MASTER_PERMS; await page.goto('http://app.local/master/district', { waitUntil: 'networkidle0' }); await sleep(1500); c = await classify(page);
  ok(c.path === '/master/district' && !c.notAuthorized, '12 after the permission is granted, a refresh opens the page (permissions are re-read, never stale)', JSON.stringify(c));
  await w.ctx.close();

  console.log('\n[3] SuperAdmin and entitlements');
  st = { perms: [], superAdmin: true }; w = await makeWorld(browser, st); page = await w.newPage(); await w.seedUser(page, GOOD);
  c = await cold(page, '/master/district'); ok(c.path === '/master/district' && !c.notAuthorized && !c.notLicensed, '9 SuperAdmin: direct URL opens', JSON.stringify(c)); await w.ctx.close();
  st = { perms: MASTER_PERMS, disabled: ['MASTER'] }; w = await makeWorld(browser, st); page = await w.newPage(); await w.seedUser(page, GOOD);
  c = await cold(page, '/master'); ok(c.notLicensed && !c.notAuthorized, '10 customer with the Master module disabled: direct URL says "not licensed" (not "Not Authorized")', JSON.stringify(c)); await w.ctx.close();
  st = { perms: MASTER_PERMS, disabled: ['MASTER.DISTRICT'] }; w = await makeWorld(browser, st); page = await w.newPage(); await w.seedUser(page, GOOD);
  c = await cold(page, '/master/company'); const d = await cold(await (async () => { const p = await w.newPage(); await w.seedUser(p, GOOD); return p; })(), '/master/district');
  ok(c.path === '/master/company' && !c.notLicensed && d.notLicensed, '10 customer with only District disabled: Company opens, District says "not licensed"', JSON.stringify({ c, d })); await w.ctx.close();

  console.log('\n[4] not signed in, expired token, bookmarked URL and return after login');
  st = { perms: MASTER_PERMS }; w = await makeWorld(browser, st); page = await w.newPage();
  c = await cold(page, '/master/district');
  ok(c.login, '6 bookmarked URL while signed out goes to the login page', JSON.stringify(c));
  await page.type('input[aria-label="Username or Email"]', 'cust@x.test'); await page.type('#password', 'secret1'); await page.keyboard.press('Enter'); await sleep(3000);
  c = await classify(page);
  if (process.env.DBG) console.log('   DBG path', await where(page), '| text:', (await text(page)).replace(/\s+/g, ' ').slice(0, 300), '| calls:', w.calls.slice(-8).join(' | '));
  ok(c.path === '/master/district' && !c.notAuthorized, '6 after login the user returns to the originally requested URL', JSON.stringify(c));
  await w.ctx.close();
  w = await makeWorld(browser, st); page = await w.newPage(); await w.seedUser(page, EXPIRED);
  c = await cold(page, '/master/district');
  const stored = await page.evaluate(() => localStorage.getItem('mw-auth-user'));
  ok(c.login && !c.notAuthorized && !stored, '8 expired / invalid token: the session ends and the user goes to login (not Not Authorized); stale session cleared', JSON.stringify({ ...c, stored: !!stored }));
  await page.type('input[aria-label="Username or Email"]', 'cust@x.test'); await page.type('#password', 'secret1'); await page.keyboard.press('Enter'); await sleep(3000);
  c = await classify(page); ok(c.path === '/master/district' && !c.notAuthorized, '8 signing in again returns to the requested URL', JSON.stringify(c));
  await w.ctx.close();

  await browser.close();
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS', e); process.exit(1); });
