// HCF portal screens in headless Chrome with a stubbed API (no backend, no database): public password screens, the HCF dashboard for an HCF
// user (token userType HCF, no role => /auth/permissions returns []), a non-HCF user on the HCF dashboard, an expired HCF token, and a phone viewport.
// Run: FE_DIST=<vite build output> node test/entitlements/browser-hcf-portal-test.js   (uses the backend's puppeteer)
const path = require('path'), fs = require('fs');
const BE = path.resolve(__dirname, '../..');
const puppeteer = require(BE + '/node_modules/puppeteer');
const DIST = process.env.FE_DIST;
if (!DIST) throw new Error('FE_DIST is required');
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, x) => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : (x || '')); };
const note = (n) => console.log('   NOTE', n);
const GOOD = 'aaa.bbb.ccc';

const open = async (browser, { user, token = GOOD, perms = [], width = 1440, height = 900 }) => {
  const ctx = await browser.createBrowserContext(); const page = await ctx.newPage(); await page.setViewport({ width, height });
  if (user) await page.evaluateOnNewDocument((u, t) => localStorage.setItem('mw-auth-user', JSON.stringify({ ...u, token: t })), user, token);
  const calls = [];
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const u = new URL(req.url());
    if (u.port === '3000') {
      const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
      if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: CORS, body: '' });
      const p = u.pathname.replace('/api/v1', ''); let status = 200, body; const tokenOk = (req.headers().authorization || '') === `Bearer ${GOOD}`;
      calls.push(`${req.method()} ${p}`);
      if (p.endsWith('/entitlements/me')) { if (!tokenOk) { status = 401; body = {}; } else body = { success: true, data: { mode: 'OFF', tenantMode: 'OFF', version: 'v', isSuperAdmin: false, modules: [], submodules: [], features: [] } }; }
      else if (p.endsWith('/auth/permissions')) { if (!tokenOk) { status = 401; body = {}; } else body = { success: true, data: { userId: 'h1', permissions: perms, isSuperAdmin: false } }; }
      else if (/\/hcf-auth\/(forgot|request)/.test(p)) body = { success: true, message: 'If the account exists, a reset link was sent.' };
      else if (/\/dashboard/.test(p)) body = { success: true, data: { widgets: [] } };
      else if (p.endsWith('/notifications/my')) body = []; else if (p.endsWith('/unread-count')) body = { count: 0 };
      else body = { success: true, data: [], message: '' };
      return req.respond({ status, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) });
    }
    if (u.hostname === 'app.local') { let f = path.join(DIST, decodeURIComponent(u.pathname)); if (u.pathname === '/' || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html'); return req.respond({ status: 200, contentType: TYPES[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) }); }
    req.respond({ status: 204, body: '' });
  });
  const go = async (p) => { await page.goto('http://app.local' + p, { waitUntil: 'networkidle0', timeout: 30000 }); await sleep(1500); };
  const state = async () => ({ path: await page.evaluate(() => location.pathname), text: await page.evaluate(() => document.body.innerText), hscroll: await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1) });
  return { ctx, page, go, state, calls };
};
const HCF = { id: 'h1', name: 'City Hospital', email: 'hcf1@x.test', roles: ['hcf'], userType: 'HCF', hcfId: 'hcf-1', companyId: 'c-1' };
const CUST = { id: 'u1', name: 'cust', email: 'cust@x.test', roles: ['admin'], userType: 'USER', companyId: 'c-1' };

(async () => {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });

  console.log('\n[1] public password screens (no login needed)');
  for (const [url, re] of [['/hcf/forgot-password', /forgot|reset|email|password/i], ['/hcf/reset-password', /password|reset/i]]) {
    for (const [label, w, h] of [['desktop', 1440, 900], ['phone', 390, 844]]) {
      const x = await open(browser, { width: w, height: h }); await x.go(url); const s = await x.state();
      ok(s.path === url && re.test(s.text) && !s.hscroll, `${url} renders on ${label}: no redirect to login, no horizontal scroll`, JSON.stringify({ path: s.path, hscroll: s.hscroll, text: s.text.slice(0, 80).replace(/\s+/g, ' ') })); await x.ctx.close();
    }
  }

  console.log('\n[2] HCF principal (GET /auth/permissions now returns the permissions signed into its token)');
  const HCF_PERMS = ['HCF_PROFILE_VIEW', 'HCF_PROFILE_EDIT', 'HCF_INVOICE_VIEW', 'HCF_PAYMENT_VIEW', 'HCF_WASTE_ENTRY_CREATE', 'HCF_WASTE_ENTRY_VIEW'];
  let x = await open(browser, { user: HCF, perms: HCF_PERMS }); await x.go('/hcf/dashboard'); let s = await x.state();
  ok(s.path === '/hcf/dashboard' && /HCF Dashboard/.test(s.text) && /Welcome, City Hospital/.test(s.text), 'cold-loaded /hcf/dashboard opens and its body ("HCF Dashboard", "Welcome, ...") is displayed inside the application shell', JSON.stringify({ path: s.path, text: s.text.slice(0, 120).replace(/\s+/g, ' ') }));
  await x.page.reload({ waitUntil: 'networkidle0' }); await sleep(1500); s = await x.state();
  ok(s.path === '/hcf/dashboard' && /HCF Dashboard/.test(s.text), 'refreshing /hcf/dashboard keeps it', JSON.stringify({ path: s.path })); await x.ctx.close();
  x = await open(browser, { user: HCF, perms: HCF_PERMS }); await x.go('/hcf/change-password'); s = await x.state();
  ok(s.path === '/hcf/change-password' && /Change Password/.test(s.text) && !/Not authorized/i.test(s.text), 'the forced-password-change route opens for an HCF principal (direct URL)', JSON.stringify({ path: s.path, text: s.text.slice(0, 100).replace(/\s+/g, ' ') })); await x.ctx.close();
  for (const url of ['/master', '/report', '/finance', '/admin/permission-configuration']) {
    x = await open(browser, { user: HCF, perms: HCF_PERMS }); await x.go(url); s = await x.state();
    ok(s.path === '/not-authorized', `an HCF principal is NOT given customer screens: ${url} -> Not Authorized`, JSON.stringify({ path: s.path })); await x.ctx.close();
  }
  x = await open(browser, { user: HCF, perms: [] }); await x.go('/hcf/dashboard'); s = await x.state();
  ok(s.path === '/not-authorized', 'an HCF token that carries no permissions is still refused (zero permissions = Not Authorized)', JSON.stringify({ path: s.path })); await x.ctx.close();
  x = await open(browser, { user: HCF, perms: HCF_PERMS, width: 390, height: 844 }); await x.go('/hcf/dashboard'); s = await x.state();
  ok(s.path === '/hcf/dashboard' && /HCF Dashboard/.test(s.text) && !s.hscroll, 'phone viewport: the HCF dashboard renders without horizontal scroll', JSON.stringify({ path: s.path, hscroll: s.hscroll })); await x.ctx.close();

  console.log('\n[3] non-HCF user and expired token');
  x = await open(browser, { user: CUST, perms: ['DASHBOARD_VIEW', 'HOME_VIEW'] }); await x.go('/hcf/dashboard'); s = await x.state();
  ok(s.path === '/dashboard' && !/HCF Dashboard/.test(s.text), 'a normal customer user is sent from the HCF dashboard back to /dashboard', JSON.stringify({ path: s.path })); await x.ctx.close();
  x = await open(browser, { user: HCF, token: 'expired.tok.en' }); await x.go('/hcf/dashboard'); s = await x.state();
  ok(/^\/login/.test(s.path), 'an expired HCF token ends the session and goes to login', JSON.stringify({ path: s.path })); await x.ctx.close();
  x = await open(browser, {}); await x.go('/hcf/dashboard'); s = await x.state();
  ok(/^\/login/.test(s.path), 'signed out: /hcf/dashboard goes to login', JSON.stringify({ path: s.path })); await x.ctx.close();

  await browser.close();
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS', e); process.exit(1); });
