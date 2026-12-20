// Account credits must change nothing for the apps already published, and simulated evidence must be impossible on a
// deployed server. No database is needed here.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { readConfig } = require("../credits/config");
const { createCreditsFromEnvironment } = require("../credits");
const { createChainVerifier, appleRoot } = require("../credits/app-store");
const { createSimulation, makeChain } = require("../credits-simulation/providers");

const root = join(__dirname, "..");
const on = { CREDITS_ENABLED: "true", CREDITS_DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", CREDITS_DELETION_GRACE_DAYS: "0" };

/// What a server started with `env` answers, and which files it loaded.
function probe(env, path = "/v1/credits") {
  const script = `
    const { app } = require("./server");
    const s = app.listen(0, "127.0.0.1", async () => {
      const at = "http://127.0.0.1:" + s.address().port;
      const a = await fetch(at + ${JSON.stringify(path)}), health = await fetch(at + "/");
      console.log(JSON.stringify({ status: a.status, body: (await a.text()).slice(0, 200), health: health.status,
        files: Object.keys(require.cache).filter(f => !f.includes("node_modules")).map(f => f.slice(process.cwd().length + 1).split(require("node:path").sep).join("/")),
        pg: Object.keys(require.cache).some(f => f.includes("node_modules/pg/")) }));
      process.exit(0);
    });`;
  const clean = { PATH: process.env.PATH, HOME: process.env.HOME };
  return JSON.parse(execFileSync(process.execPath, ["-e", script], { cwd: root, env: { ...clean, ...env }, stdio: ["ignore", "pipe", "ignore"] }).toString().trim().split("\n").at(-1));
}

test("off by default: the new paths do not exist and none of their code or the database driver is loaded", () => {
  const off = probe({});
  assert.equal(off.status, 404);
  assert.equal(off.health, 200);
  assert.deepEqual(off.files.filter(f => f.startsWith("credits")), []);
  assert.equal(off.pg, false);
  assert.equal(probe({}, "/v1/generate").status, 404);
});

test("a wrong setting stops only the account API, not the server the published apps use", () => {
  for (const env of [{ CREDITS_ENABLED: "true" }, { ...on, CREDITS_STORE_ENVIRONMENTS: "simulation" }, { ...on, CREDITS_RESERVATION_MINUTES: "soon" },
    { ...on, CREDITS_DELETION_GRACE_DAYS: "" }, { ...on, CREDITS_APPLE_KEY_ID: "ONLYTHIS" }]) {
    const answer = probe(env);
    assert.deepEqual([answer.status, answer.health], [503, 200]);
  }
});

test("with the account API on, nothing of the simulation is loaded and no session exists without a sign-in", () => {
  const answer = probe({ ...on, CREDITS_SIMULATION: "true", CREDITS_STORE_ENVIRONMENTS: "production,sandbox" });
  assert.ok(answer.files.some(f => f.startsWith("credits/")));
  assert.deepEqual(answer.files.filter(f => f.includes("simulation")), []);
  assert.equal(answer.status, 401);
  // No file of the deployed server mentions the simulation folder.
  const deployed = [...readdirSync(root).filter(f => f.endsWith(".js")), ...readdirSync(join(root, "credits")).filter(f => f.endsWith(".js")).map(f => join("credits", f))];
  for (const file of deployed) assert.ok(!/credits-simulation|require\([^"']/.test(readFileSync(join(root, file), "utf8")), file);
});

test("only the real stores can be configured", () => {
  assert.equal(readConfig({}), null);
  assert.equal(createCreditsFromEnvironment({ env: {} }), null);
  for (const value of ["simulation", "production,simulation", "Xcode", ","]) {
    assert.throws(() => readConfig({ ...on, CREDITS_STORE_ENVIRONMENTS: value }), /production and sandbox/);
  }
  assert.deepEqual(readConfig(on).environments, ["production"]);
  // How long a deletion waits is nobody's default.
  assert.throws(() => readConfig({ ...on, CREDITS_DELETION_GRACE_DAYS: undefined }), /CREDITS_DELETION_GRACE_DAYS is required/);
  assert.equal(readConfig({ ...on, CREDITS_DELETION_GRACE_DAYS: "7" }).deletionGraceMs, 7 * 86_400_000);
});

test("the simulation refuses to start on a deployed server or against a remote database", () => {
  for (const env of [{ NODE_ENV: "production" }, { RENDER: "true" }, { RENDER_SERVICE_ID: "srv-1" }, { CREDITS_ENABLED: "true" }]) {
    const run = spawnSync(process.execPath, ["credits-simulation/server.js"], { cwd: root, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, timeout: 20_000 });
    assert.notEqual(run.status, 0, JSON.stringify(env));
    assert.match(run.stderr.toString(), /cannot run on a deployed server/);
  }
  const { assertLocalOnly } = require("../credits-simulation/guard");
  assert.throws(() => assertLocalOnly({ env: {}, databaseURL: "postgres://u@db.example.com/x" }), /only a database on this computer/);
});

test("the real App Store check refuses simulated data and data signed by any other root", () => {
  const simulation = createSimulation();
  const purchase = simulation.purchase({ productId: "com.promptmaschine.generations.10", environment: "Production" });
  const real = createChainVerifier(appleRoot());
  assert.throws(() => real(simulation.signStoreData(purchase)), { code: "invalid_transaction" });
  // Apple's real root certificate put at the end of another chain.
  const mine = makeChain();
  const x5c = [mine.x5c[0], mine.x5c[1], appleRoot().raw.toString("base64")];
  assert.throws(() => real(simulation.signStoreData(purchase, { by: { key: mine.key, x5c } })), { code: "invalid_transaction" });
});
