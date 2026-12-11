// Dashboard loading / empty / error / retry behaviour in headless Chrome with a stubbed API (no backend, no database).
// Scenarios: A no KPI configured, B incomplete configuration, C configured but no data, D API failure + controlled retry,
// E data available; plus request counts (no polling storms), scheduled refresh without a spinner, and cleanup after leaving the page.
// Run: FE_DIST=<vite build output> node test/entitlements/browser-dashboard-loading-test.js   (uses the backend's puppeteer)
const path = require('path'), fs = require('fs');
const BE = path.resolve(__dirname, '../..');
const puppeteer = require(BE + '/node_modules/puppeteer');
const DIST = process.env.FE_DIST;
if (!DIST) throw new Error('FE_DIST is required');
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, x) => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : (x || '')); };
const CUST = ['HOME_VIEW', 'DASHBOARD_VIEW', 'INVOICE_VIEW', 'MENU_MASTER_VIEW', 'MENU_FINANCE_VIEW', 'FINANCE_VIEW'];
const widget = (id, endpoint, extra = {}) => ({ id, type: 'metric', title: 'KPI ' + id, gridColumn: 1, dataSource: { endpoint, ...extra } });

/** `state` is read on every request, so a test can change what the API answers between page actions. */
const open = async (browser, state) => {
  const ctx = await browser.createBrowserContext(); const page = await ctx.newPage(); await page.setViewport({ width: 1440, height: 900 });
  const sup = (state.perms || CUST).includes('*');
  await page.evaluateOnNewDocument((r) => localStorage.setItem('mw-auth-user', JSON.stringify({ id: 'u1', name: 'T', email: 't@x.test', roles: r, token: 'aaa.bbb.ccc', companyId: 'c-1' })), sup ? ['superadmin'] : ['admin']);
  const calls = [];
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const u = new URL(req.url());
    if (u.port === '3000') {
      const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
      if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: CORS, body: '' });
      const p = u.pathname.replace('/api/v1', ''); let status = 200, body;
      if (p.endsWith('/entitlements/me')) body = { success: true, data: { mode: 'OFF', tenantMode: 'OFF', version: 'v', isSuperAdmin: false, modules: [], submodules: [], features: [] } };
      else if (p.endsWith('/auth/permissions')) body = { success: true, data: { userId: 'u1', permissions: state.perms || CUST, isSuperAdmin: false } };
      else if (p.startsWith('/dashboard/config/')) { calls.push(p); status = state.configStatus || 200; body = status === 200 ? { success: true, data: state.config } : { success: false, message: 'boom' }; }
      else if (p.startsWith('/dashboard/user-overrides')) { calls.push(p); body = { success: true, data: null }; }
      else if (p.startsWith('/dashboard/') && state.kpiValues && state.kpiValues[p] !== undefined) { calls.push(p); body = { success: true, data: state.kpiValues[p] }; }
      else if (p.startsWith('/dashboard/')) { calls.push(p); if (state.kpi === 'error') { status = 500; body = { success: false, message: 'kpi failed' }; } else if (state.kpi === 'forbidden') { status = 403; body = { success: false, statusCode: 403, message: 'Your account is not linked to a customer.', error: 'Forbidden' }; } else if (state.kpi === 'empty') body = { success: true, data: { label: 'Total', value: null } }; else if (state.kpi === 'zero') body = { success: true, data: { label: 'Total', value: 0 } }; else body = { success: true, data: { label: 'Total', value: 42, format: 'number' } }; }
      else if (p.endsWith('/notifications/my')) body = []; else if (p.endsWith('/unread-count')) body = { count: 0 };
      else body = { success: true, data: [], message: '' };
      return req.respond({ status, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) });
    }
    if (u.hostname === 'app.local') { let f = path.join(DIST, decodeURIComponent(u.pathname)); if (u.pathname === '/' || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html'); return req.respond({ status: 200, contentType: TYPES[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) }); }
    req.respond({ status: 204, body: '' });
  });
  await page.goto('http://app.local/dashboard', { waitUntil: 'networkidle0', timeout: 30000 });
  const text = () => page.evaluate(() => document.body.innerText);
  const count = (re) => calls.filter((c) => re.test(c)).length;
  return { ctx, page, calls, text, count };
};
const none = { role: 'admin', widgets: [], menuItems: [], permissions: {} };
const withKpi = (extra) => ({ role: 'admin', widgets: [widget('a1', '/dashboard/kpi/total-invoices', extra)], menuItems: [], permissions: {} });

(async () => {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });

  console.log('\n[A] no KPI configured');
  for (const [who, perms] of [['customer', CUST], ['SuperAdmin (*)', ['*']]]) {
    const s = { perms, config: { ...none, role: perms.includes('*') ? 'superadmin' : 'admin' } };
    const d = await open(browser, s); await sleep(5000); const t = await d.text();
    ok(!/Loading dashboard/i.test(t) && /Start Building Your Dashboard/.test(t), `${who}: no endless loading; the empty state is shown`, t.slice(0, 120).replace(/\s+/g, ' '));
    ok(d.count(/config/) === 1 && d.count(/user-overrides/) === 1 && d.count(/kpi|chart|table|tasks|alerts/) === 0, `${who}: configuration requested once, no KPI API is called, nothing repeats over 5 s`, d.calls.join(' '));
    await d.ctx.close();
  }

  console.log('\n[C/E] configured: data, zero, and no value');
  let s = { config: withKpi(), kpi: 'ok' }; let d = await open(browser, s); await sleep(2500); let t = await d.text();
  ok(/KPI a1/.test(t) && /\b42\b/.test(t) && !/Loading/i.test(t), 'E customer: KPI configured + data (42) is displayed', t.slice(0, 160).replace(/\s+/g, ' ')); await d.ctx.close();
  s = { config: withKpi(), kpi: 'zero' }; d = await open(browser, s); await sleep(2500); t = await d.text();
  ok(/KPI a1/.test(t) && /\b0\b/.test(t) && !/No data available/.test(t), 'E a real 0 from the API is still shown as 0 (it is data)', t.slice(0, 160).replace(/\s+/g, ' ')); await d.ctx.close();
  s = { config: withKpi(), kpi: 'empty' }; d = await open(browser, s); await sleep(2500); t = await d.text();
  ok(/No data available/.test(t) && !/Loading/i.test(t) && d.count(/kpi/) === 1, 'C configured but the API returns no value: "No data available" (no made-up 0), no spinner, one request', t.slice(0, 160).replace(/\s+/g, ' ') + ' ' + d.count(/kpi/)); await d.ctx.close();

  console.log('\n[D] API failure and controlled retry');
  s = { config: withKpi(), kpi: 'error' }; d = await open(browser, s); await sleep(6000); t = await d.text();
  ok(/Unable to load data/.test(t) && /Retry/.test(t) && !/Loading/i.test(t), 'KPI API 500: an error message and a Retry button are shown (no made-up 0, no spinner)', t.slice(0, 160).replace(/\s+/g, ' '));
  ok(d.count(/kpi/) === 1, 'no automatic retry: exactly ONE KPI request in 6 s', String(d.count(/kpi/)));
  await d.page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /^Retry$/.test(b.textContent.trim())).click()); await sleep(1500);
  ok(d.count(/kpi/) === 2 && /Unable to load data/.test(await d.text()), 'Retry makes exactly one more request; still failing shows the error again', String(d.count(/kpi/)));
  s.kpi = 'ok'; await d.page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /^Retry$/.test(b.textContent.trim())).click()); await sleep(1500); t = await d.text();
  ok(d.count(/kpi/) === 3 && /\b42\b/.test(t) && !/Unable to load data/.test(t), 'Retry after the API recovers shows the value (42)', t.slice(0, 160).replace(/\s+/g, ' '));
  await d.ctx.close();
  s = { config: none, configStatus: 500 }; d = await open(browser, s); await sleep(5000); t = await d.text();
  ok(!/Loading dashboard/i.test(t) && d.count(/config/) === 1, 'configuration API 500: no endless loading, no repeated config requests', d.calls.join(' ') + ' | ' + t.slice(0, 100).replace(/\s+/g, ' ')); await d.ctx.close();

  console.log('\n[D2] 403 (the account is not linked to a customer): an access message, no useless Retry, nothing stale');
  s = { config: withKpi(), kpi: 'forbidden' }; d = await open(browser, s); await sleep(6000); t = await d.text();
  ok(/do not have access/i.test(t) && /not be linked to a customer/i.test(t) && !/Unable to load data/.test(t) && !/Loading/i.test(t), 'KPI API 403: an access message is shown (not the generic failure text), no spinner', t.slice(0, 200).replace(/\s+/g, ' '));
  ok(!(await d.page.evaluate(() => [...document.querySelectorAll('button')].some((b) => /^Retry$/.test(b.textContent.trim())))) && !/\b42\b/.test(t), '403 offers no Retry (it cannot succeed) and shows no value');
  ok(d.count(/kpi/) === 1 && d.page.url().endsWith('/dashboard'), 'exactly ONE KPI request, and the dashboard stays open (no redirect, no crash)', String(d.count(/kpi/)) + ' ' + d.page.url());
  await d.ctx.close();
  s = { config: withKpi({ refreshInterval: 2 }), kpi: 'ok' }; d = await open(browser, s); await sleep(1500); t = await d.text();
  const had42 = /\b42\b/.test(t); s.kpi = 'forbidden'; await sleep(4500); t = await d.text();
  ok(had42 && /do not have access/i.test(t) && !/\b42\b/.test(t), 'values first, then a 403 on the scheduled refresh: the old value is replaced by the access message (nothing stale)', t.slice(0, 200).replace(/\s+/g, ' '));
  s.kpi = 'ok'; await sleep(4500); t = await d.text();
  ok(/\b42\b/.test(t) && !/do not have access/i.test(t), 'when the API answers again the next scheduled refresh restores the value and clears the message');
  await d.ctx.close();

  console.log('\n[B] incomplete / invalid KPI configuration: nothing is guessed, no API call, a clear message');
  const W = (id, endpoint, title) => ({ id, type: 'metric', title: title || 'KPI ' + id, gridColumn: 1, dataSource: endpoint === undefined ? {} : { endpoint } });
  const VALUES = { '/dashboard/kpi/total-invoices': { label: 'Total', value: 5, format: 'number' }, '/dashboard/kpi/pending-invoices': { label: 'Pending', value: 7, format: 'number' }, '/dashboard/kpi/total-revenue': { label: 'Revenue', value: 1234, format: 'number' }, '/dashboard/kpi/active-users': { label: 'Active Accounts', value: 3, format: 'number', description: 'Accounts whose status is Active. This is account status, not actual logins or recent activity.' }, '/dashboard/kpi/errors-today': { label: 'Errors Today', value: null, unsupported: true, format: 'number' } };
  const cfg = (...widgets) => ({ role: 'admin', widgets, menuItems: [], permissions: {} });
  const kpiCalls = (d) => d.calls.filter((c) => /\/dashboard\/(kpi|chart|table|tasks|alerts)/.test(c));
  // one KPI configured
  s = { config: cfg(W('one', '/dashboard/kpi/total-invoices', 'Invoices')), kpiValues: VALUES }; d = await open(browser, s); await sleep(2500); t = await d.text();
  ok(/Invoices/.test(t) && /\b5\b/.test(t) && kpiCalls(d).length === 1, 'one KPI configured: its own value (5) is shown, one request', t.slice(0, 140).replace(/\s+/g, ' ') + ' ' + kpiCalls(d)); await d.ctx.close();
  // several KPIs, each with its own endpoint: every card shows ITS value (never another KPI's)
  s = { config: cfg(W('a', '/dashboard/kpi/total-invoices', 'Invoices'), W('b', '/dashboard/kpi/pending-invoices', 'Pending'), W('c', '/dashboard/kpi/total-revenue', 'Revenue')), kpiValues: VALUES }; d = await open(browser, s); await sleep(2800);
  const cards = await d.page.evaluate(() => [...document.querySelectorAll('.widget-panel--metric')].map((c) => c.innerText.replace(/\s+/g, ' ').trim()));
  ok(cards.length === 3 && /Invoices.*\b5\b/.test(cards[0]) && /Pending.*\b7\b/.test(cards[1]) && /Revenue.*1,234/.test(cards[2]) && kpiCalls(d).length === 3, 'several KPIs configured: each card shows its own value (5 / 7 / 1,234), one request each', JSON.stringify(cards)); await d.ctx.close();
  // missing endpoint (also: ids / titles that look like a known KPI must NOT be turned into one)
  s = { config: cfg(W('metric-total-invoices', undefined, 'Total Invoices'), W('n2', undefined, 'Pending Invoices')), kpiValues: VALUES }; d = await open(browser, s); await sleep(3000); t = await d.text();
  ok((t.match(/not configured/gi) || []).length === 2 && kpiCalls(d).length === 0 && !/\b5\b|\b7\b/.test(t.replace(/Total Invoices|Pending Invoices/g, '')), 'missing endpoint: "not configured" is shown, NO KPI API is called, and no other KPI\'s value appears (even for ids/titles that look like a known KPI)', t.slice(0, 200).replace(/\s+/g, ' ') + ' ' + kpiCalls(d)); await d.ctx.close();
  // invalid endpoints
  s = { config: cfg(W('i1', 'kpi/total-invoices'), W('i2', 'https://example.invalid/steal'), W('i3', '/not-dashboard/kpi/x'), W('i4', '   '), W('i5', 42)), kpiValues: VALUES }; d = await open(browser, s); await sleep(3000); t = await d.text();
  ok((t.match(/not configured/gi) || []).length === 5 && kpiCalls(d).length === 0 && d.calls.every((c) => !/example|steal|not-dashboard/.test(c)), 'invalid endpoints (no leading slash, other host, other API, blank, non-string): "not configured", no request at all', JSON.stringify({ n: (t.match(/not configured/gi) || []).length, calls: d.calls })); await d.ctx.close();
  // incomplete widget: no dataSource at all, mixed with a good one (the good one is preserved)
  s = { config: cfg({ id: 'x1', type: 'metric', title: 'No source', gridColumn: 1 }, W('ok', '/dashboard/kpi/total-revenue', 'Revenue')), kpiValues: VALUES }; d = await open(browser, s); await sleep(3000); t = await d.text();
  ok(/not configured/i.test(t) && /Revenue/.test(t) && /1,234/.test(t) && kpiCalls(d).length === 1, 'incomplete widget (no dataSource) next to a configured one: the incomplete one says "not configured", the configured one keeps its value', t.slice(0, 200).replace(/\s+/g, ' ') + ' ' + kpiCalls(d)); await d.ctx.close();
  // a configured endpoint the server rejects: error + retry (not "not configured")
  s = { config: cfg(W('bad', '/dashboard/kpi/does-not-exist', 'Missing API')), kpi: 'error' }; d = await open(browser, s); await sleep(2500); t = await d.text();
  ok(/Unable to load data/.test(t) && !/not configured/i.test(t) && kpiCalls(d).length === 1, 'a valid-looking endpoint that fails: "Unable to load data" + Retry, one request', t.slice(0, 160).replace(/\s+/g, ' ')); await d.ctx.close();

  console.log('\n[U] Active Accounts is a real KPI; Errors Today is still unsupported');
  s = { config: cfg(W('u1', '/dashboard/kpi/active-users', 'Active Accounts'), W('u2', '/api/v1/dashboard/kpi/errors-today', 'Errors Today')), kpiValues: { ...VALUES, '/dashboard/kpi/errors-today': VALUES['/dashboard/kpi/errors-today'] } };
  d = await open(browser, s); await sleep(2800); t = await d.text();
  ok((t.match(/Not available yet/g) || []).length === 1 && /Active Accounts/.test(t) && /\b3\b/.test(t) && !/\b0\b/.test(t.replace(/Active Accounts|Errors Today/g, '')), 'Active Accounts shows its number (3); the still-unsupported Errors Today shows "Not available yet", never 0', t.slice(0, 200).replace(/\s+/g, ' ')); await d.ctx.close();
  s = { config: cfg(W('metric-active-users', undefined, 'Active Accounts'), W('errors-today', undefined, 'Errors Today'), W('third', undefined, 'Another')), kpiValues: VALUES }; d = await open(browser, s); await sleep(2800); t = await d.text();
  ok(kpiCalls(d).length === 0 && (t.match(/not configured/gi) || []).length === 3, 'placeholder KPIs are never auto-assigned to unconfigured widgets (by id, title or position)', kpiCalls(d).join(' ')); await d.ctx.close();

  console.log('\n[P] scheduled refresh and cleanup');
  s = { config: withKpi({ refreshInterval: 2 }), kpi: 'ok' }; d = await open(browser, s);
  await sleep(900); let sawSpinnerAfterFirst = false;
  for (let i = 0; i < 12; i++) { await sleep(500); if (/Loading widget|Loading dashboard/i.test(await d.text())) sawSpinnerAfterFirst = true; }
  const n1 = d.count(/kpi/);
  ok(n1 >= 3 && n1 <= 5, `refreshInterval=2 s over ~7 s makes ${n1} requests (1 + scheduled), not a storm`, String(n1));
  ok(!sawSpinnerAfterFirst, 'a scheduled refresh updates in place: the loading state is not shown again');
  await d.page.evaluate(() => { history.pushState({}, '', '/master'); window.dispatchEvent(new PopStateEvent('popstate')); }); await sleep(800);
  const afterLeave = d.count(/kpi/); await sleep(5000);
  ok(d.count(/kpi/) === afterLeave, 'after leaving the dashboard the refresh timer is cleaned up (no further KPI requests)', `${afterLeave} -> ${d.count(/kpi/)}`);
  await d.ctx.close();

  await browser.close();
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS', e); process.exit(1); });
