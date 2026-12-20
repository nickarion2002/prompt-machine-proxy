// A session nobody uses ends a day after it was given. The clock is the server's and stands still unless a test moves it,
// so "at 24 hours" is exactly 24 hours. Whether a session is valid is read in the database (`sessionState`), which does
// not use it: asking for a balance with it would be its first use.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const express = require("express");
const { createCredits } = require("../credits");
const { createPool, migrate, rollback } = require("../credits/database");
const { auditBalances } = require("../credits/ledger");
const { sha256Hex } = require("../credits/jws");
const { PACKS } = require("../credits/config");
const { startDatabase, hasPostgres } = require("../credits-simulation/database");
const { createSimulation } = require("../credits-simulation/providers");

process.env.OPENROUTER_API_KEY = "test";
process.env.RATE_LIMIT_MAX = "100000";
const { app: proxy, isLyrics, mountGeneration } = require("../server");

const THREE = "com.promptmaschine.generations.3";
const MS = 1, HOUR = 3_600_000, DAY = 86_400_000;
const STYLE = { model: "anthropic/claude-haiku-4.5", messages: [{ role: "system", content: "You analyse songs." }, { role: "user", content: "a song" }] };
const hash = token => createHash("sha256").update(token).digest();

describe("sessions nobody uses", { skip: hasPostgres ? false : "PostgreSQL 17 is not installed", concurrency: false }, () => {
  const T0 = Date.now();
  let database, simulation, admin, time = T0, one, short;
  const servers = [], logs = [], realFetch = global.fetch;
  const now = () => time;

  async function startServer(options = {}, url = database.url) {
    const credits = createCredits({
      config: { database: { connectionString: url }, environments: ["simulation"], packs: PACKS,
        reservationMs: 30 * 60_000, sessionMs: 180 * DAY, challengeMs: 600_000, deletionGraceMs: 0, ...options },
      providers: simulation.providers, appStore: simulation.appStore(), revokeApple: simulation.apple.revoke, isLyrics,
      clientIp: () => randomUUID(), log: line => logs.push(line), now });
    const app = express();
    app.use(express.json());
    mountGeneration(app, credits.generationGate);
    app.use("/v1", credits.router);
    app.use(proxy);
    const http = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const server = { credits, url: `http://127.0.0.1:${http.address().port}`,
      async stop() { await new Promise(resolve => { http.close(resolve); http.closeAllConnections(); }); await credits.close(); } };
    servers.push(server);
    return server;
  }

  async function call(server, method, path, { session, body, headers } = {}) {
    const response = await realFetch(server.url + path, { method,
      headers: { "Content-Type": "application/json", Connection: "close", ...(session && { Authorization: `Bearer ${session.sessionToken || session}` }), ...headers },
      body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => undefined) };
  }
  async function account(server, subject, provider = "google") {
    const { body: { nonce } } = await call(server, "POST", "/v1/auth/challenge");
    const answer = await call(server, "POST", "/v1/auth/session", { body: { provider, nonce,
      identityToken: simulation.identityToken({ provider, subject, nonceHash: sha256Hex(nonce) }) } });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  }
  const balance = (server, session, environment = "simulation") => call(server, "GET", `/v1/credits?environment=${environment}`, { session });
  const reserve = (server, session, more = {}) =>
    call(server, "POST", "/v1/operations", { session, body: { operationId: randomUUID(), projectId: randomUUID(), environment: "simulation", ...more } });
  const buy = (server, session) => {
    const purchase = simulation.purchase({ productId: THREE, appAccountToken: session.appAccountToken, purchaseDate: now() });
    return call(server, "POST", "/v1/purchases", { session, body: { signedTransaction: simulation.signStoreData(purchase) } });
  };
  const end = (server, session) => call(server, "DELETE", "/v1/auth/session", { session });
  const remove = (server, session, available) => call(server, "POST", "/v1/account/deletion", { session,
    body: { requestId: randomUUID(), environment: "simulation", available } });
  /// What the database says of a session, without using it.
  const state = (server, session) => server.credits.ledger.sessionState(hash(session.sessionToken));
  const row = async session => (await admin.query("SELECT * FROM sessions WHERE token_hash = $1", [hash(session.sessionToken)])).rows[0];

  before(async () => {
    database = await startDatabase();
    simulation = createSimulation({ now });
    admin = createPool({ connectionString: database.url });
    await migrate(admin);
    global.fetch = async (url, init) => String(url).startsWith("https://openrouter.ai/")
      ? Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "{}" } }] }) : realFetch(url, init);
    one = await startServer();
    short = await startServer({ sessionMs: 2 * HOUR });
  });
  after(async () => {
    global.fetch = realFetch;
    const audit = await auditBalances(admin);
    for (const server of servers) await server.stop().catch(() => {});
    await admin.end();
    database.stop();
    assert.equal(audit.wrong, 0);
  });

  test("a session nobody uses is valid until just before 24 hours and has ended at 24 hours, also without the cleanup", async () => {
    time = T0;
    const lost = await account(one, "lost-answer");
    // The answer keeps the session's whole date: nothing changes for the app.
    assert.equal(Date.parse(lost.expiresAt), T0 + 180 * DAY);
    time = T0 + DAY - MS;
    assert.deepEqual(await state(one, lost), { valid: true, used: false, revoked: false, expired: false, unused_too_long: false });
    time = T0 + DAY;
    assert.deepEqual(await state(one, lost), { valid: false, used: false, revoked: false, expired: false, unused_too_long: true });
    assert.deepEqual([(await balance(one, lost)).status, (await balance(one, lost)).body.error], [401, "session_ended"]);
    // Asked after it ran out, it does not become used.
    assert.equal((await row(lost)).used_at, null);
    time = T0 + 30 * DAY;
    assert.equal((await balance(one, lost)).status, 401);
    time = T0;
  });

  test("a session used in time keeps the date it was given with: later requests do not move it", async () => {
    time = T0;
    const kept = await account(one, "kept");
    time = T0 + DAY - MS;
    assert.equal((await balance(one, kept)).status, 200);
    const given = (await row(kept)).expires_at.getTime();
    assert.equal(given, T0 + 180 * DAY);
    assert.equal((await row(kept)).used_at.getTime(), T0 + DAY - MS);
    for (const at of [T0 + DAY, T0 + 90 * DAY, T0 + 180 * DAY - MS]) {
      time = at;
      assert.equal((await balance(one, kept)).status, 200, new Date(at).toISOString());
    }
    assert.equal((await row(kept)).expires_at.getTime(), given);
    assert.equal((await row(kept)).used_at.getTime(), T0 + DAY - MS, "the first use stays the first");
    time = T0 + 180 * DAY;
    assert.equal((await balance(one, kept)).body.error, "session_ended");
    time = T0;
  });

  test("with sessions shorter than a day, their own date applies, used or not", async () => {
    time = T0;
    const unused = await account(short, "short-unused"), used = await account(short, "short-used");
    assert.equal((await balance(short, used)).status, 200);
    assert.equal((await row(unused)).unused_until.getTime(), T0 + 2 * HOUR);
    time = T0 + 2 * HOUR - MS;
    assert.equal((await state(short, unused)).valid, true);
    assert.equal((await balance(short, used)).status, 200);
    time = T0 + 2 * HOUR;
    assert.equal((await state(short, unused)).valid, false);
    assert.equal((await balance(short, used)).body.error, "session_ended");
    time = T0;
  });

  test("the first use is any request the service accepts: operations before the balance, a purchase, a generation, the balance", async () => {
    time = T0;
    const operations = await account(one, "first-use"), purchase = await account(one, "first-use"), generation = await account(one, "first-use"),
      reading = await account(one, "first-use");
    // As the app does after a sign-in: what it still had to tell the server, before the balance.
    const free = await reserve(one, operations, { source: "free" });
    assert.equal(free.status, 200);
    assert.equal((await buy(one, purchase)).status, 200);
    const step = await call(one, "POST", "/v1/generate", { session: generation, body: STYLE,
      headers: { "X-PM-Operation": free.body.operation.operationId, "X-PM-Project": free.body.operation.projectId, "X-PM-Step": "style" } });
    assert.equal(step.status, 200, JSON.stringify(step.body));
    assert.equal((await balance(one, reading)).status, 200);
    time = T0 + 25 * HOUR;
    for (const session of [operations, purchase, generation, reading]) {
      assert.deepEqual(await state(one, session), { valid: true, used: true, revoked: false, expired: false, unused_too_long: false });
    }
    assert.equal((await balance(one, reading)).body.available, 3);
    time = T0;
  });

  test("signing in, ending a session, a refusal and reading its state for a test are not a use", async () => {
    time = T0;
    const looked = await account(one, "not-used"), refused = await account(one, "not-used"), ended = await account(one, "not-used");
    for (let i = 0; i < 5; i += 1) assert.equal((await state(one, looked)).used, false);
    const refusals = [
      await balance(one, refused, "nowhere"),
      await reserve(one, refused),
      await reserve(one, refused, { source: "gift" }),
      await call(one, "POST", "/v1/operations", { session: refused, body: {} }),
      await call(one, "POST", "/v1/purchases", { session: refused, body: { signedTransaction: "forged" } }),
      await call(one, "POST", `/v1/operations/${randomUUID()}/confirm`, { session: refused }),
      await call(one, "POST", "/v1/generate", { session: refused, body: STYLE, headers: { "X-PM-Step": "everything" } }),
    ];
    assert.deepEqual(refusals.map(answer => answer.status), [400, 409, 400, 400, 400, 404, 400]);
    assert.equal((await end(one, ended)).status, 200);
    assert.deepEqual(await state(one, looked), { valid: true, used: false, revoked: false, expired: false, unused_too_long: false });
    assert.deepEqual(await state(one, refused), { valid: true, used: false, revoked: false, expired: false, unused_too_long: false });
    assert.deepEqual(await state(one, ended), { valid: false, used: false, revoked: true, expired: false, unused_too_long: false });
    time = T0 + DAY;
    assert.equal((await state(one, looked)).valid, false);
    assert.equal((await balance(one, refused)).body.error, "session_ended");
    time = T0;
  });

  test("a session that ran out or was ended is not brought back by its first use, also at the same moment", async () => {
    time = T0;
    // Accepted just before the day ends, written just after: it stays ended.
    const late = await account(one, "late");
    time = T0 + DAY - MS;
    assert.equal((await one.credits.ledger.accountOfSession(late.sessionToken)).unused, true);
    time = T0 + DAY;
    assert.equal(await one.credits.ledger.sessionUsed(late.sessionToken), false);
    assert.deepEqual(await state(one, late), { valid: false, used: false, revoked: false, expired: false, unused_too_long: true });
    time = T0;
    const ended = await account(one, "late");
    await one.credits.ledger.signOut(ended.sessionToken);
    assert.equal(await one.credits.ledger.sessionUsed(ended.sessionToken), false);
    assert.equal((await state(one, ended)).valid, false);
    // The first request and the end of the same session at once, forty times: each one ends ended.
    const sessions = [];
    for (let i = 0; i < 40; i += 1) sessions.push(await account(one, `race-${i % 4}`));
    await Promise.all(sessions.map(session => Promise.all([balance(one, session), end(one, session), balance(one, session)])));
    for (const session of sessions) {
      const now = await state(one, session);
      assert.deepEqual([now.valid, now.revoked], [false, true]);
      assert.equal((await balance(one, session)).body.error, "session_ended");
    }
    time = T0;
  });

  test("other sessions of the same account are not touched, and a deleted account is still said so to its sessions", async () => {
    time = T0;
    const used = await account(one, "family"), unused = await account(one, "family"), closed = await account(one, "family");
    assert.equal((await balance(one, used)).status, 200);
    assert.equal((await end(one, closed)).status, 200);
    time = T0 + DAY;
    assert.equal((await balance(one, unused)).body.error, "session_ended");
    assert.equal((await balance(one, used)).status, 200);
    // Deleted from the phone that uses its session: the one that ran out unused learns that the account was deleted.
    assert.equal((await remove(one, used, 0)).body.deletion.state, "completed");
    for (const session of [unused, used, closed]) {
      const answer = await balance(one, session);
      assert.deepEqual([answer.status, answer.body.error, answer.body.deletion.state], [410, "account_deleted", "completed"]);
    }
    // Within the day, the same.
    time = T0;
    const phone = await account(one, "family-2"), other = await account(one, "family-2");
    assert.equal((await balance(one, phone)).status, 200);
    time = T0 + HOUR;
    assert.equal((await remove(one, phone, 0)).body.deletion.state, "completed");
    assert.deepEqual([(await balance(one, other)).status, (await balance(one, other)).body.error], [410, "account_deleted"]);
    time = T0;
  });

  test("a person whose phone could not use its session for a day signs in again and finds the balance", async () => {
    time = T0;
    const before = await account(one, "away");
    assert.equal((await buy(one, before)).status, 200);
    assert.equal((await reserve(one, before, { source: "credit" })).status, 200);
    // Signed in again, and then the phone could not reach the server for a day.
    const away = await account(one, "away");
    time = T0 + 25 * HOUR;
    const answer = await balance(one, away);
    assert.deepEqual([answer.status, answer.body.error], [401, "session_ended"]);
    const again = await account(one, "away");
    assert.equal(again.accountId, before.accountId);
    assert.deepEqual((({ available, reserved }) => [available, reserved])((await balance(one, again)).body), [3, 0]);
    // The earlier session, used, is still there.
    assert.equal((await balance(one, before)).status, 200);
    time = T0;
  });

  test("a session given before this rule keeps its date, and new ones on the same database follow it", async () => {
    const copy = await startDatabase(), pool = createPool({ connectionString: copy.url });
    try {
      await migrate(pool);
      assert.equal(await rollback(pool, 5), "005_google_play.sql");
      assert.equal(await rollback(pool, 4), "004_credits_by_pack.sql");
      assert.equal(await rollback(pool, 3), "003_unused_sessions.sql");
      const token = randomBytes(32).toString("base64url");
      await pool.query("INSERT INTO accounts (id, app_account_token) VALUES ('11111111-1111-4111-8111-111111111111', '21111111-1111-4111-8111-111111111111')");
      await pool.query("INSERT INTO account_identities (provider, subject, account_id) VALUES ('google', 'older', '11111111-1111-4111-8111-111111111111')");
      await pool.query("INSERT INTO sessions (token_hash, account_id, expires_at) VALUES ($1, '11111111-1111-4111-8111-111111111111', $2)",
        [hash(token), new Date(T0 + 180 * DAY)]);
      assert.deepEqual(await migrate(pool), ["003_unused_sessions.sql", "004_credits_by_pack.sql", "005_google_play.sql"]);
      const server = await startServer({}, copy.url);
      const older = { sessionToken: token };
      time = T0 + 30 * DAY;
      assert.deepEqual(await server.credits.ledger.sessionState(hash(token)), { valid: true, used: false, revoked: false, expired: false, unused_too_long: false });
      assert.equal((await balance(server, older)).status, 200);
      const { rows: [kept] } = await pool.query("SELECT expires_at, unused_until FROM sessions WHERE token_hash = $1", [hash(token)]);
      assert.deepEqual([kept.expires_at.getTime(), kept.unused_until], [T0 + 180 * DAY, null]);
      const newer = await account(server, "older");
      time = T0 + 31 * DAY;
      assert.equal((await server.credits.ledger.sessionState(hash(newer.sessionToken))).valid, false);
      assert.equal((await balance(server, older)).status, 200);
      time = T0 + 180 * DAY;
      assert.equal((await balance(server, older)).body.error, "session_ended");
      await server.stop();
    } finally {
      time = T0;
      await pool.end();
      copy.stop();
    }
  });

  test("undoing the rule keeps the sessions that ran out unused ended; the others get their whole date again", async () => {
    const copy = await startDatabase(), pool = createPool({ connectionString: copy.url });
    // Undoing runs on the database's own clock: these sessions are given in the real past.
    const real = Date.now();
    try {
      await migrate(pool);
      const server = await startServer({}, copy.url);
      time = real - 25 * HOUR;
      const ranOut = await account(server, "undo"), usedEarly = await account(server, "undo");
      assert.equal((await balance(server, usedEarly)).status, 200);
      time = real - HOUR;
      const recent = await account(server, "undo");
      await server.stop();
      assert.equal(await rollback(pool, 5), "005_google_play.sql");
      assert.equal(await rollback(pool, 4), "004_credits_by_pack.sql");
      assert.equal(await rollback(pool, 3), "003_unused_sessions.sql");
      // The version before reads a session like this: not ended and before its date.
      const valid = async session => (await pool.query("SELECT 1 FROM sessions WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()",
        [hash(session.sessionToken)])).rowCount === 1;
      assert.deepEqual([await valid(ranOut), await valid(usedEarly), await valid(recent)], [false, true, true]);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'sessions' AND column_name IN ('used_at', 'unused_until')")).rows[0].n, 0);
      assert.deepEqual(await migrate(pool), ["003_unused_sessions.sql", "004_credits_by_pack.sql", "005_google_play.sql"]);
    } finally {
      time = T0;
      await pool.end();
      copy.stop();
    }
  });

  test("logs carry no token", async () => {
    const text = logs.join("\n");
    assert.ok(logs.length > 50);
    assert.ok(!/Bearer|[A-Za-z0-9_-]{43}/.test(text));
  });
});
