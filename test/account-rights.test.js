// Deleting an account, its one free song a day, and the check of the right to generate in front of the AI.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync, randomUUID, verify } = require("node:crypto");
const express = require("express");
const { createCredits } = require("../credits");
const { createAppleAccess } = require("../credits/apple-access");
const { LIMITS } = require("../credits/generation");
const { createPool, migrate, rollback } = require("../credits/database");
const { auditBalances } = require("../credits/ledger");
const { sha256Hex } = require("../credits/jws");
const { PACKS } = require("../credits/config");
const { startDatabase, hasPostgres } = require("../credits-simulation/database");
const { createSimulation, BUNDLE_ID } = require("../credits-simulation/providers");

process.env.OPENROUTER_API_KEY = "test";
process.env.RATE_LIMIT_MAX = "100000";
const { app: proxy, isLyrics, mountGeneration } = require("../server");

const THREE = "com.promptmaschine.generations.3";
const DAY = 86_400_000, HOUR = 3_600_000;
const STYLE = { model: "anthropic/claude-haiku-4.5", messages: [{ role: "system", content: "You analyse songs." }, { role: "user", content: "a song" }] };
const LYRICS = { model: "anthropic/claude-haiku-4.5", messages: [{ role: "system", content: "You are an expert songwriter and lyric architect." }, { role: "user", content: "a song" }] };
const REVIEW = { model: "anthropic/claude-sonnet-4.6", messages: [{ role: "system", content: "You review lyrics." }, { role: "user", content: "a song" }] };

describe("account rights", { skip: hasPostgres ? false : "PostgreSQL 17 is not installed", concurrency: false }, () => {
  let database, simulation, admin, clock = 0, one, two, later;
  const servers = [], logs = [], realFetch = global.fetch;
  const now = () => Date.now() + clock;
  /// What the AI was asked, and how it answers next.
  const ai = { asked: 0, answers: [] };

  async function startServer(options = {}) {
    const credits = createCredits({
      config: { database: { connectionString: database.url }, environments: ["simulation", "sandbox"], packs: PACKS,
        reservationMs: 30 * 60_000, sessionMs: 30 * DAY, challengeMs: 600_000, deletionGraceMs: 0, ...options },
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
  async function signIn(server, subject, provider = "apple", more = {}) {
    const { body: { nonce } } = await call(server, "POST", "/v1/auth/challenge");
    return call(server, "POST", "/v1/auth/session", { body: { provider, nonce, ...more,
      identityToken: simulation.identityToken({ provider, subject, nonceHash: sha256Hex(nonce) }) } });
  }
  const account = async (server, subject, provider) => {
    const answer = await signIn(server, subject, provider);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const credits = async (server, session, environment = "simulation") => (await call(server, "GET", `/v1/credits?environment=${environment}`, { session })).body;
  const free = async (server, session) => (await credits(server, session)).free.left;
  async function buy(server, session, productId = THREE) {
    const purchase = simulation.purchase({ productId, appAccountToken: session.appAccountToken, purchaseDate: now() });
    const answer = await call(server, "POST", "/v1/purchases", { session, body: { signedTransaction: simulation.signStoreData(purchase) } });
    return { purchase, answer };
  }
  const reserve = (server, session, { operationId = randomUUID(), projectId = randomUUID(), environment = "simulation", ...more } = {}) =>
    call(server, "POST", "/v1/operations", { session, body: { operationId, projectId, environment, ...more } });
  const finish = (server, session, operationId, how, body) => call(server, "POST", `/v1/operations/${operationId}/${how}`, { session, body });
  const remove = (server, session, available, more = {}) => call(server, "POST", "/v1/account/deletion", { session,
    body: { requestId: randomUUID(), environment: "simulation", available, ...more } });
  /// A right of a new song, set aside.
  async function right(server, session, more = {}) {
    const operationId = randomUUID(), projectId = more.projectId || randomUUID();
    const answer = await reserve(server, session, { operationId, projectId, ...more });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return { operationId, projectId };
  }
  const generate = (server, session, { operationId, projectId } = {}, step, body, headers = {}) => call(server, "POST", "/v1/generate", { session,
    body: { ...body, messages: [...body.messages, { role: "user", content: randomUUID() }] },
    headers: { "X-PM-Operation": operationId, "X-PM-Project": projectId, "X-PM-Step": step, ...headers } });

  before(async () => {
    database = await startDatabase();
    simulation = createSimulation({ now });
    admin = createPool({ connectionString: database.url });
    await migrate(admin);
    global.fetch = async (url, init) => {
      if (!String(url).startsWith("https://openrouter.ai/")) return realFetch(url, init);
      ai.asked += 1;
      const answer = ai.answers.shift() || {};
      if (answer.fail) return Response.json({ error: { message: "busy" } }, { status: 500 });
      return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "{}" } }] });
    };
    one = await startServer();
    two = await startServer();
    later = await startServer({ deletionGraceMs: 7 * DAY });
  });
  after(async () => {
    global.fetch = realFetch;
    const audit = await auditBalances(admin);
    for (const server of servers) await server.stop().catch(() => {});
    await admin.end();
    database.stop();
    assert.equal(audit.wrong, 0);
    assert.ok(audit.checked > 5);
  });

  // MARK: Deletion

  test("deletion is final: every session ends, signing in makes a new empty account, and the old purchase stays its own", async () => {
    const phoneA = await account(one, "leaving"), phoneB = await account(two, "leaving");
    const { purchase } = await buy(one, phoneA);
    const answer = await remove(one, phoneA, 3, { authorizationCode: simulation.apple.code("leaving") });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual([answer.body.deletion.state, answer.body.deletion.providerAccess], ["completed", "revoked"]);
    assert.ok(simulation.apple.revoked.includes("leaving"));
    for (const session of [phoneA, phoneB]) {
      const refused = await call(two, "GET", "/v1/credits?environment=simulation", { session });
      assert.deepEqual([refused.status, refused.body.error, refused.body.deletion.state], [410, "account_deleted", "completed"]);
    }
    const back = await account(two, "leaving");
    assert.notEqual(back.accountId, phoneA.accountId);
    assert.notEqual(back.appAccountToken, phoneA.appAccountToken);
    assert.equal((await credits(two, back)).balance, 0);
    // The old purchase sent again, by the new account, gives it nothing.
    const replay = await call(one, "POST", "/v1/purchases", { session: back, body: { signedTransaction: simulation.signStoreData(purchase) } });
    assert.deepEqual(replay.body, { status: "deleted_account" });
    assert.equal((await credits(one, back)).balance, 0);
    // Signing in did not bring the first account back, and the old phone still has nothing.
    assert.equal((await call(one, "GET", "/v1/credits?environment=simulation", { session: phoneB })).status, 410);
  });

  test("what stays of a deleted account is the record of its purchases, with no identity", async () => {
    const me = await account(one, "record"), { purchase } = await buy(one, me);
    const used = await right(one, me);
    await finish(one, me, used.operationId, "confirm");
    await remove(one, me, 2);
    const count = async (table, column = "account_id") => (await admin.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`, [me.accountId])).rows[0].n;
    assert.equal(await count("account_identities"), 0);
    assert.equal(await count("store_transactions"), 1);
    assert.equal(await count("ledger_entries"), 2);
    // A refund after the deletion still finds its purchase, and touches no other account.
    const back = await account(one, "record");
    const notify = () => call(one, "POST", "/v1/app-store/notifications", { body: { signedPayload: simulation.notification({ type: "REFUND", signedDate: now(), transaction: purchase }) } });
    assert.equal((await notify()).status, 200);
    const { rows: [row] } = await admin.query("SELECT refund_credits, refund_taken FROM store_transactions WHERE transaction_id = $1", [purchase.transactionId]);
    assert.deepEqual(row, { refund_credits: 3, refund_taken: 2 });
    assert.equal((await credits(one, back)).balance, 0);
  });

  test("a purchase approved or delivered only after the deletion is recorded with the deleted account and credited to nobody", async () => {
    const me = await account(one, "pending-purchase");
    const purchase = simulation.purchase({ productId: THREE, appAccountToken: me.appAccountToken, purchaseDate: now() });
    await remove(one, me, 0);
    const back = await account(one, "pending-purchase");
    const sent = await call(one, "POST", "/v1/purchases", { session: back, body: { signedTransaction: simulation.signStoreData(purchase) } });
    assert.deepEqual(sent.body, { status: "deleted_account" });
    assert.equal((await credits(one, back)).available, 0);
    const { rows: [row] } = await admin.query("SELECT account_id FROM store_transactions WHERE transaction_id = $1", [purchase.transactionId]);
    assert.equal(row.account_id, me.accountId);
  });

  test("the same request again, also after its answer was lost, says what became of it and changes nothing", async () => {
    const me = await account(one, "twice"), body = { requestId: randomUUID() };
    const answers = await Promise.all([remove(one, me, 0, body), remove(two, me, 0, body), remove(one, me, 0, body)]);
    for (const answer of answers) assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const again = await remove(two, me, 0, body);
    assert.equal(again.body.deletion.state, "completed");
    const { rows } = await admin.query("SELECT count(*)::int AS n FROM account_deletions WHERE account_id = $1", [me.accountId]);
    assert.equal(rows[0].n, 1);
    // A session that merely ended says nothing about a deletion.
    const other = await account(one, "only-signed-out");
    await call(one, "DELETE", "/v1/auth/session", { session: other });
    assert.deepEqual((await remove(one, other, 0)).body, { error: "session_ended" });
  });

  test("a balance other than the one the person was shown stops the deletion and changes nothing", async () => {
    const me = await account(one, "surprised"), other = await account(two, "surprised");
    await buy(two, other);
    const refused = await remove(one, me, 0);
    assert.deepEqual([refused.status, refused.body.error, refused.body.credits.available], [409, "balance_changed", 3]);
    assert.equal((await credits(two, other)).available, 3);
    assert.equal((await remove(one, me, undefined)).status, 400);
    assert.equal((await remove(one, me, 3)).body.deletion.state, "completed");
  });

  test("a phone signed out before the deletion learns at the next sign-in that its old account is gone", async () => {
    const me = await account(one, "signed-out");
    await call(one, "DELETE", "/v1/auth/session", { session: me });
    const known = async previousAccount => (await signIn(two, "signed-out", "apple", { previousAccount })).body.previousAccountDeleted;
    assert.equal(await known(me.accountId), undefined);
    const other = await account(one, "signed-out");
    await remove(one, other, 0);
    assert.equal(await known(me.accountId), true);
    // An account this server does not know is not called deleted: the phone keeps what it has.
    assert.equal(await known(randomUUID()), false);
    assert.equal((await signIn(two, "signed-out", "apple", { previousAccount: "x" })).status, 400);
  });

  test("a running song ends with the account: its reservation goes back and its late confirm is refused", async () => {
    const a = await account(one, "busy"), b = await account(two, "busy");
    await buy(one, a);
    const song = await right(two, b);
    await remove(one, a, 2);
    const late = await finish(two, b, song.operationId, "confirm");
    assert.equal(late.body.error, "account_deleted");
    const asked = ai.asked;
    assert.equal((await generate(two, b, song, "style", STYLE)).body.error, "account_deleted");
    assert.equal(ai.asked, asked);
    const { rows: [row] } = await admin.query("SELECT balance, reserved FROM credit_balances WHERE account_id = $1 AND environment = 'simulation'", [a.accountId]);
    assert.deepEqual(row, { balance: 3, reserved: 0 });
  });

  test("when Apple does not answer the account is deleted all the same, and the app is told that the access is left", async () => {
    simulation.apple.down = true;
    const me = await account(one, "apple-down");
    const answer = await remove(one, me, 0, { authorizationCode: simulation.apple.code("apple-down") });
    simulation.apple.down = false;
    assert.deepEqual([answer.body.deletion.state, answer.body.deletion.providerAccess], ["completed", "manual"]);
    const none = await account(one, "no-code");
    assert.equal((await remove(one, none, 0)).body.deletion.providerAccess, "manual");
    // The code of another Apple account ends nobody else's access.
    const mixed = await account(one, "mixed");
    assert.equal((await remove(one, mixed, 0, { authorizationCode: simulation.apple.code("someone-else") })).body.deletion.providerAccess, "manual");
    assert.ok(!simulation.apple.revoked.includes("someone-else"));
    const google = await account(one, "google-person", "google");
    assert.equal((await remove(one, google, 0)).body.deletion.providerAccess, "app");
  });

  test("while a deletion waits for its day nothing is open, nobody can sign in, and it is not called done", async () => {
    const me = await account(later, "patient"), other = await account(one, "patient");
    await buy(later, me);
    const asked = await remove(later, me, 3, { authorizationCode: simulation.apple.code("patient") });
    assert.equal(asked.body.deletion.state, "pending");
    assert.equal(asked.body.deletion.providerAccess, undefined);
    const hidden = await call(one, "GET", "/v1/credits?environment=simulation", { session: other });
    assert.deepEqual([hidden.status, hidden.body.deletion.state], [410, "pending"]);
    const refused = await signIn(one, "patient");
    assert.deepEqual([refused.status, refused.body.error], [409, "account_deleting"]);
    assert.ok(Date.parse(refused.body.dueAt) > now());
    try {
      clock = 6 * DAY;
      await later.credits.ledger.finishDeletions();
      assert.equal((await signIn(one, "patient")).status, 409);
      clock = 7 * DAY + 60_000;
      // Also without the timer: the sign-in completes a deletion whose day has come, then makes the new account.
      const back = await account(one, "patient");
      assert.notEqual(back.accountId, me.accountId);
      assert.equal((await remove(later, me, 3)).body.deletion.state, "completed");
    } finally {
      clock = 0;
    }
  });

  test("a deletion interrupted between its steps is finished later; a session opened meanwhile does not survive it", async () => {
    const me = await account(one, "interrupted");
    // As a server that stopped after ending the sessions and before telling Apple.
    await one.credits.ledger.requestDeletion(me.accountId, { requestId: randomUUID(), environment: "simulation", seen: 0 });
    assert.equal((await signIn(two, "interrupted")).body.error, "account_deleting");
    await two.credits.ledger.finishDeletions();
    assert.equal((await remove(two, me, 0)).body.deletion.state, "pending");
    try {
      clock = 11 * 60_000;
      await two.credits.ledger.finishDeletions();
      assert.deepEqual((({ state, providerAccess }) => ({ state, providerAccess }))((await remove(two, me, 0)).body.deletion), { state: "completed", providerAccess: "manual" });
    } finally {
      clock = 0;
    }
    // Sign-ins and the deletion at the same time: whatever the order, no session of the deleted account works.
    const racing = await account(one, "racing");
    const signIns = Promise.all(Array.from({ length: 8 }, () => signIn(two, "racing")));
    const deletion = await remove(one, racing, 0);
    assert.equal(deletion.body.deletion.state, "completed");
    for (const { status, body } of await signIns) {
      if (status !== 200) { assert.equal(body.error, "account_deleting"); continue; }
      const alive = (await call(one, "GET", "/v1/credits?environment=simulation", { session: body })).status;
      assert.equal(alive, body.accountId === racing.accountId ? 410 : 200);
    }
  });

  test("deleting one account leaves the other ones as they were", async () => {
    const stays = await account(one, "neighbour"), goes = await account(one, "goes");
    await buy(one, stays);
    await buy(one, goes);
    await remove(one, goes, 3);
    assert.deepEqual([(await credits(one, stays)).available, await free(one, stays)], [3, 1]);
  });

  test("Apple is asked as its documentation says, and the code must be of the same person", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const asked = [];
    const answers = sub => async (url, init) => {
      asked.push({ url, fields: Object.fromEntries(new URLSearchParams(init.body)) });
      return Response.json(url.endsWith("/token") ? { refresh_token: "refresh-1", id_token: `x.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.x` } : {});
    };
    const make = fetch => createAppleAccess({ teamId: "TEAM123456", keyId: "KEY1234567", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }), bundleId: BUNDLE_ID, fetch });
    await make(answers("person"))({ subject: "person", authorizationCode: "code-1" });
    assert.deepEqual(asked.map(a => a.url), ["https://appleid.apple.com/auth/token", "https://appleid.apple.com/auth/revoke"]);
    assert.deepEqual([asked[0].fields.grant_type, asked[0].fields.code, asked[0].fields.client_id], ["authorization_code", "code-1", BUNDLE_ID]);
    assert.deepEqual([asked[1].fields.token, asked[1].fields.token_type_hint], ["refresh-1", "refresh_token"]);
    const [head, body, signature] = asked[0].fields.client_secret.split(".");
    assert.ok(verify("SHA256", Buffer.from(`${head}.${body}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")));
    const claims = JSON.parse(Buffer.from(body, "base64url"));
    assert.deepEqual([claims.iss, claims.sub, claims.aud], ["TEAM123456", BUNDLE_ID, "https://appleid.apple.com"]);
    asked.length = 0;
    await assert.rejects(make(answers("another"))({ subject: "person", authorizationCode: "code-2" }));
    assert.equal(asked.length, 1);
    await assert.rejects(make(async () => new Response("", { status: 503 }))({ subject: "person", authorizationCode: "code-3" }));
  });

  // MARK: One free song a day

  test("one account has one free song a day on all its phones; it comes back after a failure, once", async () => {
    const a = await account(one, "daily"), b = await account(two, "daily");
    assert.deepEqual([await free(one, a), await free(two, b)], [1, 1]);
    const first = await right(one, a, { source: "free" });
    const refused = await reserve(two, b, { source: "free" });
    assert.deepEqual([refused.status, refused.body.error, refused.body.credits.free.left], [409, "free_song_used", 0]);
    for (let i = 0; i < 3; i += 1) assert.equal((await finish(one, a, first.operationId, "release")).body.credits.free.left, 1);
    const second = await right(two, b, { source: "free" });
    const done = await finish(two, b, second.operationId, "confirm");
    assert.deepEqual([done.body.operation.state, done.body.operation.debited, done.body.credits.free.left, done.body.credits.balance], ["confirmed", false, 0, 0]);
    assert.equal((await finish(two, b, second.operationId, "release")).body.error, "already_confirmed");
    // A reinstall and a new sign-in are the same account.
    assert.equal(await free(one, await account(one, "daily")), 0);
  });

  test("two phones asking for the last free song at once: one gets it, and no credit is taken for the other", async () => {
    const a = await account(one, "both"), b = await account(two, "both");
    await buy(one, a);
    for (let round = 0; round < 5; round += 1) {
      const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => reserve(i % 2 ? one : two, i % 2 ? a : b, { source: "free" })));
      const won = answers.filter(answer => answer.status === 200);
      assert.equal(won.length, 1);
      for (const answer of answers.filter(x => x.status !== 200)) assert.equal(answer.body.error, "free_song_used");
      assert.deepEqual((await credits(one, a)).available, 3);
      await finish(one, a, won[0].body.operation.operationId, "release");
    }
  });

  test("the free song returns with the server's day in UTC; one begun before midnight counts for the day it was begun", async () => {
    const me = await account(one, "midnight");
    try {
      // 23:50 UTC of some day.
      clock = DAY - (Date.now() % DAY) - 10 * 60_000;
      const view = await credits(one, me);
      assert.equal(view.free.resetsAt, new Date(Math.ceil(now() / DAY) * DAY).toISOString());
      const song = await right(one, me, { source: "free" });
      clock += 15 * 60_000;
      assert.equal((await finish(one, me, song.operationId, "confirm")).body.operation.state, "confirmed");
      assert.equal(await free(one, me), 1);
      const tomorrow = await right(one, me, { source: "free" });
      await finish(one, me, tomorrow.operationId, "confirm");
      assert.equal(await free(one, me), 0);
      clock += DAY;
      assert.equal(await free(one, me), 1);
      assert.equal((await reserve(one, me, { source: "free" })).status, 200);
      assert.equal((await reserve(one, me, { source: "free" })).body.error, "free_song_used");
    } finally {
      clock = 0;
    }
  });

  test("an abandoned free song comes back; confirmed late it counts, and takes no credit if the day was used again", async () => {
    const me = await account(one, "slow");
    await buy(one, me);
    try {
      clock = DAY - (Date.now() % DAY) + 10 * HOUR;
      const lost = await right(one, me, { source: "free" });
      clock += 31 * 60_000;
      assert.equal(await free(one, me), 1);
      assert.equal((await finish(one, me, lost.operationId, "confirm")).body.credits.free.left, 0);
      clock += DAY;
      const slow = await right(one, me, { source: "free" });
      clock += 31 * 60_000;
      const other = await right(one, me, { source: "free" });
      const late = await finish(one, me, slow.operationId, "confirm");
      assert.deepEqual([late.body.operation.state, late.body.credits.available, late.body.credits.free.left], ["confirmed", 3, 0]);
      assert.equal((await finish(one, me, other.operationId, "confirm")).body.operation.state, "confirmed");
    } finally {
      clock = 0;
    }
  });

  test("the free song and the credits do not stand in for each other, and each store has its own day", async () => {
    const me = await account(one, "apart");
    assert.equal((await reserve(one, me)).body.error, "insufficient_credits");
    assert.equal((await reserve(one, me, { source: "gift" })).status, 400);
    const song = await right(one, me, { source: "free" });
    // The same attempt under another kind of right is another request.
    assert.equal((await reserve(one, me, { operationId: song.operationId, projectId: song.projectId })).body.error, "operation_conflict");
    assert.equal((await credits(one, me, "sandbox")).free.left, 1);
    // A new version of the same song is a second song.
    await finish(one, me, song.operationId, "confirm");
    assert.equal((await reserve(one, me, { projectId: song.projectId, regeneration: true, source: "free" })).body.error, "free_song_used");
  });

  test("deleting the account and coming back does not give a second free song that day", async () => {
    const me = await account(one, "clever");
    const song = await right(one, me, { source: "free" });
    await finish(one, me, song.operationId, "confirm");
    await remove(one, me, 0);
    const back = await account(one, "clever");
    assert.equal(await free(one, back), 0);
    assert.equal((await reserve(one, back, { source: "free" })).body.error, "free_song_used");
    try {
      clock = DAY;
      await one.credits.ledger.finishDeletions();
      assert.equal(await free(one, back), 1);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM free_songs_of_deleted")).rows[0].n, 0);
    } finally {
      clock = 0;
    }
  });

  test("a free song whose text was given keeps its day when the reservation runs out, until its phone gives it back", async () => {
    const me = await account(one, "offline-writer");
    // The app asks for its balance as soon as it signs in. (A session nobody used ends a day after it was given.)
    assert.equal(await free(one, me), 1);
    try {
      clock = DAY - (Date.now() % DAY) + 10 * HOUR;
      const song = await right(one, me, { source: "free" });
      assert.equal((await generate(one, me, song, "style", STYLE)).status, 200);
      clock += 31 * 60_000;
      // The other phone does not get a second one while the first still has its text.
      assert.equal(await free(two, me), 0);
      assert.equal((await reserve(two, me, { source: "free" })).body.error, "free_song_used");
      assert.deepEqual((({ operation, credits: c }) => [operation.state, c.free.left])((await finish(one, me, song.operationId, "confirm")).body), ["confirmed", 0]);
      clock += DAY;
      const lost = await right(one, me, { source: "free" });
      assert.equal((await generate(one, me, lost, "style", STYLE)).status, 200);
      clock += 31 * 60_000;
      assert.equal(await free(one, me), 0);
      // Nothing was saved there: it comes back, once.
      for (let i = 0; i < 2; i += 1) assert.equal((await finish(one, me, lost.operationId, "release")).body.credits.free.left, 1);
    } finally {
      clock = 0;
    }
  });

  test("deleting the account between the text and its confirmation does not give another free song that day", async () => {
    for (const given of [false, true]) {
      const me = await account(one, `quick-${given}`);
      const song = await right(one, me, { source: "free" });
      if (given) assert.equal((await generate(one, me, song, "style", STYLE)).status, 200);
      // Given back by the phone, or by the deletion itself: the text was written all the same.
      if (given) await finish(one, me, song.operationId, "release");
      await remove(one, me, 0);
      const back = await account(one, `quick-${given}`);
      assert.equal(await free(one, back), given ? 0 : 1);
    }
    const me = await account(one, "quicker");
    const song = await right(one, me, { source: "free" });
    assert.equal((await generate(one, me, song, "style", STYLE)).status, 200);
    await remove(one, me, 0);
    assert.equal(await free(one, await account(one, "quicker")), 0);
  });

  // MARK: The right to generate

  test("one right writes one song: its style, its lyrics, the second variant and their corrections", async () => {
    const me = await account(one, "writer");
    await buy(one, me);
    const song = await right(one, me);
    const send = async (step, body) => (await generate(two, me, song, step, body)).status;
    assert.equal(await send("style", STYLE), 200);
    await finish(one, me, song.operationId, "confirm");
    try {
      // Continued a day later, with the same right.
      clock = DAY;
      for (const body of [LYRICS, REVIEW, REVIEW]) assert.equal(await send("lyrics", body), 200);
      for (const body of [LYRICS, REVIEW]) assert.equal(await send("secondVariant", body), 200);
      assert.equal((await credits(one, me)).balance, 2);
      const asked = ai.asked;
      // Writing again what came before is a new generation, with a right of its own.
      for (const [step, body] of [["style", STYLE], ["lyrics", LYRICS]]) {
        assert.equal((await generate(one, me, song, step, body)).body.error, "step_done");
      }
      assert.equal(ai.asked, asked);
      const version = await right(one, me, { projectId: song.projectId, regeneration: true });
      assert.equal((await generate(one, me, version, "lyrics", LYRICS)).status, 200);
      assert.equal((await credits(one, me)).available, 1);
      await finish(one, me, version.operationId, "confirm");
      // A third right, for a new style of the song: the second variant belongs to the lyrics the song already has.
      const style = await right(one, me, { projectId: song.projectId, regeneration: true });
      assert.equal((await generate(one, me, style, "secondVariant", LYRICS)).status, 200);
      assert.equal((await credits(one, me)).available, 0);
    } finally {
      clock = 0;
    }
  });

  test("without a right of one's own for that song nothing reaches the AI", async () => {
    const me = await account(one, "honest"), thief = await account(one, "thief");
    await buy(one, me);
    const song = await right(one, me), asked = ai.asked;
    const refused = async (session, given, step, body, headers) => {
      const answer = await generate(one, session, given, step, body, headers);
      return [answer.status, answer.body.error];
    };
    assert.deepEqual(await refused(undefined, song, "style", STYLE), [401, "session_ended"]);
    assert.deepEqual(await refused("A".repeat(43), song, "style", STYLE), [401, "session_ended"]);
    assert.deepEqual(await refused(thief, song, "style", STYLE), [404, "unknown_operation"]);
    assert.deepEqual(await refused(me, { ...song, operationId: randomUUID() }, "style", STYLE), [404, "unknown_operation"]);
    assert.deepEqual(await refused(me, { ...song, projectId: randomUUID() }, "style", STYLE), [409, "operation_conflict"]);
    assert.deepEqual(await refused(me, { ...song, operationId: "1 OR 1=1" }, "style", STYLE), [400, "invalid_operation"]);
    assert.deepEqual(await refused(me, song, "mastering", STYLE), [400, "invalid_step"]);
    assert.deepEqual(await refused(me, song, "style", LYRICS), [409, "step_not_allowed"]);
    assert.deepEqual(await refused(me, song, "secondVariant", LYRICS), [409, "step_not_allowed"]);
    assert.deepEqual(await refused(me, song, "lyrics", REVIEW), [409, "step_not_allowed"]);
    const cancelled = await right(one, me);
    await finish(one, me, cancelled.operationId, "release");
    assert.deepEqual(await refused(me, cancelled, "style", STYLE), [409, "operation_closed"]);
    try {
      clock = 31 * 60_000;
      assert.deepEqual(await refused(me, song, "style", STYLE), [409, "operation_expired"]);
    } finally {
      clock = 0;
    }
    assert.equal(ai.asked, asked);
  });

  test("one right cannot write songs without end, also with many requests at once; a failure of the AI is not counted", async () => {
    const me = await account(one, "greedy");
    await buy(one, me);
    const song = await right(one, me);
    ai.answers = Array.from({ length: 12 }, () => ({ fail: true }));
    for (let i = 0; i < 12; i += 1) assert.equal((await generate(one, me, song, "lyrics", LYRICS)).status, 500);
    const asked = ai.asked;
    const answers = await Promise.all(Array.from({ length: LIMITS.drafts + 12 }, (_, i) => generate(i % 2 ? one : two, me, song, "lyrics", LYRICS)));
    assert.equal(answers.filter(answer => answer.status === 200).length, LIMITS.drafts);
    for (const answer of answers.filter(x => x.status !== 200)) assert.equal(answer.body.error, "step_limit");
    assert.equal(ai.asked, asked + LIMITS.drafts);
    let corrections = 0;
    while ((await generate(one, me, song, "lyrics", REVIEW)).status === 200) corrections += 1;
    assert.equal(corrections, LIMITS.calls - 12 - LIMITS.drafts);
  });

  test("rights given back after the AI answered are limited too", async () => {
    const me = await account(one, "pretender");
    for (let i = 0; i < 10; i += 1) {
      const song = await right(one, me, { source: "free" });
      assert.equal((await generate(one, me, song, "style", STYLE)).status, 200);
      await finish(one, me, song.operationId, "release");
    }
    assert.deepEqual((({ status, body }) => [status, body.error])(await reserve(one, me, { source: "free" })), [429, "too_many_failures"]);
    try {
      clock = DAY + HOUR;
      assert.equal((await reserve(one, me, { source: "free" })).status, 200);
    } finally {
      clock = 0;
    }
  });

  test("the published apps' route answers as before, with no account and whatever these headers say", async () => {
    for (const headers of [{}, { "X-PM-Operation": randomUUID(), "X-PM-Step": "lyrics", Authorization: "Bearer nothing" }]) {
      for (const body of [STYLE, LYRICS, REVIEW]) {
        const unique = { ...body, messages: [...body.messages, { role: "user", content: randomUUID() }] };
        const answer = await call(one, "POST", "/api/generate", { body: unique, headers });
        assert.equal(answer.status, 200);
        assert.equal(answer.body.choices[0].message.content, "{}");
      }
    }
    assert.equal((await call(one, "POST", "/api/generate", { body: {} })).status, 400);
  });

  test("a database that does not answer lets nothing through to the AI", async () => {
    const me = await account(one, "database-down");
    const broken = await startServer({ database: { connectionString: "postgres://nobody@127.0.0.1:1/none" } });
    const asked = ai.asked;
    const answer = await generate(broken, me, { operationId: randomUUID(), projectId: randomUUID() }, "style", STYLE);
    assert.deepEqual([answer.status, answer.body.error], [503, "credits_unavailable"]);
    assert.equal(ai.asked, asked);
  });

  test("logs carry no account, token, song or request id", async () => {
    const { rows } = await admin.query(`SELECT id::text AS v FROM accounts UNION ALL SELECT app_account_token::text FROM accounts
      UNION ALL SELECT id::text FROM operations UNION ALL SELECT project_id::text FROM operations
      UNION ALL SELECT request_id::text FROM account_deletions UNION ALL SELECT transaction_id FROM store_transactions`);
    const text = logs.join("\n");
    assert.ok(logs.length > 200);
    for (const { v } of rows) assert.ok(!text.includes(v), v);
    assert.ok(!/eyJ|Bearer|leaving|songwriter/.test(text));
    assert.match(text, /POST \/v1\/generate step_done/);
  });

  test("undoing this schema keeps the balances", async () => {
    const copy = await startDatabase(), pool = createPool({ connectionString: copy.url });
    try {
      await migrate(pool);
      await pool.query(`INSERT INTO accounts (id, app_account_token) VALUES ('11111111-1111-4111-8111-111111111111', '21111111-1111-4111-8111-111111111111')`);
      await pool.query(`INSERT INTO credit_balances (account_id, environment, balance) VALUES ('11111111-1111-4111-8111-111111111111', 'simulation', 3)`);
      await pool.query(`INSERT INTO operations (id, account_id, environment, project_id, state, expires_at, source, free_day)
        VALUES ('31111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111111', 'simulation', '41111111-1111-4111-8111-111111111111', 'reserved', now(), 'free', current_date)`);
      assert.equal(await rollback(pool, 5), "005_google_play.sql");
      assert.equal(await rollback(pool, 4), "004_credits_by_pack.sql");
      assert.equal(await rollback(pool, 3), "003_unused_sessions.sql");
      assert.equal(await rollback(pool, 2), "002_deletion_free_songs_steps.sql");
      assert.equal((await pool.query("SELECT balance FROM credit_balances")).rows[0].balance, 3);
      assert.deepEqual(await migrate(pool), ["002_deletion_free_songs_steps.sql", "003_unused_sessions.sql", "004_credits_by_pack.sql", "005_google_play.sql"]);
      assert.equal((await pool.query("SELECT balance FROM credit_balances")).rows[0].balance, 3);
    } finally {
      await pool.end();
      copy.stop();
    }
  });
});
