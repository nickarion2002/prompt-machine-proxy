const { createHash, randomBytes, createCipheriv, createDecipheriv } = require("node:crypto");
const { CreditsError } = require("./errors");
const { transaction } = require("./database");
const { PACKAGE, PACKS } = require("./play-api");

const hash = value => createHash("sha256").update(value).digest("base64url");
const receiptId = token => "gp_" + hash(token);
const validToken = t => typeof t === "string" && /^[\x21-\x7e]{1,4096}$/.test(t) && t !== "." && t !== "..";
const invalid = () => new CreditsError(422, "invalid_purchase");
const DAY = 86400000;

function createPlay({ pool, ledger, api, config, environments, now = Date.now, log = console.warn }) {
  // Google must be acknowledged after the credit commits, even if the process dies or the phone never returns.
  function seal(id, token) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", config.tokenKey, iv);
    cipher.setAAD(Buffer.from(id));
    const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  }
  function open(id, buf) {
    const decipher = createDecipheriv("aes-256-gcm", config.tokenKey, buf.subarray(0,12));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(buf.subarray(12,28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
  }

  async function acknowledge(id) {
    try {
      const { rows: [row] } = await pool.query(`UPDATE play_receipts SET retry_after = now() + interval '1 minute'
        WHERE receipt_id=$1 AND retry_after <= now() RETURNING product_id, pending_ack`, [id]);
      if (!row) return;
      const token = open(id, row.pending_ack);
      try { await api.acknowledge(row.product_id, token); }
      catch (error) {
        // A lost response or a concurrent consume may have acknowledged it already.
        const check = await api.read(row.product_id, token);
        if (check.acknowledgementState !== 1 && check.consumptionState !== 1) throw error;
      }
      await pool.query("UPDATE play_receipts SET pending_ack=NULL, retry_after=NULL WHERE receipt_id=$1", [id]);
    } catch { log("[credits] Play acknowledgement queued for retry"); }
  }

  async function lock(client, id) {
    await client.query("INSERT INTO play_receipts(receipt_id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);
    return (await client.query("SELECT * FROM play_receipts WHERE receipt_id=$1 FOR UPDATE", [id])).rows[0];
  }

  async function purchase(accountId, item) {
    const { packageName, productId, purchaseToken } = item || {};
    if (packageName !== PACKAGE || !PACKS.has(productId) || !validToken(purchaseToken)) throw invalid();
    const p = await api.read(productId, purchaseToken);
    if (!p || p.purchaseState !== 0 || (p.quantity !== undefined && p.quantity !== 1) ||
        (p.refundableQuantity !== undefined && p.refundableQuantity !== 1) ||
        (p.consumptionState !== undefined && ![0,1].includes(p.consumptionState)) ||
        (p.productId !== undefined && p.productId !== productId) ||
        (p.purchaseToken !== undefined && p.purchaseToken !== purchaseToken) ||
        (p.purchaseType !== undefined && p.purchaseType !== 0) ||
        (p.orderId !== undefined && (typeof p.orderId !== "string" || !p.orderId.trim())) ||
        ![0,1].includes(p.acknowledgementState) ||
        typeof p.obfuscatedExternalAccountId !== "string" ||
        !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(p.obfuscatedExternalAccountId)) throw invalid();
    const purchasedAt = new Date(Number(p.purchaseTimeMillis));
    if (!(purchasedAt.getTime() > 0)) throw invalid();
    const environment = p.purchaseType === 0 ? "sandbox" : "production";
    if (!environments.includes(environment) || (config.sandboxOnly && environment !== "sandbox")) {
      throw new CreditsError(400, "wrong_environment");
    }
    const id = receiptId(purchaseToken);
    const order = p.orderId ? hash(p.orderId) : null;
    const result = await transaction(pool, async client => {
      const row = await lock(client, id);
      if ((row.environment && (row.environment !== environment || row.product_id !== productId)) ||
          (row.order_hash && order && row.order_hash !== order)) throw new CreditsError(409, "transaction_conflict");
      if (row.voided_at) return { status: "refunded" };
      if (row.needs_review || (!row.environment && p.consumptionState === 1)) throw invalid();
      const answer = await ledger.recordInTransaction(client, accountId, {
        environment, purchasedAt, quantity: 1, credits: PACKS.get(productId), productId, transactionId: id,
        appAccountToken: p.obfuscatedExternalAccountId,
      });
      const queue = p.acknowledgementState !== 1 && p.consumptionState !== 1 && !row.environment;
      try {
        await client.query(`UPDATE play_receipts SET environment=$2,product_id=$3,order_hash=COALESCE(order_hash,$4),
          pending_ack=COALESCE(pending_ack,$5),retry_after=CASE WHEN $6 THEN now() ELSE retry_after END
          WHERE receipt_id=$1`, [id, environment, productId, order, queue ? seal(id, purchaseToken) : null, queue]);
      } catch (e) {
        if (e.code === "23505") throw new CreditsError(409, "transaction_conflict");
        throw e;
      }
      return answer;
    });
    if (result.status !== "refunded") await acknowledge(id);
    return { ...result, environment };
  }

  async function refund(token, orderId, partial, eventTime) {
    if (!validToken(token)) throw invalid();
    const id = receiptId(token);
    await transaction(pool, async client => {
      const row = await lock(client, id);
      if (row.voided_at) return;
      if (partial || (orderId && row.order_hash && hash(orderId) !== row.order_hash)) {
        await client.query("UPDATE play_receipts SET needs_review=true WHERE receipt_id=$1", [id]);
        log("[credits] Play refund needs manual review");
        return;
      }
      const date = new Date(Number(eventTime));
      if (!(date.getTime() > 0)) throw invalid();
      await client.query(`UPDATE play_receipts SET voided_at=$2, pending_ack=NULL, retry_after=NULL
        WHERE receipt_id=$1`, [id, date]);
      if (!row.environment) return; // A refund before delivery permanently prevents a future credit.
      const { rows: [pack] } = await client.query(`SELECT t.*,a.app_account_token FROM store_transactions t
        JOIN accounts a ON a.id=t.account_id WHERE t.environment=$1 AND t.transaction_id=$2`, [row.environment,id]);
      if (!pack) throw new Error("Missing Play pack");
      await ledger.recordInTransaction(client, pack.account_id, {
        environment: row.environment, transactionId: id, appAccountToken: pack.app_account_token,
        productId: pack.product_id, quantity: 1, credits: pack.credits, purchasedAt: pack.purchased_at,
        refundCredits: pack.credits, signedAt: date,
      });
    });
  }

  async function notification(header, body) {
    const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(header || "")?.[1];
    if (!token) throw new CreditsError(401, "invalid_push");
    const claims = await api.verify(token);
    if (!claims || !["accounts.google.com", "https://accounts.google.com"].includes(claims.iss) ||
        claims.aud !== config.audience || claims.email !== config.email || claims.email_verified !== true ||
        body?.subscription !== config.subscription) throw new CreditsError(403, "invalid_push");
    let event;
    try { event = JSON.parse(Buffer.from(body.message.data, "base64").toString("utf8")); }
    catch { throw new CreditsError(400, "invalid_notification"); }
    if (event?.packageName !== PACKAGE) throw new CreditsError(400, "wrong_package");
    const v = event.voidedPurchaseNotification;
    if (v?.productType === 2) await refund(v.purchaseToken, v.orderId, v.refundType !== 1, event.eventTimeMillis);
    else log("[credits] Play notification noted");
    return { ok: true };
  }

  async function reconcile() {
    const { rows: [job] } = await pool.query(`UPDATE play_sync SET lease_until=now()+interval '15 minutes'
      WHERE job='voids' AND (lease_until IS NULL OR lease_until < now())
      AND (last_success IS NULL OR last_success < now()-interval '1 day') RETURNING last_success`);
    if (!job) return;
    const end = now() - 60000;
    const start = Math.max(end - 29 * DAY, job.last_success ? job.last_success.getTime() - DAY : end - 7 * DAY);
    const seen = new Set();
    let token;
    do {
      const page = await api.voids(start, end, token);
      for (const v of page.voidedPurchases || []) {
        await refund(v.purchaseToken, v.orderId, v.voidedQuantity !== undefined, v.voidedTimeMillis);
      }
      token = page.tokenPagination?.nextPageToken;
      if (token && seen.has(token)) throw new Error("Play pagination stalled");
      seen.add(token);
    } while (token);
    await pool.query("UPDATE play_sync SET last_success=$1, lease_until=NULL WHERE job='voids'", [new Date(end)]);
  }

  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const result = await pool.query(`SELECT receipt_id FROM play_receipts WHERE retry_after <= now()
        ORDER BY retry_after LIMIT 24`);
      await Promise.all(result.rows.map(row => acknowledge(row.receipt_id)));
      await reconcile();
    } catch { log("[credits] Play reconciliation unavailable"); }
    finally { busy = false; }
  }
  function start() {
    const timer = setInterval(tick, 30000);
    timer.unref();
    void tick();
    return () => clearInterval(timer);
  }
  return { purchase, notification, reconcile, acknowledge, tick, start };
}

module.exports = { createPlay };
