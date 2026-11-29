// Frontend authorization vs the corrected SuperAdmin identity, in a real headless browser with a stubbed API.
// The platform SuperAdmin is decided ONLY by the `isSuperAdmin` flag of GET /entitlements/me (backend: designated identity
// + system company). The wildcard permission '*' and role names are RBAC, never a licensing / platform-admin exemption.
// Covers: designated SuperAdmin, customer user with '*', customer user with the SUPER_ADMIN role, normal customer admin,
// restricted module entitlements, /entitlements/me slow and failing, desktop AND mobile navigation, direct route access
// (deep links opened inside the running app, the way the other suites do), and that the application logo on the loading screen
// is intact. NOTE: a browser hard load (page.goto) of any protected route other than /dashboard ends on /not-authorized in this
// stubbed harness for EVERY user and on every earlier build, so hard-load assertions would be meaningless and are not made.
// Real frontend build (FE_DIST) + stubbed API. Run: FE_DIST=<vite build output> node test/entitlements/browser-superadmin-identity-test.js
const path = require('path'), fs = require('fs');
const puppeteer = require(path.resolve(__dirname, '../..') + '/node_modules/puppeteer');
const DIST = process.env.FE_DIST;
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2' };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0; const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : x); };

const SYSTEM = '00000000-0000-0000-0000-000000000000', CUSTOMER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ALL_MODULES = ['TRANSACTION', 'FINANCE', 'COMMERCIAL', 'COMPLIANCE', 'MASTER', 'REPORTS', 'ADMINISTRATION', 'DASHBOARD', 'PROFILE'];
const HUBS = ['MENU_TRANSACTION_VIEW', 'MENU_FINANCE_VIEW', 'MENU_COMMERCIAL_VIEW', 'MENU_COMPLIANCE_VIEW', 'MENU_MASTER_VIEW', 'MENU_REPORTS_VIEW', 'DASHBOARD_VIEW', 'HOME_VIEW'];

// one "me" answer per scenario: { mode, isSuperAdmin, modules, delayMs, fail }
const ME = {
  superadmin: { mode: 'ENFORCE', isSuperAdmin: true, modules: ALL_MODULES },
  restricted: { mode: 'ENFORCE', isSuperAdmin: false, modules: ['TRANSACTION', 'ADMINISTRATION', 'DASHBOARD', 'PROFILE'] },
  all: { mode: 'ENFORCE', isSuperAdmin: false, modules: ALL_MODULES },
  off: { mode: 'OFF', isSuperAdmin: false, modules: [] },
  mobileHomeOnly: { mode: 'ENFORCE', isSuperAdmin: false, modules: ['MOBILE_APP', 'MOBILE_APP.HOME', 'DASHBOARD', 'PROFILE'] },
};

(async () => {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const open = async ({ perms, roles = ['admin'], companyId = CUSTOMER, me, w = 1440, h = 900, start = '/dashboard', mobile = false }) => {
    const ctx = await browser.createBrowserContext(); const page = await ctx.newPage(); await page.setViewport({ width: w, height: h });
    await page.evaluateOnNewDocument((u) => localStorage.setItem('mw-auth-user', JSON.stringify(u)), { id: 'u1', name: 'Test User', email: 't@t.t', roles, token: 'aaa.bbb.ccc', companyId, userId: 'u1' });
    const calls = []; await page.setRequestInterception(true);
    page.on('request', async (req) => {
      const u = new URL(req.url());
      if (u.port === '3000') {
        const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
        if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: CORS, body: '' });
        const p = u.pathname; calls.push(p); let body;
        if (p.endsWith('/branding/app-logo/meta')) body = { success: true, data: { hasLogo: true, version: 1, url: '/branding/app-logo?v=1' } };
        else if (/\/branding\/app-logo$/.test(p)) return req.respond({ status: 200, contentType: 'image/png', headers: CORS, body: PNG });
        else if (p.endsWith('/branding/access')) body = { success: true, data: { canManageBranding: false } };
        else if (p.endsWith('/auth/permissions')) body = { success: true, data: { userId: 'u1', permissions: perms, isSuperAdmin: perms.includes('*') } };
        else if (p.endsWith('/auth/menu-config')) body = { success: true, data: {} };
        else if (p.endsWith('/entitlements/me')) {
          if (me.delayMs) await sleep(me.delayMs);
          if (me.fail) return req.respond({ status: 500, contentType: 'application/json', headers: CORS, body: JSON.stringify({ success: false, message: 'boom' }) });
          body = { success: true, data: { mode: me.mode, tenantMode: 'OFF', version: 'v1', isSuperAdmin: me.isSuperAdmin, modules: me.modules, submodules: me.modules, features: me.modules } };
        }
        else if (/\/dashboard/.test(p)) body = { success: true, data: { kpis: [], widgets: [], charts: [], tables: [], layout: [], widgetCatalog: [], config: {}, items: [] }, message: '' };
        else if (p.endsWith('/notifications/my')) body = []; else if (p.endsWith('/unread-count')) body = { count: 0 };
        else body = { success: true, data: [], message: '' };
        return req.respond({ status: 200, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) });
      }
      if (u.hostname === 'app.local') { let f = path.join(DIST, decodeURIComponent(u.pathname)); if (u.pathname === '/' || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html'); return req.respond({ status: 200, contentType: TYPES[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) }); }
      req.respond({ status: 204, body: '' });
    });
    await page.goto('http://app.local' + start, { waitUntil: 'networkidle0', timeout: 30000 }).catch(() => {}); await sleep(900);
    return { page, ctx, calls };
  };
  const go = async (page, route) => { await page.evaluate((x) => { history.pushState({}, '', x); window.dispatchEvent(new PopStateEvent('popstate')); }, route); await sleep(1500); };
  const hard = async (page, route) => { await page.goto('http://app.local' + route, { waitUntil: 'networkidle0' }).catch(() => {}); await sleep(1500); };
  const outcome = (page) => page.evaluate(() => (/\/not-authorized$/.test(location.pathname) ? 'NOT-AUTHORIZED' : /Feature not available/.test(document.body.innerText) ? 'NOT-LICENSED' : 'page'));
  const nav = (page) => page.evaluate(() => [...document.querySelectorAll('.nav-link, .nav-item')].map((a) => a.innerText.trim()).filter(Boolean));
  const menus = async (page) => { await page.evaluate(() => { const b = document.querySelector('.mobile-home-menu-button'); if (b) b.click(); }); await sleep(500);
    const r = await page.evaluate(() => ({ bottom: [...document.querySelectorAll('.mobile-nav-label')].map((x) => x.innerText.trim()), drawer: [...document.querySelectorAll('.mobile-drawer-item-label')].map((x) => x.innerText.trim()) }));
    await page.evaluate(() => { const b = document.querySelector('.mobile-drawer-close'); if (b) b.click(); }); await sleep(300); return r; };
  const has = (list, ...labels) => labels.every((l) => list.some((x) => x.toLowerCase() === l.toLowerCase()));
  const lacks = (list, ...labels) => labels.every((l) => !list.some((x) => x.toLowerCase() === l.toLowerCase()));

  console.log('[1] designated SuperAdmin (backend says isSuperAdmin; permission * ; system company): keeps everything');
  { const { page, ctx } = await open({ perms: ['*'], roles: ['superadmin'], companyId: SYSTEM, me: ME.superadmin }); const n = await nav(page);
    ok(has(n, 'Transaction', 'Finance', 'Master', 'Reports'), 'all licensed modules are in the sidebar', JSON.stringify(n));
    ok(has(n, 'Customer Entitlements', 'Permission Configuration', 'Dashboard Configuration'), 'SuperAdmin tools incl. Customer Entitlements are offered', JSON.stringify(n));
    await go(page, '/admin/customer-entitlements'); ok((await outcome(page)) === 'page', '/admin/customer-entitlements opens', await outcome(page));
    for (const r of ['/finance', '/master', '/transaction']) { await go(page, r); ok((await outcome(page)) === 'page', r + ' opens', await outcome(page)); }
    await ctx.close(); }

  console.log('[2] CUSTOMER user holding "*" (backend: isSuperAdmin=false) with only Transaction licensed: licensed like any customer');
  { const { page, ctx } = await open({ perms: ['*'], roles: ['admin'], me: ME.restricted }); const n = await nav(page);
    ok(has(n, 'Transaction') && lacks(n, 'Finance', 'Master', 'Reports', 'Commercial', 'Compliance'), 'sidebar: only the licensed module (+ core) - the * is NOT a licence exemption', JSON.stringify(n));
    ok(lacks(n, 'Customer Entitlements'), 'sidebar: NO Customer Entitlements entry', JSON.stringify(n));
    ok(has(n, 'Permission Configuration') && lacks(n, 'Dashboard Configuration'), 'a customer wildcard keeps Permission Configuration (customer RBAC) but NOT Dashboard Configuration (platform only, Decision 2)', JSON.stringify(n));
    ok(has(n, 'Administration'), 'core Administration stays reachable (Master is not licensed, user/role pages are core)', JSON.stringify(n));
    await go(page, '/transaction'); ok((await outcome(page)) === 'page', '/transaction (licensed) opens', await outcome(page));
    for (const r of ['/finance', '/master', '/report']) { await go(page, r); ok((await outcome(page)) === 'NOT-LICENSED', r + ' (not licensed) is "Feature not available"', await outcome(page)); }
    await go(page, '/admin/customer-entitlements'); ok((await outcome(page)) === 'NOT-AUTHORIZED', 'client-side navigation to /admin/customer-entitlements -> Not authorized', await outcome(page));
    await go(page, '/admin/dashboard-configuration'); ok((await outcome(page)) === 'NOT-AUTHORIZED', 'client-side navigation to /admin/dashboard-configuration -> Not authorized for a customer wildcard', await outcome(page));
    await ctx.close(); }

  console.log('[3] CUSTOMER user with the SUPER_ADMIN / superadmin role but normal permissions');
  { const { page, ctx } = await open({ perms: HUBS, roles: ['SUPER_ADMIN', 'superadmin'], me: ME.restricted }); const n = await nav(page);
    ok(has(n, 'Transaction') && lacks(n, 'Finance', 'Master', 'Reports', 'Customer Entitlements', 'Permission Configuration'), 'a role name grants nothing: licensed module only, no admin tools', JSON.stringify(n));
    await go(page, '/finance'); ok((await outcome(page)) === 'NOT-LICENSED', '/finance is not licensed', await outcome(page));
    await go(page, '/admin/customer-entitlements'); ok((await outcome(page)) === 'NOT-AUTHORIZED', '/admin/customer-entitlements -> Not authorized', await outcome(page));
    await ctx.close(); }

  console.log('[4] normal customer administrator, everything licensed: ordinary RBAC, nothing else');
  { const { page, ctx } = await open({ perms: HUBS, me: ME.all }); const n = await nav(page);
    ok(has(n, 'Transaction', 'Finance', 'Master', 'Reports') && lacks(n, 'Customer Entitlements', 'Permission Configuration', 'Dashboard Configuration'), 'sees the licensed modules the permissions allow, no admin tools', JSON.stringify(n));
    for (const r of ['/transaction', '/finance']) { await go(page, r); ok((await outcome(page)) === 'page', r + ' opens', await outcome(page)); }
    await go(page, '/admin/customer-entitlements'); ok((await outcome(page)) === 'NOT-AUTHORIZED', '/admin/customer-entitlements -> Not authorized', await outcome(page));
    await ctx.close(); }
  { const { page, ctx } = await open({ perms: ['MENU_TRANSACTION_VIEW', 'DASHBOARD_VIEW'], me: ME.all }); const n = await nav(page);
    ok(has(n, 'Transaction') && lacks(n, 'Finance', 'Master'), 'RBAC still limits a licensed customer admin to the modules the permissions open', JSON.stringify(n));
    await go(page, '/finance'); ok((await outcome(page)) === 'NOT-AUTHORIZED', '/finance (licensed, no permission) -> Not authorized (RBAC)', await outcome(page));
    await ctx.close(); }

  console.log('[5] licensing mode OFF: nothing hidden for customers, but a customer "*" still gets no SuperAdmin tools');
  { const { page, ctx } = await open({ perms: ['*'], me: ME.off }); const n = await nav(page);
    ok(has(n, 'Transaction', 'Finance', 'Master', 'Reports') && lacks(n, 'Customer Entitlements'), 'all modules visible (OFF) and still no Customer Entitlements', JSON.stringify(n));
    await go(page, '/admin/customer-entitlements'); ok((await outcome(page)) === 'NOT-AUTHORIZED', '/admin/customer-entitlements -> Not authorized', await outcome(page));
    await ctx.close(); }

  console.log('[6] /entitlements/me is SLOW: the app waits (no content, logo shown), then applies the answer');
  { const ctx = await browser.createBrowserContext(); const page = await ctx.newPage(); await page.setViewport({ width: 1440, height: 900 });
    await page.evaluateOnNewDocument((u) => localStorage.setItem('mw-auth-user', JSON.stringify(u)), { id: 'u1', name: 'T', email: 't@t.t', roles: ['admin'], token: 'aaa.bbb.ccc', companyId: CUSTOMER, userId: 'u1' });
    await page.setRequestInterception(true);
    page.on('request', async (req) => {
      const u = new URL(req.url());
      if (u.port === '3000') {
        const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
        if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: CORS, body: '' });
        const p = u.pathname; let body;
        if (p.endsWith('/branding/app-logo/meta')) body = { success: true, data: { hasLogo: true, version: 1, url: '/branding/app-logo?v=1' } };
        else if (/\/branding\/app-logo$/.test(p)) return req.respond({ status: 200, contentType: 'image/png', headers: CORS, body: PNG });
        else if (p.endsWith('/auth/permissions')) body = { success: true, data: { userId: 'u1', permissions: ['*'], isSuperAdmin: true } };
        else if (p.endsWith('/entitlements/me')) { await sleep(4000); body = { success: true, data: { mode: 'ENFORCE', tenantMode: 'OFF', version: 'v1', isSuperAdmin: false, modules: ME.restricted.modules, submodules: ME.restricted.modules, features: ME.restricted.modules } }; }
        else if (/\/dashboard/.test(p)) body = { success: true, data: { kpis: [], widgets: [], charts: [], tables: [], layout: [], widgetCatalog: [], config: {}, items: [] }, message: '' };
        else if (p.endsWith('/notifications/my')) body = []; else if (p.endsWith('/unread-count')) body = { count: 0 };
        else body = { success: true, data: [], message: '' };
        return req.respond({ status: 200, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) });
      }
      if (u.hostname === 'app.local') { let f = path.join(DIST, decodeURIComponent(u.pathname)); if (u.pathname === '/' || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html'); return req.respond({ status: 200, contentType: TYPES[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) }); }
      req.respond({ status: 204, body: '' });
    });
    page.goto('http://app.local/dashboard', { waitUntil: 'domcontentloaded' }).catch(() => {}); await sleep(2200);
    const during = await page.evaluate(() => ({ text: document.body.innerText, logo: !!document.querySelector('.app-logo-image'), sidebar: !!document.querySelector('.app-layout__sidebar, .dashboard-sidebar'), path: location.pathname }));
    ok(/Loading/.test(during.text) && !during.sidebar && !/Customer Entitlements/.test(during.text), 'while /entitlements/me is pending: loading screen only - no sidebar, no page, no SuperAdmin tools offered, no decision yet', JSON.stringify({ path: during.path, sidebar: during.sidebar }));
    ok(during.logo, 'the application logo is still shown on the loading screen (branding intact)', JSON.stringify(during));
    await sleep(3500); await go(page, '/admin/customer-entitlements');
    ok((await outcome(page)) === 'NOT-AUTHORIZED', 'once answered (isSuperAdmin=false) the customer "*" user is refused the Customer Entitlements screen', await outcome(page));
    await ctx.close(); }

  console.log('[7] /entitlements/me FAILS (500): nothing is granted that was not already RBAC-permitted');
  { const { page, ctx } = await open({ perms: ['*'], roles: ['admin'], me: { fail: true } }); const n = await nav(page);
    ok(lacks(n, 'Customer Entitlements'), 'customer "*": no Customer Entitlements entry', JSON.stringify(n));
    await go(page, '/admin/customer-entitlements'); ok((await outcome(page)) === 'NOT-AUTHORIZED', 'customer "*": /admin/customer-entitlements -> Not authorized (SuperAdmin is never assumed)', await outcome(page));
    await go(page, '/finance'); ok((await outcome(page)) === 'page', 'customer "*": ordinary RBAC pages still open (licence checks fail open; the API enforces)', await outcome(page));
    await ctx.close(); }
  { const { page, ctx } = await open({ perms: ['*'], roles: ['superadmin'], companyId: SYSTEM, me: { fail: true } }); const n = await nav(page);
    ok(lacks(n, 'Customer Entitlements'), 'even the real SuperAdmin does not get the entitlement screen from a failed answer (it needs the backend flag)', JSON.stringify(n));
    await ctx.close(); }
  { const { page, ctx } = await open({ perms: HUBS, me: { fail: true } }); const n = await nav(page);
    ok(has(n, 'Transaction') && lacks(n, 'Customer Entitlements', 'Permission Configuration'), 'normal customer admin: RBAC menu only', JSON.stringify(n));
    await ctx.close(); }

  console.log('[8] MOBILE navigation follows the same rule (390px): customer "*" is licensed like any customer');
  { const { page, ctx } = await open({ perms: ['*'], me: ME.mobileHomeOnly, w: 390, h: 844 }); await go(page, '/mobile/home'); const m = await menus(page); const all = [...m.bottom, ...m.drawer];
    ok(has(all, 'Home') && lacks(all, 'Scan Barcode', 'Waste Entry', 'HCF Master', 'Analytics'), 'only the licensed mobile entry is offered (no * exemption)', JSON.stringify(m));
    await go(page, '/mobile/scan'); ok((await outcome(page)) === 'NOT-LICENSED', '/mobile/scan is "Feature not available"', await outcome(page));
    await ctx.close(); }
  { const { page, ctx } = await open({ perms: ['*'], roles: ['superadmin'], companyId: SYSTEM, me: { ...ME.superadmin, mode: 'ENFORCE' }, w: 390, h: 844 }); await go(page, '/mobile/home'); const m = await menus(page); const all = [...m.bottom, ...m.drawer];
    ok(has(all, 'Home', 'Scan Barcode', 'Waste Entry'), 'designated SuperAdmin: every mobile entry is offered', JSON.stringify(m));
    await go(page, '/mobile/scan'); ok((await outcome(page)) === 'page', '/mobile/scan opens', await outcome(page));
    await ctx.close(); }
  { const d = await open({ perms: ['*'], me: ME.restricted }); const dn = await nav(d.page); await d.ctx.close();
    const mo = await open({ perms: ['*'], me: ME.restricted, w: 390, h: 844 }); const mn = await nav(mo.page); await mo.ctx.close();
    ok(has(dn, 'Transaction') && lacks(dn, 'Finance') && lacks(mn, 'Finance', 'Customer Entitlements'), 'the same customer "*" session is restricted identically at desktop and 390px widths', JSON.stringify({ desktop: dn, narrow: mn })); }

  await browser.close();
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
