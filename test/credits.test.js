const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync, randomUUID } = require("node:crypto");
const express = require("express");
const { createCredits } = require("../credits");
const { createPool, migrate, rollback } = require("../credits/database");
const { auditBalances } = require("../credits/ledger");
const { sha256Hex } = require("../credits/jws");
const { PACKS } = require("../credits/config");
const { startDatabase, hasPostgres } = require("../credits-simulation/database");
const { createSimulation, makeChain } = require("../credits-simulation/providers");

const THREE = "com.promptmaschine.generations.3", FIVE = "com.promptmaschine.generations.5", TEN = "com.promptmaschine.generations.10";

describe("account credits", { skip: hasPostgres ? false : "PostgreSQL 17 is not installed", concurrency: false }, () => {
  let database, simulation, admin, clock = 0;
  const servers = [], logs = [];
  const now = () => Date.now() + clock;

  /// One proxy instance over the shared database; two of them stand for two deployed instances.
  async function startServer(options = {}) {
    const credits = createCredits({
      config: { database: { connectionString: database.url }, environments: ["simulation"], packs: PACKS,
        reservationMs: 30 * 60_000, sessionMs: 86_400_000, challengeMs: 600_000, ...options },
      providers: simulation.providers, appStore: simulation.appStore(), clientIp: req => req.get("X-Test-Caller") || randomUUID(),
      log: line => logs.push(line), now });
    const app = express();
    app.use(express.json());
    app.use("/v1", credits.router);
    const http = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const server = { credits, url: `http://127.0.0.1:${http.address().port}/v1`,
      async stop() { await new Promise(resolve => { http.close(resolve); http.closeAllConnections(); }); await credits.close(); } };
    servers.push(server);
    return server;
  }

  async function call(server, method, path, { session, body, headers } = {}) {
    const response = await fetch(server.url + path, { method,
      headers: { "Content-Type": "application/json", Connection: "close", ...(session && { Authorization: `Bearer ${session.sessionToken || session}` }), ...headers },
      body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => undefined) };
  }

  /// Signs a person in, as one phone does: a challenge, the provider's token for it, then our session.
  async function signIn(server, subject, { provider = "apple", token = {} } = {}) {
    const { body: { nonce } } = await call(server, "POST", "/auth/challenge");
    const identityToken = simulation.identityToken({ provider, subject, nonceHash: sha256Hex(nonce), ...token });
    return call(server, "POST", "/auth/session", { body: { provider, identityToken, nonce } });
  }
  const account = async (server, subject, options) => {
    const answer = await signIn(server, subject, options);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };

  const credits = async (server, session) => (await call(server, "GET", "/credits?environment=simulation", { session })).body;
  /// The bought credits alone, without the free song of the day that the same answer carries.
  const money = async (server, session) => { const { free, ...rest } = await credits(server, session); return rest; };
  const buy = (server, session, productId, more = {}) => {
    const purchase = simulation.purchase({ productId, appAccountToken: session.appAccountToken, purchaseDate: now(), ...more });
    return { purchase, sent: call(server, "POST", "/purchases", { session, body: { signedTransaction: simulation.signStoreData(purchase) } }) };
  };
  const reserve = (server, session, operationId = randomUUID(), projectId = randomUUID(), more = {}) =>
    call(server, "POST", "/operations", { session, body: { operationId, projectId, environment: "simulation", ...more } });
  const finish = (server, session, operationId, how) => call(server, "POST", `/operations/${operationId}/${how}`, { session });
  const notify = (server, options) => call(server, "POST", "/app-store/notifications", { body: { signedPayload: simulation.notification({ signedDate: now(), ...options }) } });
  /// Reserve and confirm one project.
  async function use(server, session) {
    const id = randomUUID();
    assert.equal((await reserve(server, session, id)).status, 200);
    assert.equal((await finish(server, session, id, "confirm")).body.operation.state, "confirmed");
    return id;
  }

  let one, two;
  before(async () => {
    database = await startDatabase();
    simulation = createSimulation({ now });
    admin = createPool({ connectionString: database.url });
    await migrate(admin);
    one = await startServer();
    two = await startServer();
  });
  after(async () => {
    const audit = await auditBalances(admin);
    for (const server of servers) await server.stop().catch(() => {});
    await admin.end();
    database.stop();
    // Every balance left by every test equals the sum of its ledger lines.
    assert.equal(audit.wrong, 0);
    assert.ok(audit.checked > 5);
  });

  // MARK: Identity

  test("an account is the provider's verified stable id, the same on two phones", async () => {
    const a = await account(one, "person-1"), b = await account(two, "person-1");
    assert.equal(a.accountId, b.accountId);
    assert.equal(a.appAccountToken, b.appAccountToken);
    assert.notEqual(a.sessionToken, b.sessionToken);
    assert.notEqual((await account(one, "person-1b")).accountId, a.accountId);
    // Google's id for someone is another identity, also when it is the same text.
    assert.notEqual((await account(one, "person-1", { provider: "google" })).accountId, a.accountId);
    const { rows } = await admin.query("SELECT * FROM accounts a JOIN account_identities i ON i.account_id = a.id WHERE a.id = $1", [a.accountId]);
    assert.ok(!JSON.stringify(rows).includes("@"), "no e-mail is stored");
  });

  test("twenty first sign-ins at once make one account", async () => {
    const sessions = await Promise.all(Array.from({ length: 20 }, (_, i) => account(i % 2 ? one : two, "first-time")));
    assert.equal(new Set(sessions.map(s => s.accountId)).size, 1);
  });

  test("a token that is forged, expired, for another app or replayed signs nobody in", async () => {
    const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const seconds = Math.floor(Date.now() / 1000);
    const bad = {
      "another key": { key: stranger },
      "unknown key id": { header: { kid: "other" } },
      "alg none": { header: { alg: "none" } },
      "alg HS256": { header: { alg: "HS256" } },
      expired: { claims: { exp: seconds - 120 } },
      "no expiry": { claims: { exp: undefined } },
      "issued in the future": { claims: { iat: seconds + 3600 } },
      "another issuer": { claims: { iss: "https://accounts.google.com" } },
      "another app": { claims: { aud: "com.other.app" } },
      "several apps": { claims: { aud: ["com.Traian.PromptMaschine.Prompt-Maschine"] } },
      "no subject": { claims: { sub: undefined } },
      "another nonce": { nonceHash: sha256Hex("other") },
      "no nonce": { nonceHash: undefined },
    };
    for (const [name, token] of Object.entries(bad)) {
      const answer = await signIn(one, "victim", { token });
      assert.equal(answer.status, 401, name);
      assert.equal(answer.body.sessionToken, undefined, name);
    }
    // A good token and nonce work once.
    const { body: { nonce } } = await call(one, "POST", "/auth/challenge");
    const body = { provider: "apple", nonce, identityToken: simulation.identityToken({ subject: "replay", nonceHash: sha256Hex(nonce) }) };
    const answers = await Promise.all([1, 2, 3, 4].map(i => call(i % 2 ? one : two, "POST", "/auth/session", { body })));
    assert.deepEqual(answers.map(a => a.status).sort(), [200, 401, 401, 401]);
    // A challenge made up by the app, or an old one.
    const invented = { provider: "apple", nonce: "x".repeat(43), identityToken: simulation.identityToken({ subject: "replay", nonceHash: sha256Hex("x".repeat(43)) }) };
    assert.equal((await call(one, "POST", "/auth/session", { body: invented })).body.error, "sign_in_expired");
  });

  test("an e-mail, a local id, guest or the app's shared key open nothing", async () => {
    for (const provider of ["guest", "email", "__proto__", "constructor", undefined, 5]) {
      const { body: { nonce } } = await call(one, "POST", "/auth/challenge");
      const answer = await call(one, "POST", "/auth/session", { body: { provider, nonce, id: "guest", email: "a@example.com", identityToken: simulation.identityToken({ subject: "x", nonceHash: sha256Hex(nonce) }) } });
      assert.equal(answer.status, 400, String(provider));
    }
    const key = { "X-App-Key": "unit-test-app-key" };
    for (const session of [undefined, "guest", "unit-test-app-key", "A".repeat(43)]) {
      for (const [method, path] of [["GET", "/credits?environment=simulation"], ["POST", "/purchases"], ["POST", "/operations"], ["POST", `/operations/${randomUUID()}/confirm`], ["POST", "/account/deletion"]]) {
        const answer = await call(one, method, path, { session, headers: key, body: method === "POST" ? {} : undefined });
        assert.equal(answer.status, 401, `${method} ${path}`);
        assert.equal(answer.body.error, "session_ended");
      }
    }
  });

  test("sign-ins are limited for one address; a signed-in account is not held up by its neighbours", async () => {
    const session = await account(one, "limit-neighbour"), headers = { "X-Test-Caller": `limited-${randomUUID()}` };
    const statuses = [];
    for (let i = 0; i < 31; i += 1) statuses.push((await call(one, "POST", "/auth/challenge", { headers })).status);
    assert.deepEqual(statuses, [...Array(30).fill(200), 429]);
    assert.equal((await call(one, "GET", "/credits?environment=simulation", { session, headers })).status, 200);
    assert.equal((await call(one, "POST", "/auth/challenge")).status, 200);
  });

  test("signing out ends one phone's session only; a session also ends by itself", async () => {
    const a = await account(one, "sign-out"), b = await account(one, "sign-out");
    assert.equal((await call(one, "DELETE", "/auth/session", { session: a })).status, 200);
    assert.equal((await credits(two, a)).error, "session_ended");
    assert.equal((await credits(two, b)).available, 0);
    clock = 86_400_000 + 1;
    try { assert.equal((await credits(two, b)).error, "session_ended"); } finally { clock = 0; }
    const { rows } = await admin.query("SELECT token_hash FROM sessions");
    assert.ok(!rows.some(r => r.token_hash.toString("utf8").includes(b.sessionToken)), "tokens are stored as hashes");
  });

  // MARK: Purchases

  test("packs add exactly 3, 5 and 10, and add up", async () => {
    const me = await account(one, "packs");
    for (const [productId, total] of [[THREE, 3], [FIVE, 8], [TEN, 18]]) {
      const { status, body } = await buy(one, me, productId).sent;
      assert.equal(status, 200);
      assert.equal(body.status, "credited");
      assert.equal(body.credits.available, total);
    }
    assert.equal((await buy(one, me, THREE, { quantity: 2 }).sent).body.credits.available, 24);
  });

  test("the same transaction is credited once, from any phone, account or instance", async () => {
    const me = await account(one, "once"), other = await account(two, "once-other");
    const signedTransaction = simulation.signStoreData(simulation.purchase({ productId: FIVE, appAccountToken: me.appAccountToken }));
    const answers = await Promise.all(Array.from({ length: 24 }, (_, i) =>
      call(i % 2 ? one : two, "POST", "/purchases", { session: i % 3 ? me : other, body: { signedTransaction } })));
    assert.ok(answers.every(a => a.status === 200));
    assert.ok(answers.filter((_, i) => i % 3).filter(a => a.body.status === "credited").length <= 1);
    // The other account is told only that the purchase is not its own, with no balance or id.
    for (const a of answers.filter((_, i) => i % 3 === 0)) assert.deepEqual(a.body, { status: "other_account" });
    assert.equal((await credits(one, me)).available, 5);
    assert.equal((await credits(one, other)).available, 0);
  });

  test("a purchase that is not ours, not signed by the store or not tied to an account adds nothing", async () => {
    const me = await account(one, "bad-purchase");
    const good = () => simulation.purchase({ productId: FIVE, appAccountToken: me.appAccountToken });
    const otherChain = makeChain(), unmarked = makeChain({ marks: false });
    const send = signedTransaction => call(one, "POST", "/purchases", { session: me, body: { signedTransaction } });
    const cases = {
      "another root": [simulation.signStoreData(good(), { by: otherChain }), 422],
      "our root sent with another signer": [simulation.signStoreData(good(), { by: { key: otherChain.key, x5c: simulation.chain.x5c } }), 422],
      "certificate not meant for store data": [simulation.signStoreData(good(), { by: unmarked }), 422],
      "a balance declared by the app": [undefined, 400],
      "not a token": ["a.b.c", 400],
      "another app": [simulation.signStoreData({ ...good(), bundleId: "com.other.app" }), 422],
      "a subscription": [simulation.signStoreData({ ...good(), productId: "com.promptmaschine.pro.monthly", type: "Auto-Renewable Subscription" }), 422],
      "an unknown pack": [simulation.signStoreData({ ...good(), productId: "com.promptmaschine.generations.1000" }), 422],
      "an inherited name": [simulation.signStoreData({ ...good(), productId: "constructor" }), 422],
      "the production store": [simulation.signStoreData({ ...good(), environment: "Production" }), 422],
      "the sandbox store": [simulation.signStoreData({ ...good(), environment: "Sandbox" }), 422],
      "quantity zero": [simulation.signStoreData({ ...good(), quantity: 0 }), 422],
      "half a pack": [simulation.signStoreData({ ...good(), quantity: 1.5 }), 422],
      "shared by family": [simulation.signStoreData({ ...good(), inAppOwnershipType: "FAMILY_SHARED" }), 422],
      "no account": [simulation.signStoreData({ ...good(), appAccountToken: undefined }), 422],
      "an unknown account": [simulation.signStoreData({ ...good(), appAccountToken: randomUUID() }), 422],
    };
    for (const [name, [signed, status]] of Object.entries(cases)) assert.equal((await send(signed)).status, status, name);
    const [head, , signature] = simulation.signStoreData(good()).split(".");
    const changed = Buffer.from(JSON.stringify({ ...good(), quantity: 10 })).toString("base64url");
    assert.equal((await send(`${head}.${changed}.${signature}`)).status, 422, "changed after signing");
    assert.equal((await credits(one, me)).available, 0);
  });

  // MARK: Generation rights

  test("the last credit, asked for by two phones for two songs at once, starts exactly one", async () => {
    for (let round = 0; round < 8; round += 1) {
      const a = await account(one, `last-${round}`), b = await account(two, `last-${round}`);
      await buy(one, a, THREE).sent;
      await use(one, a); await use(two, b);
      const answers = await Promise.all([reserve(one, a), reserve(two, b)]);
      assert.deepEqual(answers.map(r => r.status).sort(), [200, 409]);
      const refused = answers.find(r => r.status === 409), started = answers.find(r => r.status === 200);
      assert.equal(refused.body.error, "insufficient_credits");
      assert.equal(refused.body.credits.available, 0);
      assert.equal((await credits(one, a)).reserved, 1);
      await finish(two, b, started.body.operation.operationId, "confirm");
      assert.deepEqual(await money(one, a), { environment: "simulation", balance: 0, reserved: 0, available: 0 });
    }
  });

  test("sixty simultaneous requests over five credits reserve exactly five", async () => {
    const me = await account(one, "crowd");
    await buy(one, me, FIVE).sent;
    const answers = await Promise.all(Array.from({ length: 60 }, (_, i) => reserve(i % 2 ? one : two, me)));
    assert.equal(answers.filter(a => a.status === 200).length, 5);
    assert.ok(answers.filter(a => a.status !== 200).every(a => a.body.error === "insufficient_credits"));
  });

  test("repeated reserve, confirm and release change the balance once", async () => {
    const me = await account(one, "repeat");
    await buy(one, me, FIVE).sent;
    const id = randomUUID(), project = randomUUID();
    const reserved = await Promise.all(Array.from({ length: 10 }, (_, i) => reserve(i % 2 ? one : two, me, id, project)));
    assert.ok(reserved.every(r => r.status === 200 && r.body.operation.state === "reserved" && r.body.credits.available === 4));
    const confirmed = await Promise.all(Array.from({ length: 10 }, (_, i) => finish(i % 2 ? one : two, me, id, "confirm")));
    assert.ok(confirmed.every(r => r.status === 200 && r.body.operation.debited && r.body.credits.balance === 4));
    // A used right is not given back, and asking for the operation again only says what it is.
    const refused = await finish(one, me, id, "release");
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, "already_confirmed");
    assert.equal((await reserve(one, me, id, project)).body.operation.state, "confirmed");
    assert.equal((await call(two, "GET", `/operations/${id}`, { session: me })).body.operation.state, "confirmed");

    const dropped = randomUUID();
    await reserve(one, me, dropped);
    const released = await Promise.all(Array.from({ length: 10 }, (_, i) => finish(i % 2 ? one : two, me, dropped, "release")));
    assert.ok(released.every(r => r.status === 200 && r.body.credits.available === 4 && r.body.credits.reserved === 0));
  });

  test("a release that overtakes its reservation closes the attempt: nothing stays set aside", async () => {
    const me = await account(one, "overtaken"), other = await account(one, "overtaken-other");
    await buy(one, me, THREE).sent;
    const release = (server, session, id, projectId) => call(server, "POST", `/operations/${id}/release`, { session, body: { projectId, environment: "simulation" } });
    const id = randomUUID(), project = randomUUID();
    assert.equal((await release(two, me, id, project)).body.operation.state, "released");
    const late = await reserve(one, me, id, project);
    assert.equal(late.body.operation.state, "released");
    assert.equal(late.body.credits.available, 3);
    // The song itself can still be written, by its next attempt.
    const next = await reserve(one, me, randomUUID(), project);
    assert.equal(next.body.operation.state, "reserved");
    assert.equal((await release(one, me, next.body.operation.operationId, project)).body.credits.available, 3);
    // Together, in whichever order they arrive.
    for (let round = 0; round < 40; round += 1) {
      const attempt = randomUUID(), song = randomUUID();
      await Promise.all([reserve(one, me, attempt, song), release(two, me, attempt, song)]);
      assert.deepEqual(await money(one, me), { environment: "simulation", balance: 3, reserved: 0, available: 3 });
    }
    // Somebody else's attempt is still unknown to them.
    const mine = randomUUID();
    await reserve(one, me, mine);
    assert.equal((await release(one, other, mine, randomUUID())).status, 404);
    assert.equal((await credits(one, me)).reserved, 1);
    assert.equal((await finish(one, me, randomUUID(), "release")).status, 404);
  });

  test("one song takes a second credit only for a new version asked for", async () => {
    const me = await account(one, "same-song");
    await buy(one, me, THREE).sent;
    const project = randomUUID(), first = randomUUID();
    await reserve(one, me, first, project);
    assert.equal((await reserve(two, me, randomUUID(), project)).body.error, "project_busy");
    await finish(one, me, first, "confirm");
    assert.equal((await reserve(two, me, randomUUID(), project)).body.error, "project_already_paid");
    const again = await reserve(two, me, randomUUID(), project, { regeneration: true });
    assert.equal(again.status, 200);
    assert.equal(again.body.credits.available, 1);
  });

  test("another account cannot read, confirm, release or reuse an operation", async () => {
    const me = await account(one, "mine"), other = await account(one, "not-mine");
    await buy(one, me, THREE).sent; await buy(one, other, THREE).sent;
    const id = randomUUID(), project = randomUUID();
    await reserve(one, me, id, project);
    assert.equal((await call(one, "GET", `/operations/${id}`, { session: other })).status, 404);
    for (const how of ["confirm", "release"]) assert.equal((await finish(one, other, id, how)).status, 404);
    assert.equal((await reserve(one, other, id, project)).body.error, "operation_conflict");
    assert.equal((await reserve(one, me, id, randomUUID())).body.error, "operation_conflict");
    assert.equal((await credits(one, other)).available, 3);
  });

  test("an abandoned reservation comes back; confirmed late it uses a credit of its own pack, never another one", async () => {
    const me = await account(one, "late");
    await buy(one, me, THREE).sent;
    const late = randomUUID(), gone = randomUUID();
    await reserve(one, me, late); await reserve(one, me, gone);
    assert.equal((await credits(one, me)).available, 1);
    clock = 31 * 60_000;
    try {
      assert.deepEqual(await money(two, me), { environment: "simulation", balance: 3, reserved: 0, available: 3 });
      const confirmed = await finish(two, me, late, "confirm");
      assert.equal(confirmed.body.operation.debited, true);
      assert.equal(confirmed.body.credits.available, 2);
      await use(one, me); await use(one, me);
      // Its song is saved on the phone. Its own pack is used up, and a pack bought since does not pay for it: the song
      // stays, nothing is owed, the balance does not go below zero, and a person is told.
      assert.equal((await buy(one, me, FIVE).sent).body.credits.available, 5);
      const unpaid = await finish(one, me, gone, "confirm");
      assert.deepEqual([unpaid.status, unpaid.body.operation.state, unpaid.body.operation.debited, unpaid.body.credits.balance], [200, "confirmed", false, 5]);
      assert.equal((await finish(one, me, gone, "confirm")).body.credits.balance, 5);
      assert.deepEqual((await packs(me)).map(p => p.used), [3, 0]);
      const { rows: notes } = await admin.query("SELECT reason, credits FROM credit_reconciliations WHERE account_id = $1", [me.accountId]);
      assert.deepEqual(notes, [{ reason: "late_confirm_without_credit", credits: 1 }]);
    } finally { clock = 0; }
  });

  // MARK: Refunds

  test("a refund takes unused credits once, however often and from wherever it comes", async () => {
    const me = await account(one, "refund");
    const { purchase, sent } = buy(one, me, FIVE);
    await sent;
    await use(one, me); await use(one, me);
    const refund = { ...purchase, revocationDate: now(), revocationReason: 0 };
    const id = randomUUID(), signedDate = now() + 1000;
    const answers = await Promise.all([one, two, one, two].map(s => notify(s, { type: "REFUND", transaction: refund, id, signedDate })));
    assert.ok(answers.every(a => a.status === 200));
    // The same refund under a new notification id, and the refunded transaction sent by the phone.
    await notify(one, { type: "REFUND", transaction: refund, signedDate: signedDate + 5 });
    const sentAgain = await call(one, "POST", "/purchases", { session: me, body: { signedTransaction: simulation.signStoreData({ ...refund, signedDate: signedDate + 10 }) } });
    assert.equal(sentAgain.body.status, "refunded");
    assert.equal((await credits(one, me)).balance, 0, "3 unused credits are taken; the 2 used leave no debt");
    // The original transaction delivered again credits nothing.
    const replay = await call(two, "POST", "/purchases", { session: me, body: { signedTransaction: simulation.signStoreData(purchase) } });
    assert.equal(replay.body.status, "refunded");
    assert.equal((await buy(one, me, THREE).sent).body.credits.available, 3, "a later purchase is whole");
  });

  test("refund and reversal give the same balance in any order", async () => {
    const orders = [["buy", "refund", "reversed"], ["buy", "reversed", "refund"], ["refund", "buy", "reversed"], ["refund", "reversed", "buy"],
      ["reversed", "buy", "refund"], ["reversed", "refund", "buy"]];
    for (const order of orders) {
      const me = await account(one, `order-${order.join("-")}`);
      const purchase = simulation.purchase({ productId: FIVE, appAccountToken: me.appAccountToken });
      const steps = {
        buy: () => call(one, "POST", "/purchases", { session: me, body: { signedTransaction: simulation.signStoreData(purchase) } }),
        refund: () => notify(two, { type: "REFUND", transaction: { ...purchase, revocationDate: now() }, signedDate: now() + 1000 }),
        reversed: () => notify(one, { type: "REFUND_REVERSED", transaction: purchase, signedDate: now() + 60_000 }),
      };
      for (const step of order) assert.equal((await steps[step]()).status, 200);
      assert.equal((await credits(one, me)).available, 5, order.join(" → "));
    }
    const refunded = await account(one, "order-refund-first");
    const purchase = simulation.purchase({ productId: FIVE, appAccountToken: refunded.appAccountToken });
    await notify(one, { type: "REFUND", transaction: { ...purchase, revocationDate: now() } });
    assert.equal((await call(one, "POST", "/purchases", { session: refunded, body: { signedTransaction: simulation.signStoreData(purchase) } })).body.status, "refunded");
    assert.equal((await credits(one, refunded)).available, 0);
  });

  test("a refund waits for a running generation and takes its credit only if it comes back", async () => {
    for (const [how, left] of [["release", 0], ["confirm", 0]]) {
      const me = await account(one, `refund-running-${how}`);
      const { purchase, sent } = buy(one, me, THREE);
      await sent;
      const id = randomUUID();
      await reserve(one, me, id);
      await notify(one, { type: "REFUND", transaction: { ...purchase, revocationDate: now() } });
      assert.deepEqual(await money(one, me), { environment: "simulation", balance: 1, reserved: 1, available: 0 });
      await finish(one, me, id, how);
      assert.equal((await credits(one, me)).balance, left, how);
      assert.equal((await buy(one, me, FIVE).sent).body.credits.available, 5, "nothing is taken from a later purchase");
    }
  });

  test("a partial refund takes whole credits; a request for consumption data is not a refund", async () => {
    const me = await account(one, "partial");
    const { purchase, sent } = buy(one, me, TEN);
    await sent;
    for (const type of ["CONSUMPTION_REQUEST", "REFUND_DECLINED", "TEST"]) {
      assert.equal((await notify(one, { type, transaction: type === "TEST" ? undefined : purchase })).status, 200);
      assert.equal((await credits(one, me)).available, 10, type);
    }
    await notify(one, { type: "REFUND", transaction: { ...purchase, revocationDate: now(), revocationPercentage: 45_500 } });
    assert.equal((await credits(one, me)).available, 6);
  });

  test("a purchase announced only by the store reaches its account; forged notifications are refused", async () => {
    const me = await account(one, "announced");
    const purchase = simulation.purchase({ productId: THREE, appAccountToken: me.appAccountToken });
    await notify(one, { type: "ONE_TIME_CHARGE", transaction: purchase });
    assert.equal((await credits(one, me)).available, 3);
    const forged = simulation.signStoreData({ notificationType: "REFUND_REVERSED", notificationUUID: randomUUID(), data: { bundleId: "com.Traian.PromptMaschine.Prompt-Maschine", environment: "Simulation" } }, { by: makeChain() });
    assert.equal((await call(one, "POST", "/app-store/notifications", { body: { signedPayload: forged } })).status, 422);
    // For somebody unknown: noted, so that Apple does not send it for days.
    assert.equal((await notify(one, { type: "REFUND", transaction: { ...purchase, transactionId: "sim-x", appAccountToken: randomUUID(), revocationDate: now() } })).status, 200);
    assert.equal((await credits(one, me)).available, 3);
  });

  // MARK: Refunds by pack (migration 4)

  const bought = async (server, session, productId, more) => { const { purchase, sent } = buy(server, session, productId, more); await sent; return purchase; };
  const packs = async session => (await admin.query(
    "SELECT product_id, used, held, refund_taken, refund_outstanding, refund_late FROM store_transactions WHERE account_id = $1 ORDER BY purchased_at, transaction_id",
    [session.accountId])).rows;

  test("a refund takes only what is left of its own pack, and its reversal gives back only that, once", async () => {
    // Bought 5, used all 5, bought 3, the 5 refunded: the 3 stay. Nothing was taken, so the reversal gives nothing.
    const first = await account(one, "pack-used-up");
    const five = await bought(one, first, FIVE, { purchaseDate: now() - 60_000 });
    for (let i = 0; i < 5; i += 1) await use(one, first);
    await bought(one, first, THREE);
    await notify(one, { type: "REFUND", transaction: { ...five, revocationDate: now() }, signedDate: now() + 1000 });
    assert.deepEqual(await money(one, first), { environment: "simulation", balance: 3, reserved: 0, available: 3 });
    await notify(two, { type: "REFUND_REVERSED", transaction: five, signedDate: now() + 2000 });
    assert.equal((await credits(one, first)).balance, 3);

    // Bought 5, used 2, bought 3, the 5 refunded: its 3 unused go, the 3 stay. The reversal gives back those 3, once.
    const second = await account(one, "pack-partly-used");
    const other = await bought(one, second, FIVE, { purchaseDate: now() - 60_000 });
    await use(one, second); await use(one, second);
    await bought(one, second, THREE);
    const refund = { ...other, revocationDate: now() };
    await Promise.all([one, two, one].map(s => notify(s, { type: "REFUND", transaction: refund, signedDate: now() + 1000 })));
    assert.deepEqual(await money(one, second), { environment: "simulation", balance: 3, reserved: 0, available: 3 });
    assert.deepEqual((await packs(second)).map(p => [p.used, p.refund_taken]), [[2, 3], [0, 0]]);
    await notify(one, { type: "REFUND_REVERSED", transaction: other, signedDate: now() + 2000 });
    await notify(two, { type: "REFUND_REVERSED", transaction: other, signedDate: now() + 3000 });
    // An older refund, delivered late, changes nothing.
    await notify(two, { type: "REFUND", transaction: refund, signedDate: now() + 1500 });
    assert.equal((await credits(one, second)).balance, 6);
  });

  test("credits are used from the pack bought first; a refund never touches another pack", async () => {
    const me = await account(one, "oldest-first");
    const three = await bought(one, me, THREE, { purchaseDate: now() - 60_000 });
    const five = await bought(one, me, FIVE, { purchaseDate: now() - 30_000 });
    await use(one, me);
    assert.deepEqual((await packs(me)).map(p => [p.product_id, p.used]), [[THREE, 1], [FIVE, 0]]);
    await notify(one, { type: "REFUND", transaction: { ...five, revocationDate: now() } });
    assert.equal((await credits(one, me)).balance, 2, "the 5 bought later go whole; the 2 left of the 3 stay");
    await notify(two, { type: "REFUND", transaction: { ...three, revocationDate: now() } });
    assert.equal((await credits(one, me)).balance, 0);
    assert.equal((await reserve(one, me)).body.error, "insufficient_credits");
  });

  test("a credit set aside keeps its pack: after that pack's refund it goes to the refund, never back to the balance", async () => {
    for (const how of ["release", "confirm"]) {
      const me = await account(one, `held-origin-${how}`);
      const three = await bought(one, me, THREE, { purchaseDate: now() - 60_000 });
      const id = randomUUID();
      await reserve(one, me, id);
      await bought(one, me, FIVE);
      await notify(one, { type: "REFUND", transaction: { ...three, revocationDate: now() } });
      assert.deepEqual(await money(one, me), { environment: "simulation", balance: 6, reserved: 1, available: 5 }, how);
      await finish(one, me, id, how);
      assert.deepEqual(await money(one, me), { environment: "simulation", balance: 5, reserved: 0, available: 5 }, how);
      // Given back after the refund: the refund takes it. Used by its song: it stays used, with no debt.
      assert.deepEqual((await packs(me)).map(p => [p.used, p.held, p.refund_taken, p.refund_outstanding]),
        [[how === "confirm" ? 1 : 0, 0, how === "confirm" ? 2 : 3, 0], [0, 0, 0, 0]], how);
    }
  });

  test("two phones and a refund at once: each credit of the refunded pack is used or taken back once, the other pack is untouched", async () => {
    const me = await account(one, "refund-race");
    const five = await bought(one, me, FIVE, { purchaseDate: now() - 60_000 });
    await bought(one, me, THREE, { purchaseDate: now() - 30_000 });
    await Promise.all([
      use(one, me), use(two, me), use(one, me),
      notify(two, { type: "REFUND", transaction: { ...five, revocationDate: now() } }),
    ]);
    const [refunded, later] = await packs(me);
    assert.equal(refunded.used + refunded.refund_taken, 5);
    assert.deepEqual([refunded.held, later.refund_taken], [0, 0]);
    assert.equal((await credits(one, me)).balance, 3 - later.used);
  });

  test("a song confirmed after its reservation ran out keeps its pack: the same end as in time, and the later pack keeps its 5", async () => {
    // Pack A of 3, one credit set aside for a song, then pack B of 5, then A refunded whole while the song runs: the
    // refund takes A's 2 free credits and waits for the third.
    const start = async name => {
      const me = await account(one, name);
      const three = await bought(one, me, THREE, { purchaseDate: now() - 60_000 });
      const id = randomUUID();
      assert.equal((await reserve(one, me, id)).status, 200);
      await bought(one, me, FIVE);
      await notify(one, { type: "REFUND", transaction: { ...three, revocationDate: now() }, signedDate: now() + 1000 });
      assert.deepEqual(await money(one, me), { environment: "simulation", balance: 6, reserved: 1, available: 5 }, name);
      return { me, three, id };
    };
    const state = async me => (await packs(me)).map(p => [p.used, p.held, p.refund_taken]);
    const reversed = (three, signedDate) => notify(two, { type: "REFUND_REVERSED", transaction: three, signedDate });

    // In time: the song uses A's credit, the refund keeps 2; reversed, they come back. A has 2 free, B 5: balance 7.
    const inTime = await start("late-origin-in-time");
    await finish(one, inTime.me, inTime.id, "confirm");
    assert.deepEqual(await state(inTime.me), [[1, 0, 2], [0, 0, 0]]);
    assert.equal((await credits(one, inTime.me)).balance, 5);
    await reversed(inTime.three, now() + 2000);
    assert.equal((await credits(one, inTime.me)).balance, 7);
    assert.deepEqual(await state(inTime.me), [[1, 0, 0], [0, 0, 0]]);

    const late = await start("late-origin-late"), first = await start("late-origin-reversed-first");
    clock = 31 * 60_000;
    try {
      // The reservation ran out: the refund took A's third credit. B keeps its 5.
      assert.deepEqual(await money(one, late.me), { environment: "simulation", balance: 5, reserved: 0, available: 5 });
      assert.deepEqual(await state(late.me), [[0, 0, 3], [0, 0, 0]]);
      // Confirmed late, from both phones, again and again: the refund gives that credit to its song, as in time, once.
      for (let i = 0; i < 4; i += 1) {
        const confirmed = await finish(i % 2 ? two : one, late.me, late.id, "confirm");
        assert.deepEqual([confirmed.status, confirmed.body.operation.state, confirmed.body.operation.debited, confirmed.body.credits.balance],
          [200, "confirmed", true, 5]);
      }
      assert.deepEqual(await state(late.me), [[1, 0, 2], [0, 0, 0]]);
      assert.equal((await admin.query("SELECT pack_transaction_id FROM operations WHERE id = $1", [late.id])).rows[0].pack_transaction_id,
        late.three.transactionId, "it keeps its pack");
      // Then reversed, twice: the same as in time.
      await reversed(late.three, now() + 2000);
      await reversed(late.three, now() + 3000);
      assert.equal((await credits(one, late.me)).balance, 7);
      assert.deepEqual(await state(late.me), [[1, 0, 0], [0, 0, 0]]);

      // Reversed before the late confirm: A has its 3 again, and the song uses one of them. The same end.
      await reversed(first.three, now() + 2000);
      assert.equal((await credits(one, first.me)).balance, 8);
      assert.equal((await finish(two, first.me, first.id, "confirm")).body.credits.balance, 7);
      assert.deepEqual(await state(first.me), [[1, 0, 0], [0, 0, 0]]);
      const { rows } = await admin.query("SELECT count(*)::int AS n FROM credit_reconciliations WHERE account_id = ANY($1)",
        [[inTime.me.accountId, late.me.accountId, first.me.accountId]]);
      assert.equal(rows[0].n, 0, "nothing for a person to look at");
    } finally { clock = 0; }
  });

  test("a partial refund and a late confirm: the song keeps the credit it used, the refund the rest, also when it comes again", async () => {
    const me = await account(one, "late-partial");
    const three = await bought(one, me, THREE);
    await use(one, me);
    const id = randomUUID();
    await reserve(one, me, id);
    // 2 of the 3 refunded: the free one is taken, the one set aside is waited for.
    const refund = { ...three, revocationDate: now(), revocationPercentage: 66_667 };
    await notify(one, { type: "REFUND", transaction: refund, signedDate: now() + 1000 });
    assert.deepEqual(await money(one, me), { environment: "simulation", balance: 1, reserved: 1, available: 0 });
    const state = async () => (await packs(me)).map(p => [p.used, p.held, p.refund_taken]);
    clock = 31 * 60_000;
    try {
      assert.equal((await credits(one, me)).balance, 0);
      assert.deepEqual(await state(), [[1, 0, 2]]);
      const confirmed = await finish(two, me, id, "confirm");
      assert.deepEqual([confirmed.body.operation.debited, confirmed.body.credits.balance], [true, 0]);
      assert.deepEqual(await state(), [[2, 0, 1]], "as if confirmed in time");
      // The same refund again changes nothing; its reversal gives back the 1 it still has.
      await notify(two, { type: "REFUND", transaction: refund, signedDate: now() + 2000 });
      assert.deepEqual([(await credits(one, me)).balance, await state()], [0, [[2, 0, 1]]]);
      await notify(one, { type: "REFUND_REVERSED", transaction: three, signedDate: now() + 3000 });
      assert.deepEqual([(await credits(one, me)).balance, await state()], [1, [[2, 0, 0]]]);
    } finally { clock = 0; }
  });

  test("a right given back is final: a confirm afterwards uses nothing and is answered, so the phone stops sending it", async () => {
    const me = await account(one, "released-final");
    await bought(one, me, FIVE);
    const release = (id, projectId) => call(two, "POST", `/operations/${id}/release`, { session: me, body: { projectId, environment: "simulation" } });
    // Given back after it was set aside.
    const given = randomUUID();
    await reserve(one, me, given);
    await finish(one, me, given, "release");
    // Given back before it was asked for.
    const early = randomUUID(), project = randomUUID();
    await release(early, project);
    assert.equal((await reserve(one, me, early, project)).body.operation.state, "released");
    // Ran out, then given back.
    const ranOut = randomUUID();
    await reserve(one, me, ranOut);
    clock = 31 * 60_000;
    try {
      await finish(one, me, ranOut, "release");
      for (const id of [given, early, ranOut]) {
        for (const server of [one, two]) {
          const confirmed = await finish(server, me, id, "confirm");
          assert.deepEqual([confirmed.status, confirmed.body.operation.state, confirmed.body.operation.debited], [200, "released", false]);
        }
      }
      assert.deepEqual(await money(one, me), { environment: "simulation", balance: 5, reserved: 0, available: 5 });
      assert.deepEqual((await packs(me)).map(p => [p.used, p.held]), [[0, 0]]);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM credit_reconciliations WHERE account_id = $1", [me.accountId])).rows[0].n, 0);
    } finally { clock = 0; }
  });

  // Pack A of 3 and pack B of 5. Song X is set aside at minute 0 and song Y at minute 10, both from A; at minute 15 two
  // of A's 3 credits are refunded (revocationPercentage 66667): the refund takes A's free credit and waits for one of
  // the two held. A pack's state below is [used, held, refund_taken, refund_outstanding].
  const packState = async me => (await packs(me)).map(p => [p.used, p.held, p.refund_taken, p.refund_outstanding]);
  async function twoSongsAndARefund(name) {
    clock = 0;
    const me = await account(one, name);
    const three = await bought(one, me, THREE, { purchaseDate: now() - 60_000 });
    await bought(one, me, FIVE);
    const x = randomUUID(), y = randomUUID();
    assert.equal((await reserve(one, me, x)).status, 200);
    clock = 10 * 60_000;
    assert.equal((await reserve(two, me, y)).status, 200);
    clock = 15 * 60_000;
    await notify(one, { type: "REFUND", transaction: { ...three, revocationDate: now(), revocationPercentage: 66_667 }, signedDate: now() });
    assert.deepEqual(await money(one, me), { environment: "simulation", balance: 7, reserved: 2, available: 5 }, name);
    assert.deepEqual(await packState(me), [[0, 2, 1, 1], [0, 0, 0, 0]], name);
    return { me, three, x, y };
  }
  /// REFUND_REVERSED, delivered twice: the balance after it.
  async function reversedTwice({ me, three }) {
    await notify(two, { type: "REFUND_REVERSED", transaction: three, signedDate: now() + 60_000 });
    await notify(one, { type: "REFUND_REVERSED", transaction: three, signedDate: now() + 120_000 });
    return (await credits(one, me)).balance;
  }
  const notesOf = async runs => (await admin.query("SELECT count(*)::int AS n FROM credit_reconciliations WHERE account_id = ANY($1)",
    [runs.map(run => run.me.accountId)])).rows[0].n;

  test("a partial refund and two songs of its pack: X confirmed late leaves the refund waiting for Y, as confirmed in time", async () => {
    const runs = [];
    try {
      for (const how of ["release", "confirm"]) {
        // In time: X is confirmed at minute 20; the refund still waits for Y.
        const inTime = await twoSongsAndARefund(`two-songs-in-time-${how}`);
        runs.push(inTime);
        clock = 20 * 60_000;
        assert.equal((await finish(one, inTime.me, inTime.x, "confirm")).body.credits.balance, 6);
        assert.deepEqual(await packState(inTime.me), [[1, 1, 1, 1], [0, 0, 0, 0]]);

        // Late: X ran out at minute 30 and the refund took its credit; at 31 its phone confirms it, again and again, from
        // both phones. The refund gives that credit to the song and waits for Y again: the same state as in time.
        const late = await twoSongsAndARefund(`two-songs-late-${how}`);
        runs.push(late);
        clock = 31 * 60_000;
        assert.deepEqual(await money(one, late.me), { environment: "simulation", balance: 6, reserved: 1, available: 5 });
        assert.deepEqual(await packState(late.me), [[0, 1, 2, 0], [0, 0, 0, 0]]);
        assert.equal((await packs(late.me))[0].refund_late, 1);
        for (let i = 0; i < 3; i += 1) {
          const confirmed = await finish(i % 2 ? one : two, late.me, late.x, "confirm");
          assert.deepEqual([confirmed.status, confirmed.body.operation.debited, confirmed.body.credits.balance, confirmed.body.credits.available],
            [200, true, 6, 5]);
        }
        assert.deepEqual(await packState(late.me), [[1, 1, 1, 1], [0, 0, 0, 0]], "the refund waits for Y again");
        assert.equal((await packs(late.me))[0].refund_late, 0);

        // Y given back at minute 32 (the refund takes it) or confirmed (it stays used), twice. B keeps its 5 throughout.
        clock = 32 * 60_000;
        for (const run of [inTime, late]) {
          await finish(two, run.me, run.y, how);
          await finish(one, run.me, run.y, how);
          assert.deepEqual(await money(one, run.me), { environment: "simulation", balance: 5, reserved: 0, available: 5 }, how);
          assert.deepEqual(await packState(run.me), [how === "release" ? [1, 0, 2, 0] : [2, 0, 1, 0], [0, 0, 0, 0]], how);
          // Reversed: A has back what its refund took (2 when Y was given back, 1 when Y was used), B its 5.
          assert.equal(await reversedTwice(run), how === "release" ? 7 : 6, how);
          assert.deepEqual(await packState(run.me), [how === "release" ? [1, 0, 0, 0] : [2, 0, 0, 0], [0, 0, 0, 0]], how);
        }
      }

      // Y given back before X's late confirm: the refund has its 2 and Y's credit is free. A new song meanwhile takes B's
      // credit, not that one, which X's song then uses. The same end.
      const first = await twoSongsAndARefund("two-songs-y-given-back-first");
      runs.push(first);
      clock = 31 * 60_000;
      await finish(two, first.me, first.y, "release");
      assert.deepEqual(await packState(first.me), [[0, 0, 2, 0], [0, 0, 0, 0]]);
      const meanwhile = randomUUID();
      assert.equal((await reserve(two, first.me, meanwhile)).status, 200);
      assert.deepEqual(await packState(first.me), [[0, 0, 2, 0], [0, 1, 0, 0]], "the new song takes B's credit");
      assert.equal((await finish(one, first.me, first.x, "confirm")).body.operation.debited, true);
      await finish(two, first.me, meanwhile, "release");
      assert.deepEqual(await money(one, first.me), { environment: "simulation", balance: 5, reserved: 0, available: 5 });
      assert.deepEqual(await packState(first.me), [[1, 0, 2, 0], [0, 0, 0, 0]]);
      assert.equal((await packs(first.me))[0].refund_late, 0);
      assert.equal(await reversedTwice(first), 7);

      // X ran out and is then given back by its phone: final, the refund keeps that credit; Y is used. As in time.
      const given = await twoSongsAndARefund("two-songs-x-given-back");
      runs.push(given);
      clock = 31 * 60_000;
      await finish(one, given.me, given.x, "release");
      const after = await finish(two, given.me, given.x, "confirm");
      assert.deepEqual([after.status, after.body.operation.state, after.body.operation.debited], [200, "released", false]);
      assert.equal((await packs(given.me))[0].refund_late, 0);
      await finish(two, given.me, given.y, "confirm");
      assert.deepEqual(await money(one, given.me), { environment: "simulation", balance: 5, reserved: 0, available: 5 });
      assert.deepEqual(await packState(given.me), [[1, 0, 2, 0], [0, 0, 0, 0]]);

      assert.equal(await notesOf(runs), 0, "nothing for a person to look at");
      assert.equal((await auditBalances(admin)).wrong, 0);
    } finally { clock = 0; }
  });

  test("two songs of one pack run out at different times: whichever is confirmed first, the end is that of both in time", async () => {
    const runs = [];
    try {
      for (const order of [["x", "y"], ["y", "x"]]) {
        const run = await twoSongsAndARefund(`two-run-out-${order.join("-")}`);
        runs.push(run);
        clock = 31 * 60_000;
        assert.equal((await credits(one, run.me)).balance, 6);
        assert.deepEqual(await packState(run.me), [[0, 1, 2, 0], [0, 0, 0, 0]], "X ran out: the refund took its credit");
        clock = 41 * 60_000;
        assert.deepEqual(await money(one, run.me), { environment: "simulation", balance: 6, reserved: 0, available: 6 });
        assert.deepEqual(await packState(run.me), [[0, 0, 2, 0], [0, 0, 0, 0]], "Y ran out: the refund had its 2, Y's credit is free");
        assert.equal((await packs(run.me))[0].refund_late, 1);
        for (const name of order) {
          const confirmed = await finish(two, run.me, run[name], "confirm");
          assert.equal(confirmed.body.operation.debited, true, order.join(" "));
        }
        for (const name of order) await finish(one, run.me, run[name], "confirm");
        // Both used, the refund has the one left: as if both had been confirmed in time. B keeps its 5.
        assert.deepEqual(await money(one, run.me), { environment: "simulation", balance: 5, reserved: 0, available: 5 }, order.join(" "));
        assert.deepEqual(await packState(run.me), [[2, 0, 1, 0], [0, 0, 0, 0]], order.join(" "));
        assert.equal((await packs(run.me))[0].refund_late, 0);
        assert.equal(await reversedTwice(run), 6, order.join(" "));
      }
      assert.equal(await notesOf(runs), 0);
    } finally { clock = 0; }
  });

  test("a refund that comes after a reservation ran out cannot tell whose credits it took: the late song is noted with its operation", async () => {
    clock = 0;
    const me = await account(one, "refund-after-run-out");
    const three = await bought(one, me, THREE, { purchaseDate: now() - 60_000 });
    await bought(one, me, FIVE);
    const x = randomUUID();
    await reserve(one, me, x);
    clock = 31 * 60_000;
    try {
      assert.equal((await credits(one, me)).available, 8);
      await notify(one, { type: "REFUND", transaction: { ...three, revocationDate: now() }, signedDate: now() });
      assert.deepEqual(await packState(me), [[0, 0, 3, 0], [0, 0, 0, 0]], "all of A's 3 were free: the refund took them");
      // Its song is saved: it stays, B does not pay, nothing is owed, and a person is told which operation it was.
      const late = await finish(two, me, x, "confirm");
      assert.deepEqual([late.status, late.body.operation.state, late.body.operation.debited, late.body.credits.balance], [200, "confirmed", false, 5]);
      assert.equal((await finish(one, me, x, "confirm")).body.credits.balance, 5);
      assert.deepEqual(await packState(me), [[0, 0, 3, 0], [0, 0, 0, 0]]);
      const { rows: notes } = await admin.query(
        "SELECT reason, credits, transaction_id, operation_id FROM credit_reconciliations WHERE account_id = $1", [me.accountId]);
      assert.deepEqual(notes, [{ reason: "late_confirm_without_credit", credits: 1, transaction_id: three.transactionId, operation_id: x }]);
      // Also found from the pack: a credit operation confirmed without a debit.
      const { rows: songs } = await admin.query(
        "SELECT id FROM operations WHERE account_id = $1 AND pack_transaction_id = $2 AND source = 'credit' AND state = 'confirmed' AND NOT debited",
        [me.accountId, three.transactionId]);
      assert.deepEqual(songs.map(song => song.id), [x]);
      // Reversed: A's 3 come back, 8. Confirmed in time it would be 7: that one credit is what the note is about.
      assert.equal(await reversedTwice({ me, three }), 8);
    } finally { clock = 0; }
  });

  test("credits from before migration 4 are a pool: spent first, and a refund of their pack takes nothing by itself and is noted", async () => {
    const copy = await startDatabase(), pool = createPool({ connectionString: copy.url });
    let server;
    try {
      await migrate(pool);
      server = await startServer({ database: { connectionString: copy.url } });
      const me = await account(server, "before-004");
      assert.equal(await rollback(pool, 5), "005_google_play.sql");
      await rollback(pool, 4);
      // As the version before left it: 5 bought, 1 used, nothing recorded about which pack the 1 came from.
      const old = simulation.purchase({ productId: FIVE, appAccountToken: me.appAccountToken, purchaseDate: now() - 86_400_000 });
      await pool.query(`INSERT INTO credit_balances (account_id, environment, balance) VALUES ($1, 'simulation', 4)`, [me.accountId]);
      await pool.query(`INSERT INTO store_transactions (environment, transaction_id, account_id, product_id, quantity, credits, purchased_at)
        VALUES ('simulation', $1, $2, $3, 1, 5, $4)`, [old.transactionId, me.accountId, FIVE, new Date(old.purchaseDate)]);
      await pool.query(`INSERT INTO ledger_entries (account_id, environment, kind, credits, entry_key) VALUES
        ($1, 'simulation', 'purchase', 5, $2), ($1, 'simulation', 'debit', -1, $3)`,
        [me.accountId, `purchase:simulation:${old.transactionId}`, `debit:${randomUUID()}`]);
      assert.deepEqual(await migrate(pool), ["004_credits_by_pack.sql", "005_google_play.sql"]);
      const { rows: [kept] } = await pool.query("SELECT balance, pooled, pooled_held FROM credit_balances WHERE account_id = $1", [me.accountId]);
      assert.deepEqual(kept, { balance: 4, pooled: 4, pooled_held: 0 });

      const three = await bought(server, me, THREE);
      const id = await use(server, me);
      assert.equal((await pool.query("SELECT pack_transaction_id FROM operations WHERE id = $1", [id])).rows[0].pack_transaction_id, null, "the pool is spent first");
      await notify(server, { type: "REFUND", transaction: { ...old, revocationDate: now() } });
      assert.equal((await credits(server, me)).balance, 6, "a refund of a pooled pack takes nothing by itself");
      const { rows: notes } = await pool.query("SELECT reason, credits FROM credit_reconciliations WHERE account_id = $1", [me.accountId]);
      assert.deepEqual(notes, [{ reason: "refund_of_pooled_pack", credits: 5 }]);
      await notify(server, { type: "REFUND", transaction: { ...three, revocationDate: now() } });
      assert.equal((await credits(server, me)).balance, 3, "a pack bought after the migration is refunded by its own credits");
      const audit = await auditBalances(pool);
      assert.deepEqual([audit.wrong, audit.reconcile], [0, 1]);

      // Undoing migration 4 waits until a person has closed the notes, then keeps every balance.
      await server.stop(); server = undefined;
      assert.equal(await rollback(pool, 5), "005_google_play.sql");
      await assert.rejects(rollback(pool, 4), /open notes/);
      await pool.query("UPDATE credit_reconciliations SET resolved_at = now(), note = 'test'");
      assert.equal(await rollback(pool, 4), "004_credits_by_pack.sql");
      assert.equal((await pool.query("SELECT balance FROM credit_balances WHERE account_id = $1", [me.accountId])).rows[0].balance, 3);
    } finally {
      if (server) await server.stop().catch(() => {});
      await pool.end();
      copy.stop();
    }
  });

  // MARK: Durability

  test("the balance survives a restart of the server and of the database; the purchase is not credited again", async () => {
    const me = await account(one, "restart");
    const { purchase, sent } = buy(one, me, FIVE);
    await sent;
    for (let i = 0; i < 3; i += 1) await use(one, me);
    const running = randomUUID();
    await reserve(one, me, running);
    const third = await startServer();
    await third.stop();
    database.restart();
    const again = await startServer();
    assert.deepEqual(await money(again, me), { environment: "simulation", balance: 2, reserved: 1, available: 1 });
    const replay = await call(again, "POST", "/purchases", { session: me, body: { signedTransaction: simulation.signStoreData(purchase) } });
    assert.equal(replay.body.status, "already_credited");
    assert.equal((await finish(again, me, running, "release")).body.credits.available, 2);
    // The other instances recover their connections by themselves.
    assert.equal((await credits(two, me)).available, 2);
  });

  test("a database that does not answer is 'try again', and nothing is half done", async () => {
    const me = await account(one, "down");
    await buy(one, me, THREE).sent;
    const lonely = await startServer();
    await lonely.credits.close();
    const id = randomUUID();
    const answer = await reserve(lonely, me, id);
    assert.equal(answer.status, 503);
    assert.equal(answer.body.error, "credits_unavailable");
    assert.equal((await call(one, "GET", `/operations/${id}`, { session: me })).status, 404);
    assert.equal((await credits(one, me)).available, 3);
  });

  test("the database itself refuses a negative balance and a changed ledger line", async () => {
    const me = await account(one, "guards");
    await buy(one, me, THREE).sent;
    await assert.rejects(admin.query("UPDATE credit_balances SET balance = -1 WHERE account_id = $1", [me.accountId]), /check constraint/);
    await assert.rejects(admin.query("UPDATE credit_balances SET reserved = 4 WHERE account_id = $1", [me.accountId]), /check constraint/);
    await assert.rejects(admin.query("UPDATE ledger_entries SET credits = 100 WHERE account_id = $1", [me.accountId]), /cannot be changed/);
    await assert.rejects(admin.query("DELETE FROM ledger_entries WHERE account_id = $1", [me.accountId]), /cannot be changed/);
  });

  test("logs carry no account, token, transaction or song id", async () => {
    const { rows } = await admin.query(`SELECT id::text AS v FROM accounts UNION ALL SELECT app_account_token::text FROM accounts
      UNION ALL SELECT transaction_id FROM store_transactions UNION ALL SELECT id::text FROM operations UNION ALL SELECT project_id::text FROM operations
      UNION ALL SELECT subject FROM account_identities`);
    const text = logs.join("\n");
    assert.ok(logs.length > 300);
    for (const { v } of rows) assert.ok(!text.includes(v), v);
    assert.ok(!/eyJ|Bearer/.test(text));
    assert.match(text, /POST \/operations\/:id\/confirm ok/);
  });

  test("migrations apply once, notice a changed file and can be undone", async () => {
    const copy = await startDatabase();
    const pool = createPool({ connectionString: copy.url });
    try {
      const [a, b] = await Promise.all([migrate(pool), migrate(pool)]);
      assert.deepEqual([...a, ...b], ["001_account_credits.sql", "002_deletion_free_songs_steps.sql", "003_unused_sessions.sql", "004_credits_by_pack.sql", "005_google_play.sql"]);
      assert.deepEqual(await migrate(pool), []);
      await pool.query("UPDATE schema_migrations SET checksum = 'other'");
      await assert.rejects(migrate(pool), /changed after it was applied/);
      await assert.rejects(rollback(pool, 1), /not the last one/);
      assert.equal(await rollback(pool, 5), "005_google_play.sql");
      assert.equal(await rollback(pool, 4), "004_credits_by_pack.sql");
      assert.equal(await rollback(pool, 3), "003_unused_sessions.sql");
      assert.equal(await rollback(pool, 2), "002_deletion_free_songs_steps.sql");
      assert.equal(await rollback(pool, 1), "001_account_credits.sql");
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'")).rows[0].n, 1);
      assert.deepEqual(await migrate(pool), ["001_account_credits.sql", "002_deletion_free_songs_steps.sql", "003_unused_sessions.sql", "004_credits_by_pack.sql", "005_google_play.sql"]);
    } finally {
      await pool.end();
      copy.stop();
    }
  });
});
