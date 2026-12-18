// npm run credits:migrate                  applies what is missing
// npm run credits:migrate -- --rollback 1  undoes the last migration (deletes its data; back up first)
// npm run credits:migrate -- --check       compares every balance with the sum of its ledger lines
const { createPool, migrate, rollback } = require("./database");
const { auditBalances } = require("./ledger");
const { readConfig } = require("./config");

async function main() {
  const config = readConfig({ ...process.env, CREDITS_ENABLED: "true" });
  const pool = createPool(config.database);
  try {
    const undo = process.argv.indexOf("--rollback");
    if (undo > 0) {
      const name = await rollback(pool, Number(process.argv[undo + 1]));
      console.log(`Rolled back ${name}`);
    } else if (process.argv.includes("--check")) {
      const report = await auditBalances(pool);
      console.log(`Balances checked: ${report.checked}. Different from the ledger or the packs: ${report.wrong}.`
        + ` Open notes for reconciliation: ${report.reconcile}.`);
      if (report.wrong) process.exitCode = 1;
    } else {
      const added = await migrate(pool);
      console.log(added.length ? `Applied ${added.join(", ")}` : "Nothing to apply.");
    }
  } finally {
    await pool.end();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
