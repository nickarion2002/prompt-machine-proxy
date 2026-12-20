const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID, createHash } = require("node:crypto");
const express = require("express");
const { createPool, migrate, rollback } = require("../credits/database");
const { startDatabase, hasPostgres } = require("../credits-simulation/database");
const { createLedger, auditBalances } = require("../credits/ledger");
const { createRouter } = require("../credits/routes");
const { createPlay } = require("../credits/google-play");
const { PACKAGE, playConfig } = require("../credits/play-api");

test("Play is off by default and requires an independent signing identity for pushes", () => {
  assert.equal(playConfig({}), null);
  assert.throws(() => playConfig({ CREDITS_PLAY_ENABLED: "true" }), /configuration/);
});

test("Android purchases with PostgreSQL and simulated Google responses", { skip: !hasPostgres }, async t => {
  const db = await startDatabase();
  const pool = createPool({ connectionString: db.url });
  t.after(async () => { await pool.end(); db.stop(); });
  await migrate(pool);
  await t.test("migration 005 grants no delete and no receipt key changes to the application", async () => {
    const { readFileSync } = require("node:fs");
    const { join } = require("node:path");
    await pool.query("CREATE ROLE pm_credits_app NOLOGIN");
    await pool.query(readFileSync(join(__dirname, "../credits/roles/005_pm_credits_app.sql"), "utf8"));
    const { rows: [rights] } = await pool.query(`SELECT
      has_table_privilege('pm_credits_app','play_receipts','DELETE') AS can_delete,
      has_column_privilege('pm_credits_app','play_receipts','receipt_id','UPDATE') AS can_rewrite,
      has_column_privilege('pm_credits_app','play_receipts','pending_ack','UPDATE') AS can_ack`);
    assert.deepEqual(rights,{can_delete:false,can_rewrite:false,can_ack:true});
  });
  const ledger = createLedger(pool, { challengeMs: 300000, sessionMs: 3600000, reservationMs: 300000 });
  async function user() {
    const nonceHash = createHash("sha256").update(await ledger.createChallenge()).digest("hex");
    return ledger.signIn({ provider: "google", subject: randomUUID(), nonceHash });
  }
  const a = await user(), b = await user();
  const purchases = new Map(), acknowledgements = [], logs = [], pages = [];
  const config = { tokenKey: randomBytes(32), email: "push@test.invalid", audience: "https://proxy.invalid/v1/google-play/notifications",
    subscription: "projects/pm/subscriptions/test" };
  const environments = ["production","sandbox"];
  const claims = { iss: "https://accounts.google.com", email_verified: true, email: config.email, aud: config.audience };
  let failing = false;
  const api = {
    read: async (name, key) => purchases.get(key),
    acknowledge: async (name,key) => { if (failing) throw new Error(); acknowledgements.push(key); },
    verify: async s => s === "valid" ? claims : { ...claims, email: "wrong" },
    voids: async (start,end,token) => { pages.push(token); return token ? {} : { voidedPurchases: voided, tokenPagination: { nextPageToken: "next" } }; },
  };
  const voided = [];
  const options = { pool, ledger, api, config, environments, log: msg => logs.push(msg) };
  const play = createPlay(options);
  function item(n, overrides = {}) {
    const productId = "prompt_maschine_generations_" + n, purchaseToken = randomUUID();
    purchases.set(purchaseToken, { productId, purchaseToken, purchaseState: 0, purchaseTimeMillis: String(Date.now()),
      acknowledgementState: 0, consumptionState: 0, obfuscatedExternalAccountId: a.appAccountToken, orderId: randomUUID(), ...overrides });
    return { packageName: PACKAGE, productId, purchaseToken };
  }
  const balance = async (user = a, env = "production") => (await ledger.balance(user.accountId,env)).available;
  const send = (i, u = a) => play.purchase(u.accountId, i);
  const notify = (i, refundType = 1, bearer = "valid", event = {}) => play.notification("Bearer " + bearer, {
    subscription: config.subscription, message: { data: Buffer.from(JSON.stringify({ packageName: PACKAGE, eventTimeMillis: String(Date.now()),
      voidedPurchaseNotification: { purchaseToken: i.purchaseToken, refundType, productType: 2 }, ...event })).toString("base64") } });
  const three = item(3), five = item(5), ten = item(10);

  await t.test("same purchase delivered concurrently twelve times credits and acknowledges once", async () => {
    const results = await Promise.all(Array.from({length:12}, () => send(three)));
    assert.equal(results.filter(r => r.status === "credited").length,1);
    assert.equal(results.filter(r => r.status === "already_credited").length,11);
    assert.equal(await balance(),3);
    assert.deepEqual(acknowledgements,[three.purchaseToken]);
  });
  await t.test("Google selects the recipient, price tier and environment", async () => {
    assert.deepEqual(await send(five,b), { status: "other_account", environment: "production" });
    assert.equal(await balance(b),0);
    assert.equal((await send({...ten,credits:999,environment:"sandbox"})).credits.available,18);
    assert.equal(await balance(a,"sandbox"),0);
  });
  await t.test("invalid package, product, token, account, pending, cancelled, consumed, promo and quantity rejected", async () => {
    for (const i of [item(1),{...three,packageName:"wrong"}, {...three,purchaseToken:".."}, {...three,productId:five.productId},
        ...[{purchaseState:2},{purchaseState:1},{quantity:2},{refundableQuantity:0},{consumptionState:3},{purchaseType:1},{purchaseType:2},{purchaseType:null},
          {consumptionState:1},{obfuscatedExternalAccountId:null},{obfuscatedExternalAccountId:randomUUID()},
          {purchaseToken:"different"},{orderId:purchases.get(three.purchaseToken).orderId}].map(o=>item(3,o))]) {
      await assert.rejects(send(i), e => [409,422].includes(e.status));
    }
    assert.equal(await balance(),18);
  });
  await t.test("license tests are isolated and disabled environments refuse sales", async () => {
    const i = item(10,{purchaseType:0});
    await assert.rejects(createPlay({...options,environments:["production"]}).purchase(a.accountId,i), /wrong_environment/);
    await assert.rejects(createPlay({...options,config:{...config,sandboxOnly:true}}).purchase(a.accountId,item(3)), /wrong_environment/);
    assert.equal((await send(i)).environment,"sandbox");
    assert.equal(await balance(a,"sandbox"),10);
    assert.equal(await balance(),18);
  });
  await t.test("failed acknowledgement encrypted, retried after restart and cleared", async () => {
    const i = item(3);
    failing = true;
    assert.equal((await send(i)).status,"credited");
    const {rows:[r]} = await pool.query("UPDATE play_receipts SET retry_after=now() WHERE pending_ack IS NOT NULL RETURNING *");
    assert.ok(!r.pending_ack.includes(i.purchaseToken));
    failing = false;
    await createPlay(options).acknowledge(r.receipt_id);
    assert.equal(acknowledgements.at(-1),i.purchaseToken);
    assert.equal((await pool.query("SELECT * FROM play_receipts WHERE pending_ack IS NOT NULL")).rowCount,0);
    assert.ok(!logs.join("").includes(i.purchaseToken));
  });
  await t.test("untrusted push refused, purchase notifications do not credit, partial refunds await review", async () => {
    await assert.rejects(notify(three,1,"wrong"), /invalid_push/);
    await assert.rejects(notify(three,1,"valid",{packageName:"wrong"}), /wrong_package/);
    await notify(three,1,"valid",{voidedPurchaseNotification:null, oneTimeProductNotification:{notificationType:1}});
    await notify(three,2);
    assert.equal((await pool.query("SELECT * FROM play_receipts WHERE needs_review")).rowCount,1);
    assert.equal(await balance(),21);
  });
  await t.test("duplicate refunds and refund before delivery", async () => {
    await Promise.all([notify(ten),notify(ten)]);
    assert.equal(await balance(),11);
    assert.equal((await send(ten)).status,"refunded");
    const i = item(5);
    await notify(i);
    assert.equal((await send(i)).status,"refunded");
    assert.equal(await balance(),11);
  });
  await t.test("daily void reconciliation paginates and cannot deduct twice", async () => {
    for (const i of [five,ten]) voided.push({purchaseToken:i.purchaseToken,voidedTimeMillis:String(Date.now())});
    await Promise.all([play.reconcile(),play.reconcile()]);
    assert.deepEqual(pages,[undefined,"next"]);
    assert.equal(await balance(),6);
    assert.equal(await balance(a,"sandbox"),10);
  });
  await t.test("authenticated HTTP route, ambiguous payload rejection and protected rollback", async () => {
    const app = express();
    app.use(express.json());
    app.use("/v1",createRouter({ledger,play,environments,log:options.log}).router);
    const http = app.listen(0,"127.0.0.1");
    await new Promise(resolve => http.once("listening",resolve));
    try {
      const post = (body,session=a.sessionToken) => fetch(`http://127.0.0.1:${http.address().port}/v1/purchases`,{
        method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+session},body:JSON.stringify(body)});
      const googlePlay = item(5);
      assert.equal((await post({googlePlay},"invalid")).status,401);
      assert.equal((await post({googlePlay,signedTransaction:"a"})).status,400);
      assert.equal((await (await post({googlePlay})).json()).status,"credited");
      assert.ok(!logs.join("").includes(googlePlay.purchaseToken));
      await assert.rejects(rollback(pool,5),/receipt history/);
    } finally { http.close(); }
  });
  await t.test("the ledger and all balances still reconcile", async () => {
    const { checked, wrong } = await auditBalances(pool);
    assert.ok(checked > 0);
    assert.equal(wrong,0);
  });
});
