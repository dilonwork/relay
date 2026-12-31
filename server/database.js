// quiet: dotenv's tip lines are not JSON and would break the
// one-JSON-object-per-line log contract (ticket a61209b4).
require('dotenv').config({ quiet: true });
process.env.TZ = process.env.TZ || 'America/Phoenix';
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { createLogger, errorFields } = require('./logger');

const log = createLogger('database');

const pool = new Pool({
  host: process.env.DB_HOST,
  user: process.env.DB_ACCOUNT,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'relay',
  port: 5432,
  // Visible in pg_stat_activity so Relay's connections are
  // identifiable next to the other services sharing the cluster
  // (ticket a61209b4).
  application_name: 'relay-api',
});

const MIGRATIONS_DIR = path.join(__dirname, '..', 'db', 'migrations');

// Run the SQL migrations in order. Idempotent: every migration uses
// CREATE TABLE IF NOT EXISTS / CREATE OR REPLACE / DROP ... IF EXISTS,
// so startup is safe to repeat.
const initDb = async () => {
  try {
    const files = fs.readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      await pool.query(sql);
    }
    log.info('database tables initialized');
  } catch (err) {
    log.error('database initialization failed', errorFields(err));
  }
};

initDb();

// Run fn inside one transaction on a single client, so a status change and
// its audit row commit (or roll back) together (design doc ch. 7).
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool,
  withTransaction,
  initDb,
};
