// The proxy with account credits, simulated providers and a simulated AI, for local demonstrations:
//   node credits-simulation/server.js --port 8787 --data /path/to/folder
// Two simulators on this Mac use it at http://127.0.0.1:8787. Nothing here can run on a deployed server (guard.js).
const { assertLocalOnly } = require("./guard");
assertLocalOnly();

const express = require("express");
const { randomUUID } = require("node:crypto");
const { mkdirSync } = require("node:fs");
const { startDatabase } = require("./database");
const { createSimulation } = require("./providers");
const { createFakeAI } = require("./fake-ai");
const { createCredits } = require("../credits");
const { migrate } = require("../credits/database");
const { auditBalances } = require("../credits/ledger");
const { PACKS } = require("../credits/config");

const argument = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
};

async function start({ port = Number(argument("port", 8787)), folder = argument("data"), databaseURL = argument("database") } = {}) {
  if (folder) mkdirSync(folder, { recursive: true });
  const database = databaseURL ? { url: databaseURL, stop() {} } : await startDatabase({ folder });
  assertLocalOnly({ databaseURL: database.url });
  // The server's clock can be moved on (`/simulation/clock`), never the phones'.
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const simulation = createSimulation({ now });
  const ai = createFakeAI();

  const proxyFetch = global.fetch;
  global.fetch = (url, init) => (String(url).startsWith("http://127.0.0.1") ? proxyFetch(url, init) : ai.fetch(url, init));
  process.env.OPENROUTER_API_KEY = "simulation";
  process.env.RATE_LIMIT_MAX = "100000";

  const { app: proxy, isLyrics, mountGeneration } = require("../server");
  const credits = createCredits({ now, isLyrics, revokeApple: simulation.apple.revoke,
    config: { deletionGraceMs: Number(argument("grace-seconds", 0)) * 1000, database: { connectionString: database.url }, environments: ["simulation"], packs: PACKS,
      reservationMs: Number(argument("reservation-seconds", 1800)) * 1000, sessionMs: 180 * 86_400_000, challengeMs: 600_000 },
    providers: simulation.providers, appStore: simulation.appStore(),
    // One Mac plays many phones here: the limit of sign-ins per address has its own test (test/credits.test.js).
    clientIp: () => randomUUID() });
  await migrate(credits.pool);

  // What goes wrong on purpose: { "path": the end of the route, "mode": "lose" (the work is done, its answer is cut
  // off), "refuse" (503 before anything is done), "hold" (answered after `ms`) or "answer" (`status` and `body`, with
  // nothing done), "times": how often }.
  let faults = [];
  const seen = [];
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use("/v1", (req, res, next) => {
    const route = `${req.method} ${req.path.replace(/[0-9a-f-]{36}/i, ":id")}`;
    const fault = faults.find(f => f.times > 0 && route.endsWith(f.path));
    seen.push({ route, at: new Date().toISOString(), fault: fault?.mode });
    if (!fault) return next();
    fault.times -= 1;
    if (fault.mode === "refuse") return res.status(503).json({ error: "credits_unavailable" });
    if (fault.mode === "answer") return res.status(fault.status).json(fault.body);
    if (fault.mode === "hold") return setTimeout(next, fault.ms || 5000);
    res.json = () => { res.socket.destroy(); return res; };
    return next();
  });
  mountGeneration(app, credits.generationGate);
  app.use("/v1", credits.router);

  const play = express.Router();
  play.post("/identity-token", (req, res) => {
    const { provider, person, nonceHash } = req.body;
    res.json({ identityToken: simulation.identityToken({ provider, subject: `simulated-${person}`, nonceHash }) });
  });
  play.post("/authorization-code", (req, res) => res.json({ authorizationCode: simulation.apple.code(`simulated-${req.body.person}`) }));
  play.post("/apple", (req, res) => { simulation.apple.down = req.body.down === true; res.json({ down: simulation.apple.down }); });
  play.post("/clock", async (req, res) => {
    ahead = Number(req.body.hours || 0) * 3_600_000;
    await credits.ledger.finishDeletions();
    res.json({ now: new Date(now()).toISOString() });
  });
  play.post("/purchase", (req, res) => {
    const purchase = simulation.purchase(req.body);
    res.json({ purchase, signedTransaction: simulation.signStoreData(purchase) });
  });
  play.post("/notification", async (req, res) => {
    const answer = await proxyFetch(`http://127.0.0.1:${port}/v1/app-store/notifications`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signedPayload: simulation.notification(req.body) }) });
    res.status(answer.status).json(await answer.json());
  });
  play.post("/faults", (req, res) => { faults = req.body.faults || []; res.json({ faults }); });
  // What a session is now, read in the database without using it: asking for a balance with it would be its first use.
  // Asked by the local gate with the hash of a token it holds; the token itself does not leave the gate.
  play.post("/session", async (req, res) => {
    const hash = /^[0-9a-f]{64}$/.test(req.body?.hash || "") ? Buffer.from(req.body.hash, "hex") : undefined;
    const state = hash && await credits.ledger.sessionState(hash);
    if (!state) return res.status(404).json({ error: "no_such_session" });
    res.json(state);
  });
  play.post("/ai", (req, res) => { ai.slowDown(req.body.delayMs || 0); res.json({ ok: true }); });
  play.get("/state", async (req, res) => {
    const { rows } = await credits.pool.query(`SELECT i.provider, i.subject, b.environment, b.balance, b.reserved,
        (SELECT count(*)::int FROM operations o WHERE o.account_id = b.account_id AND o.state = 'confirmed' AND o.source = 'credit') AS used,
        (SELECT count(*)::int FROM operations o WHERE o.account_id = b.account_id AND o.state = 'confirmed' AND o.source = 'free') AS free,
        (SELECT count(*)::int FROM store_transactions t WHERE t.account_id = b.account_id) AS purchases
      FROM credit_balances b JOIN account_identities i USING (account_id) ORDER BY i.subject`);
    const { rows: deleted } = await credits.pool.query(`SELECT d.requested_at, d.due_at, d.completed_at, d.provider_access, COALESCE(b.balance, 0) AS balance,
        (SELECT count(*)::int FROM account_identities i WHERE i.account_id = d.account_id) AS identities,
        (SELECT count(*)::int FROM sessions s WHERE s.account_id = d.account_id AND s.revoked_at IS NULL) AS sessions
      FROM account_deletions d LEFT JOIN credit_balances b USING (account_id) ORDER BY d.requested_at`);
    res.json({ now: new Date(now()).toISOString(), accounts: rows, deleted, appleRevoked: simulation.apple.revoked, ai: ai.counts, audit: await auditBalances(credits.pool), requests: seen.slice(-Number(req.query.last || 20)) });
  });
  app.use("/simulation", play);
  app.use(proxy);

  const http = await new Promise((resolve, reject) => { const s = app.listen(port, "127.0.0.1", () => resolve(s)); s.on("error", reject); });
  console.log(`Simulation on http://127.0.0.1:${port}, database ${database.url}`);
  const stop = async () => {
    http.close(); http.closeAllConnections();
    await credits.close();
    database.stop();
  };
  return { stop, ai, http };
}

if (require.main === module) {
  start().then(({ stop }) => {
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => stop().finally(() => process.exit(0)));
  }, error => { console.error(error.message); process.exit(1); });
}

module.exports = { start };
