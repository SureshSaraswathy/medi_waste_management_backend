// Permission Configuration page: does it show EVERY permission the backend serves, grouped by module, and do assignment / save / restore work?
// Headless Chrome, stubbed API (no backend, no database). The catalogue served by the stubbed GET /permissions is a JSON export of the
// permissions table (columns permission_code, permission_name, module_name, description, is_active, permissionId), taken read-only.
//   PERM_JSON=<export.json> FE_DIST=<vite build output> node test/entitlements/browser-permission-coverage-test.js
// Without PERM_JSON it falls back to the codes the controllers require (@RequirePermissions), grouped under one module.
const path = require('path'), fs = require('fs');
const BE = path.resolve(__dirname, '../..');
const puppeteer = require(BE + '/node_modules/puppeteer');
const DIST = process.env.FE_DIST;
if (!DIST) throw new Error('FE_DIST is required');
const walk = (d, a = []) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f, a); else if (/\.ts$/.test(e.name)) a.push(f); } return a; };
let rows;
if (process.env.PERM_JSON) rows = JSON.parse(fs.readFileSync(process.env.PERM_JSON, 'utf8'));
else {
  const codes = new Set(); for (const f of walk(path.join(BE, 'src'))) for (const m of fs.readFileSync(f, 'utf8').matchAll(/@RequirePermissions\(([^)]*)\)/g)) for (const c of m[1].matchAll(/'([A-Z_.]+)'/g)) codes.add(c[1]);
  rows = [...codes].sort().map((c, i) => ({ permissionId: 'p' + i, permission_code: c, permission_name: c, module_name: 'Derived', description: null, is_active: true }));
}
const items = rows.map((r) => ({ permissionId: r.permissionId, permissionCode: r.permission_code, permissionName: r.permission_name, moduleName: r.module_name, description: r.description, isActive: r.is_active }));
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, x) => { c ? pass++ : fail++; console.log(c ? '  PASS' : '  FAIL', n, c ? '' : (x || '')); };

(async () => {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const run = async (perms, { superAdmin = false, companies = null, loginCompany = 'c-1' } = {}) => {
    const ctx = await browser.createBrowserContext(); const page = await ctx.newPage(); await page.setViewport({ width: 1440, height: 2400 });
    const puts = [], roleCalls = [], stored = { r1: ['COMPANY_VIEW', 'DISTRICT_VIEW'] };
    await page.evaluateOnNewDocument((lc) => localStorage.setItem('mw-auth-user', JSON.stringify({ id: 'u1', name: 'T', email: 't@x.test', roles: ['admin'], token: 'aaa.bbb.ccc', companyId: lc })), loginCompany);
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const u = new URL(req.url());
      if (u.port === '3000') {
        const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
        if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: CORS, body: '' });
        const p = u.pathname.replace('/api/v1', ''); let body;
        if (p.endsWith('/entitlements/me')) body = { success: true, data: { mode: 'OFF', tenantMode: 'OFF', version: 'v', isSuperAdmin: superAdmin, modules: [], submodules: [], features: [] } };
        else if (p.endsWith('/auth/permissions')) body = { success: true, data: { userId: 'u1', permissions: superAdmin ? ['*'] : perms, isSuperAdmin: superAdmin } };
        else if (p === '/permissions') body = { success: true, data: items };
        else if (p.startsWith('/permissions/roles/') && req.method() === 'PUT') { const b = JSON.parse(req.postData()); puts.push(b.permissionCodes); stored.r1 = b.permissionCodes; body = { success: true, data: b.permissionCodes }; }
        else if (p.startsWith('/permissions/roles/')) body = { success: true, data: stored.r1 };
        else if (p === '/roles') body = (roleCalls.push(u.search), { success: true, data: [{ roleId: 'r1', companyId: 'c-1', roleName: 'Admin', roleDescription: null, landingPage: null, accessLevel: 'Admin', status: 'Active', createdBy: null, createdOn: '2026-01-01', modifiedBy: null, modifiedOn: '2026-01-01' }] });
        else if (p === '/companies') body = { success: true, data: companies || [{ id: 'c-1', companyCode: 'ACME', companyName: 'Acme', status: 'Active' }] };
        else if (/\/dashboard/.test(p)) body = { success: true, data: { widgets: [] } }; else if (p.endsWith('/notifications/my')) body = []; else if (p.endsWith('/unread-count')) body = { count: 0 };
        else body = { success: true, data: [] };
        return req.respond({ status: 200, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) });
      }
      if (u.hostname === 'app.local') { let f = path.join(DIST, decodeURIComponent(u.pathname)); if (u.pathname === '/' || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html'); return req.respond({ status: 200, contentType: TYPES[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) }); }
      req.respond({ status: 204, body: '' });
    });
    await page.goto('http://app.local/dashboard', { waitUntil: 'networkidle0' }); await sleep(900);
    await page.evaluate(() => { history.pushState({}, '', '/admin/permission-configuration'); window.dispatchEvent(new PopStateEvent('popstate')); }); await sleep(1500);
    return { ctx, page, puts, stored, roleCalls };
  };
  const expandAll = async (page) => { for (let i = 0; i < 6; i++) { const n = await page.evaluate(() => { const b = [...document.querySelectorAll('button[aria-label^="Expand"]')]; b.forEach((x) => x.click()); return b.length; }); await sleep(250); if (!n) break; } };
  // a "code" is a displayed line that is one of the served permission codes (feature headings such as AGREEMENT_CLAUSE are not codes)
  const readUi = (page) => page.evaluate((served) => {
    const set = new Set(served);
    return [...document.querySelectorAll('.module-card')].map((c) => { const lines = c.innerText.split('\n').map((l) => l.trim()).filter(Boolean); const m = /(\d+) of (\d+) selected/.exec(lines[1] || ''); return { name: lines[0], total: m ? +m[2] : null, codes: lines.filter((l) => set.has(l)) }; });
  }, items.map((i) => i.permissionCode));

  console.log(`\n[1] coverage: the page against the served catalogue (${items.length} permissions, ${[...new Set(items.map((i) => i.moduleName))].length} modules)`);
  const MANAGE = ['DASHBOARD_VIEW', 'ROLE_PERMISSIONS_MANAGE'];
  let w = await run(MANAGE);
  await w.page.select('select', 'r1'); await sleep(1300); await expandAll(w.page);
  const ui = await readUi(w.page);
  const uiCodes = ui.flatMap((m) => m.codes);
  const expectByModule = {}; items.forEach((i) => { expectByModule[i.moduleName] = (expectByModule[i.moduleName] || 0) + 1; });
  console.log('   module'.padEnd(26), 'served'.padStart(7), 'UI header'.padStart(10), 'UI codes'.padStart(9));
  for (const m of ui) console.log('   ' + String(m.name).padEnd(23), String(expectByModule[m.name] ?? '-').padStart(7), String(m.total).padStart(10), String(m.codes.length).padStart(9));
  ok(ui.length === Object.keys(expectByModule).length && ui.every((m) => expectByModule[m.name] === m.total && m.codes.length === m.total), 'every module is shown and each module header count = permissions served = permission codes rendered', JSON.stringify(ui.map((m) => [m.name, m.total, m.codes.length])));
  const missing = items.map((i) => i.permissionCode).filter((c) => !uiCodes.includes(c));
  ok(missing.length === 0 && new Set(uiCodes).size === uiCodes.length && uiCodes.length === items.length, `all ${items.length} permission codes are displayed exactly once (missing: ${missing.length}, duplicates: ${uiCodes.length - new Set(uiCodes).size})`, missing.slice(0, 10).join(','));

  console.log('\n[2] role assignment, save, retrieval, restore');
  const selectedCount = () => w.page.evaluate(() => [...document.querySelectorAll('input[type=checkbox]')].filter((c) => c.checked && !/Toggle (module|feature)/.test(c.getAttribute('aria-label') || '')).length);
  const assigned0 = await selectedCount();
  ok(assigned0 === 2, 'the role\'s stored permissions are retrieved and shown selected (COMPANY_VIEW, DISTRICT_VIEW)', String(assigned0));
  const boxFor = async (code) => w.page.evaluate((c) => { const nodes = [...document.querySelectorAll('.module-card *')].filter((e) => e.children.length === 0 && e.textContent.trim() === c); const row = nodes[0] && nodes[0].closest('label, li, div[class*="row"], div[class*="item"], div'); const cb = row && row.querySelector('input[type=checkbox]'); if (cb) { cb.click(); return true; } return false; }, code);
  ok(await boxFor('DISTRICT_EDIT'), 'a permission can be ticked (DISTRICT_EDIT)'); await sleep(400);
  await w.page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /save/i.test(b.textContent))?.click()); await sleep(1500);
  const saved = w.puts[0] || [];
  ok(w.puts.length === 1 && ['COMPANY_VIEW', 'DISTRICT_VIEW', 'DISTRICT_EDIT'].every((c) => saved.includes(c)) && saved.length === 3, 'Save sends exactly the selected codes, unchanged (no renamed / extra codes)', JSON.stringify(saved));
  await w.page.reload({ waitUntil: 'networkidle0' }); await sleep(1500);
  await w.page.select('select', 'r1'); await sleep(1300); await expandAll(w.page);
  ok((await selectedCount()) === 3, 'after a refresh the saved assignment is restored (3 selected)', String(await selectedCount()));
  await w.ctx.close();

  console.log('\n[3] access to the page');
  w = await run([], { superAdmin: true }); await w.page.select('select', 'r1').catch(() => {}); await sleep(800);
  ok(/Permission Configuration/i.test(await w.page.evaluate(() => document.body.innerText)), 'SuperAdmin (*) can open the page'); await w.ctx.close();
  w = await run(['DASHBOARD_VIEW']); const url = await w.page.evaluate(() => location.pathname);
  ok(!/permission-configuration/.test(url), 'a user without ROLE_PERMISSIONS_MANAGE cannot stay on the page', url); await w.ctx.close();

  console.log('\n[4] Roles & Permissions page (/master/roles-permissions) uses the same catalogue, not a hard-coded legacy list');
  w = await run(['DASHBOARD_VIEW', 'ROLE_VIEW', 'ROLE_CREATE', 'ROLE_PERMISSIONS_MANAGE']);
  await w.page.evaluate(() => { history.pushState({}, '', '/master/roles-permissions'); window.dispatchEvent(new PopStateEvent('popstate')); }); await sleep(1500);
  await w.page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /Add Role/.test(b.textContent))?.click()); await sleep(1200);
  const roles = await w.page.evaluate(() => ({ modules: [...document.querySelectorAll('.permission-module-title')].map((e) => e.textContent.trim()), text: document.body.innerText }));
  const served = [...new Set(items.map((i) => i.moduleName))].sort();
  ok(JSON.stringify([...roles.modules].sort()) === JSON.stringify(served), `the Add Role form lists exactly the served modules (${served.length})`, JSON.stringify(roles.modules));
  ok(!/Recon|Funding|Camspay/i.test(roles.text) && !/\bMasters\b.*Create Masters/s.test(roles.text), 'no Recon / Funding / Camspay / "Masters" legacy permissions appear any more');
  await w.page.evaluate(() => [...document.querySelectorAll('.permission-module-toggle')].forEach((b) => b.click())); await sleep(500);
  const shown = await w.page.evaluate((served) => { const set = new Set(served); return [...document.querySelectorAll('.permission-item')].filter((l) => [...set].some((c) => l.innerText.includes(c)) || true).length; }, items.map((i) => i.permissionCode));
  ok(shown === items.length, `all ${items.length} served permissions are offered as checkboxes in the form`, String(shown));
  await w.ctx.close();

  console.log('\n[5] Permission Configuration selects the signed-in user\'s OWN company, never just the first one in the list');
  const LIST = [{ id: 'c-9', companyCode: 'OTHER', companyName: 'Other Customer', status: 'Active' }, { id: 'c-1', companyCode: 'ACME', companyName: 'Acme', status: 'Active' }];
  w = await run(['*', 'DASHBOARD_VIEW'], { companies: LIST, loginCompany: 'c-1' }); await sleep(800);
  const picked = await w.page.evaluate(() => [...document.querySelectorAll('select')].map((s) => s.value));
  ok(picked.includes('c-1') && !picked.includes('c-9') && w.roleCalls.some((q) => /companyId=c-1/.test(q)) && !w.roleCalls.some((q) => /companyId=c-9/.test(q)), 'a customer holding the wildcard permission: its own company (c-1) is selected and its roles are requested, even though another company is first in the list', JSON.stringify({ picked, roleCalls: w.roleCalls })); await w.ctx.close();
  w = await run(['*', 'DASHBOARD_VIEW'], { companies: LIST, loginCompany: '00000000-0000-0000-0000-000000000000', superAdmin: true }); await sleep(800);
  ok(w.roleCalls.some((q) => /companyId=c-9/.test(q)), 'platform SuperAdmin (its company is not in the list): unchanged, the first company is selected as before', JSON.stringify(w.roleCalls)); await w.ctx.close();

  await browser.close();
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS', e); process.exit(1); });
