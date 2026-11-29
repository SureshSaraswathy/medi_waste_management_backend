/* Synthetic, self-contained replacement for replica.js#loadReal(): builds the in-memory PostgreSQL (PGlite) master tables the
 * entitlement migrations read (companies, roles, users, permissions, role_permissions) from FICTIONAL rows written in this file.
 * It never connects to any database, never reads a .env file and never uses localhost:5432.
 *   const { loadReal, build, adapt } = require('<backend>/test/entitlements/synthetic-replica');
 * PGlite is test-only and is not a project dependency: install it in a scratch folder and expose it with NODE_PATH, or point
 * PGLITE at the package folder. */
const { PGlite } = require(process.env.PGLITE || '@electric-sql/pglite');

const id = (prefix, n) => `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = '2026-01-01T00:00:00.000Z';

const COMPANIES = [
  { company_id: id('a', 1), company_code: 'ALPHA', company_name: 'Alpha Medical Waste Pvt Ltd', status: 'Active', is_deleted: false, created_on: NOW },
  { company_id: id('b', 1), company_code: 'BETA', company_name: 'Beta Bio Waste Pvt Ltd', status: 'Active', is_deleted: false, created_on: NOW },
  { company_id: id('c', 1), company_code: 'GAMMA', company_name: 'Gamma Clinical Services', status: 'Active', is_deleted: false, created_on: NOW },
  { company_id: id('d', 1), company_code: 'DELTA', company_name: 'Delta (deleted)', status: 'Inactive', is_deleted: true, created_on: NOW },
];
const ROLES = COMPANIES.slice(0, 3).flatMap((c, i) => [1, 2].map((n) => ({ role_id: id('e', i * 10 + n), company_id: c.company_id, role_name: `${c.company_code} role ${n}`, is_deleted: false })));
const USERS = COMPANIES.slice(0, 3).flatMap((c, i) => [1, 2].map((n) => ({ user_id: id('f', i * 10 + n), company_id: c.company_id, user_name: `${c.company_code.toLowerCase()}user${n}`, status: 'Active', is_deleted: false })));
const PERMISSIONS = ['INVOICE_VIEW', 'INVOICE_CREATE', 'COMPANY_VIEW', 'COMPANY_EDIT', 'USER_VIEW', 'USER_CREATE', 'REPORT_VIEW', 'HCF_VIEW'].map((code, n) => (
  { permissionId: id('1', n + 1), permission_code: code, permission_name: code.replace(/_/g, ' '), module_name: 'Synthetic', description: `Synthetic ${code}`, is_active: true }));

const col = (name, type, notnull = false) => ({ name, type, notnull });
const SYNTH = {
  companies: { cols: [col('company_id', 'uuid', true), col('company_code', 'character varying(50)'), col('company_name', 'character varying(255)'), col('status', 'character varying(20)'), col('is_deleted', 'boolean', true), col('created_on', 'timestamp without time zone')], pk: ['company_id'], rows: COMPANIES },
  roles: { cols: [col('role_id', 'uuid', true), col('company_id', 'uuid'), col('role_name', 'character varying(100)'), col('is_deleted', 'boolean')], pk: ['role_id'], rows: ROLES },
  users: { cols: [col('user_id', 'uuid', true), col('company_id', 'uuid'), col('user_name', 'character varying(100)'), col('status', 'character varying(20)'), col('is_deleted', 'boolean')], pk: ['user_id'], rows: USERS },
  permissions: { cols: [col('permissionId', 'uuid', true), col('permission_code', 'character varying(100)', true), col('permission_name', 'character varying(150)'), col('module_name', 'character varying(100)'), col('description', 'text'), col('is_active', 'boolean')], pk: ['permissionId'], rows: PERMISSIONS },
  role_permissions: { cols: [col('rolePermissionId', 'uuid', true), col('role_id', 'uuid'), col('permission_id', 'uuid'), col('created_on', 'timestamp without time zone')], pk: ['rolePermissionId'], rows: [] },
};
const TABLES = Object.keys(SYNTH);

/** Same shape as replica.js#loadReal(): { table: { cols, pk, rows } } - here from the fictional rows above. */
async function loadReal() {
  return JSON.parse(JSON.stringify(SYNTH));
}

async function build(real, { extraRoleLinks = true } = {}) {
  const db = new PGlite();
  for (const t of TABLES) {
    const d = real[t];
    const defs = d.cols.map((c) => `"${c.name}" ${c.type}${d.pk.includes(c.name) ? ' PRIMARY KEY' : ''}`);
    await db.exec(`CREATE TABLE ${t} (${defs.join(', ')})`);
    if (d.rows.length) await db.query(`INSERT INTO ${t} SELECT * FROM json_populate_recordset(null::${t}, $1::json)`, [JSON.stringify(d.rows)]);
  }
  // existing role -> permission links, so "role permissions are left unchanged" is a real check
  if (extraRoleLinks && real.role_permissions.rows.length === 0) {
    await db.exec(`INSERT INTO role_permissions ("rolePermissionId", role_id, permission_id, created_on)
                   SELECT gen_random_uuid(), r.role_id, p."permissionId", now() FROM (SELECT role_id FROM roles LIMIT 3) r CROSS JOIN (SELECT "permissionId" FROM permissions LIMIT 6) p`);
  }
  return db;
}

// adapter so scripts written for node-pg can drive PGlite (identical to replica.js#adapt)
const adapt = (db) => ({
  async query(text, params) {
    if (params) {
      let t = text;
      const ps = params.map((p, i) => { if (Array.isArray(p)) { t = t.replace(`$${i + 1}`, `$${i + 1}::text[]`); return '{' + p.map((x) => `"${String(x).replace(/"/g, '\\"')}"`).join(',') + '}'; } return p; });
      return db.query(t, ps);
    }
    const r = await db.exec(text); return r[r.length - 1] || { rows: [] };
  },
});

module.exports = { loadReal, build, adapt, SYNTHETIC: true };
