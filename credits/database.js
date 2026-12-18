const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const { Pool } = require("pg");

function createPool({ connectionString, ssl = false, max = 10 }) {
  const pool = new Pool({
    connectionString, max,
    ssl: ssl ? { rejectUnauthorized: true } : undefined,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 8_000,
    // A request that dies mid-transaction must not keep an account's balance locked.
    idle_in_transaction_session_timeout: 10_000,
  });
  // An idle connection lost (database restart) is replaced by the pool; without a listener it ends the process.
  pool.on("error", () => console.warn("[credits] an idle database connection was lost"));
  return pool;
}

/// Runs `work(client)` in one transaction: all of it is saved, or none.
async function transaction(pool, work) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(failure => { broken = failure; });
    throw error;
  } finally {
    client.release(broken);
  }
}

const folder = join(__dirname, "migrations");
const MIGRATION_LOCK = 7_061_216;

function migrationFiles() {
  return readdirSync(folder).filter(name => /^\d{3}_.+\.sql$/.test(name)).sort().map(name => {
    const sql = readFileSync(join(folder, name), "utf8");
    return { version: Number(name.slice(0, 3)), name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
  });
}

async function appliedMigrations(client) {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version integer PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  return (await client.query("SELECT version, name, checksum FROM schema_migrations ORDER BY version")).rows;
}

/// Applies the migrations not applied yet, in order, in one transaction. A migration changed after it was applied
/// stops everything. Returns the names applied now.
async function migrate(pool) {
  return transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
    const applied = new Map((await appliedMigrations(client)).map(row => [row.version, row]));
    const added = [];
    for (const file of migrationFiles()) {
      const before = applied.get(file.version);
      if (before) {
        if (before.checksum !== file.checksum) throw new Error(`Migration ${file.name} was changed after it was applied.`);
        continue;
      }
      await client.query(file.sql);
      await client.query("INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)", [file.version, file.name, file.checksum]);
      added.push(file.name);
    }
    return added;
  });
}

/// Undoes one migration, only if it is the last one applied.
async function rollback(pool, version) {
  return transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
    const last = (await appliedMigrations(client)).at(-1);
    if (!last || last.version !== version) throw new Error(`Migration ${version} is not the last one applied.`);
    await client.query(readFileSync(join(__dirname, "rollback", last.name), "utf8"));
    await client.query("DELETE FROM schema_migrations WHERE version = $1", [version]);
    return last.name;
  });
}

module.exports = { createPool, transaction, migrate, rollback };
