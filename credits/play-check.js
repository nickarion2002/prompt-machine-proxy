// Run inside the configured service before allowing a purchase. No credentials or order identifiers in output.
const { readConfig } = require("./config");
const { createPool } = require("./database");
const { auditBalances } = require("./ledger");
const { playConfig, playApi } = require("./play-api");

async function check(env) {
  const config = readConfig(env);
  if (!config || !config.environments.includes("sandbox") || !config.environments.includes("production")) {
    throw new Error("Credits must support both production and sandbox.");
  }
  const play = playConfig({ ...env, CREDITS_PLAY_ENABLED: "true" });
  const pool = createPool(config.database);
  try {
    const { rows: [access] } = await pool.query(`SELECT
      has_table_privilege(current_user, 'play_receipts','SELECT') AND
      has_table_privilege(current_user, 'play_receipts','INSERT') AND
      has_column_privilege(current_user, 'play_receipts','pending_ack','UPDATE') AND
      has_column_privilege(current_user, 'play_sync','lease_until','UPDATE') AS ready`);
    if (!access.ready) throw new Error("Missing database privileges.");
    const audit = await auditBalances(pool);
    console.log("Balances checked:",audit.checked,"inconsistent:",audit.wrong);
    if (audit.wrong) throw new Error("Ledger differs.");
    const { rows: [queue] } = await pool.query(`SELECT count(*) FILTER (WHERE pending_ack IS NOT NULL) AS pending,
      count(*) FILTER (WHERE needs_review) AS review FROM play_receipts`);
    console.log("Acknowledgements pending:",queue.pending,"manual reviews:",queue.review);
    if (Number(queue.review) || Number(queue.pending)) throw new Error("Review queue before launch.");
  } finally { await pool.end(); }
  const now = Date.now();
  await playApi(play).voids(now-3600000,now-60000);
  console.log("Play voids endpoint readable. Purchase verification, acknowledgement and RTDN still require a license test.");
  console.log("Android route enabled:",env.CREDITS_PLAY_ENABLED === "true","Production permitted:",!play.sandboxOnly);
}
if (require.main === module) check(process.env).catch(() => {
  console.error("Play preflight failed. Check settings, grants, migration 005, reconciliation and API access.");
  process.exitCode = 1;
});
module.exports = { check };
