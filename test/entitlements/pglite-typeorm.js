/* Test-only helper: a TypeORM DataSource that runs on an in-memory PGlite (real PostgreSQL 16 engine, WASM) instead of a server.
 * TypeORM's postgres driver accepts a replacement for the `pg` module (`driver` option); this shim implements the small part of the
 * node-pg API that driver uses (Pool.connect / client.query(sql, params, cb) / release / end) on top of PGlite.
 * Nothing here connects to a database server. PGlite is test-only (not a project dependency): set PGLITE to its package folder or
 * expose it with NODE_PATH. Used by test-sql-pglite.js. */
const { PGlite } = require(process.env.PGLITE || '@electric-sql/pglite');

function shimFor(db) {
  const run = async (sql, params) => {
    const res = await db.query(sql, params && params.length ? params : undefined);
    const command = (/^\s*(\w+)/.exec(sql) || [])[1] ? /^\s*(\w+)/.exec(sql)[1].toUpperCase() : '';
    const rowCount = res.affectedRows != null && ['INSERT', 'UPDATE', 'DELETE'].includes(command) ? res.affectedRows : res.rows.length;
    return { rows: res.rows, rowCount, command, fields: res.fields || [] };
  };
  // PGlite serialises queries itself; BEGIN / COMMIT are plain statements on the single connection
  const client = {
    query(sql, params, cb) {
      if (typeof params === 'function') { cb = params; params = undefined; }
      const p = run(typeof sql === 'string' ? sql : sql.text, params);
      if (cb) { p.then((r) => cb(null, r), (e) => cb(e)); return undefined; }
      return p;
    },
    release() {}, on() {}, removeListener() {},
  };
  class Pool {
    constructor() {}
    on() {}
    connect(cb) { if (cb) { cb(null, client, () => {}); return undefined; } return Promise.resolve(client); }
    query(sql, params, cb) { return client.query(sql, params, cb); }
    end(cb) { if (cb) cb(); return Promise.resolve(); }
  }
  return { Pool, Client: Pool, types: { setTypeParser() {}, builtins: {} } };
}

/** entities: array of entity classes of ONE logical database. Returns { ds, db } (ds initialised, schema created from the entities). */
async function createDataSource(name, entities) {
  const { DataSource } = require('typeorm');
  const db = new PGlite();
  const ds = new DataSource({ type: 'postgres', name, driver: shimFor(db), entities, synchronize: true, logging: false, uuidExtension: 'pgcrypto' });
  await ds.initialize();
  return { ds, db };
}

module.exports = { createDataSource, shimFor };
