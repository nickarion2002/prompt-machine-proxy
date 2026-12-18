const { randomBytes, randomUUID, createHash } = require("node:crypto");
const { transaction } = require("./database");
const { CreditsError } = require("./errors");

const tokenHash = token => createHash("sha256").update(token).digest();
const identityHash = (provider, subject) => createHash("sha256").update(`${provider}:${subject}`).digest();
const DAY_MS = 86_400_000;
/// Rights given back in 24 hours although the AI had answered.
const WASTED_A_DAY = 10;
/// How long a session waits for its first use (or less, when sessions are shorter). The app uses its session within
/// seconds; one that is never used was abandoned or lost on its way, and nobody has its token.
const UNUSED_SESSION_MS = DAY_MS;
/// A session row that is valid at the time in parameter `$n`: not ended, not past its date, and used or still within the
/// time it may wait for its first use. Sessions given before that rule have no `unused_until`, only their date.
const live = n => `revoked_at IS NULL AND expires_at > $${n} AND (used_at IS NOT NULL OR unused_until IS NULL OR unused_until > $${n})`;

/// Every change of accounts and balances. Each one is a single database transaction that first locks the balance
/// row of its account, so two phones, two servers or a repeated request are handled one after the other.
function createLedger(pool, { reservationMs, sessionMs, challengeMs, deletionGraceMs = 0, now = Date.now }) {
  const at = (ms = 0) => new Date(now() + ms);
  /// The server's day, in UTC, whatever the phone's clock says.
  const today = () => at().toISOString().slice(0, 10);
  const nextDay = () => new Date((Math.floor(now() / DAY_MS) + 1) * DAY_MS).toISOString();

  // MARK: Sign-in

  async function createChallenge() {
    const nonce = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(nonce).digest("hex");
    await pool.query("DELETE FROM sign_in_challenges WHERE expires_at < $1", [at(-86_400_000)]);
    await pool.query("INSERT INTO sign_in_challenges (nonce_hash, expires_at) VALUES ($1, $2)", [hash, at(challengeMs)]);
    return nonce;
  }

  /// The account of a verified identity, created the first time it signs in, with a new session for it.
  async function signIn({ provider, subject, nonceHash }) {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = at(sessionMs), unusedUntil = at(Math.min(UNUSED_SESSION_MS, sessionMs));
    const account = await transaction(pool, async client => {
      const used = await client.query(
        "UPDATE sign_in_challenges SET used_at = $2 WHERE nonce_hash = $1 AND used_at IS NULL AND expires_at > $2",
        [nonceHash, at()]);
      if (used.rowCount !== 1) throw new CreditsError(401, "sign_in_expired");
      // Two phones signing in for the first time at once must not make two accounts.
      await lockIdentity(client, provider, subject);
      let { rows: [row] } = await client.query(
        `SELECT a.id, a.app_account_token, d.due_at FROM account_identities i JOIN accounts a ON a.id = i.account_id
         LEFT JOIN account_deletions d ON d.account_id = a.id
         WHERE i.provider = $1 AND i.subject = $2`, [provider, subject]);
      // An account being deleted is not opened again, and signing in does not withdraw its deletion. When it is done,
      // the same person gets a new account.
      if (row?.due_at) {
        if (!await completeDeletion(client, row.id)) throw new CreditsError(409, "account_deleting", { dueAt: row.due_at });
        row = undefined;
      }
      if (!row) {
        ({ rows: [row] } = await client.query(
          "INSERT INTO accounts (id, app_account_token) VALUES ($1, $2) RETURNING id, app_account_token",
          [randomUUID(), randomUUID()]));
        await client.query("INSERT INTO account_identities (provider, subject, account_id) VALUES ($1, $2, $3)",
          [provider, subject, row.id]);
      }
      await client.query("INSERT INTO sessions (token_hash, account_id, expires_at, unused_until) VALUES ($1, $2, $3, $4)",
        [tokenHash(token), row.id, expiresAt, unusedUntil]);
      return row;
    });
    return { sessionToken: token, accountId: account.id, appAccountToken: account.app_account_token, expiresAt };
  }

  const readable = token => typeof token === "string" && token.length >= 40 && token.length <= 100;

  /// The account of a valid session. `unused`: no request was accepted with it yet, so it ends a day after it was given.
  async function accountOfSession(token) {
    if (!readable(token)) return undefined;
    const { rows: [row] } = await pool.query(
      `SELECT account_id AS id, used_at IS NULL AND unused_until IS NOT NULL AS unused FROM sessions WHERE token_hash = $1 AND ${live(2)}`,
      [tokenHash(token), at()]);
    return row;
  }

  /// The service accepted a request with this session: from now on it lasts until its date, which does not move. Only a
  /// session still valid now is marked, so one that ran out or ended meanwhile, or is being ended at the same moment,
  /// stays ended. False when nothing was marked.
  async function sessionUsed(token) {
    if (!readable(token)) return false;
    const { rowCount } = await pool.query(`UPDATE sessions SET used_at = $2 WHERE token_hash = $1 AND used_at IS NULL AND ${live(2)}`,
      [tokenHash(token), at()]);
    return rowCount === 1;
  }

  /// What a session is now, read without using it, by the hash of its token. For the local simulation and the tests:
  /// no route of the account API answers it.
  async function sessionState(hash) {
    const { rows: [row] } = await pool.query(
      `SELECT (${live(2)}) AS valid, used_at IS NOT NULL AS used, revoked_at IS NOT NULL AS revoked, expires_at <= $2 AS expired,
         (used_at IS NULL AND unused_until IS NOT NULL AND unused_until <= $2) AS unused_too_long
       FROM sessions WHERE token_hash = $1`, [hash, at()]);
    return row;
  }

  const lockIdentity = (client, provider, subject) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${provider}:${subject}`]);

  async function signOut(token) {
    await pool.query("UPDATE sessions SET revoked_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL", [tokenHash(token), at()]);
  }

  // MARK: Deletion

  const deletionView = row => ({ state: row.completed_at ? "completed" : "pending", dueAt: row.due_at,
    ...(row.completed_at && { providerAccess: row.provider_access }) });

  /// What became of the account a session belonged to, also after that session ended: a phone that was offline learns
  /// here that its account is gone, and one whose answer was lost learns that the deletion was carried out.
  async function deletionOfSession(token) {
    if (!readable(token)) return undefined;
    const { rows: [row] } = await pool.query(
      "SELECT d.* FROM sessions s JOIN account_deletions d ON d.account_id = s.account_id WHERE s.token_hash = $1", [tokenHash(token)]);
    return row && deletionView(row);
  }

  async function isDeleted(accountId) {
    const { rowCount } = await pool.query("SELECT 1 FROM account_deletions WHERE account_id = $1 AND completed_at IS NOT NULL", [accountId]);
    return rowCount === 1;
  }

  /// Ends every session and every running reservation of the account, and starts its deletion. `seen` is the balance
  /// the person was shown before confirming: with another one now, nothing is done and they are asked again. Returns the
  /// provider identities whose access is still to be revoked.
  const requestDeletion = (accountId, { requestId, environment, seen }) => transaction(pool, async client => {
    const { rows: identities } = await client.query(
      "SELECT provider, subject FROM account_identities WHERE account_id = $1 ORDER BY provider, subject", [accountId]);
    for (const { provider, subject } of identities) await lockIdentity(client, provider, subject);
    const { rows: [same] } = await client.query("SELECT * FROM account_deletions WHERE account_id = $1", [accountId]);
    if (same) return { identities: same.provider_access === "waiting" ? identities : [] };
    await lockBalance(client, accountId, environment);
    const credits = await readBalance(client, accountId, environment);
    if (credits.available !== seen) throw new CreditsError(409, "balance_changed", { credits: await creditsView(client, accountId, environment) });
    await client.query(
      `INSERT INTO account_deletions (account_id, request_id, requested_at, due_at, provider_access) VALUES ($1, $2, $3, $4, 'waiting')`,
      [accountId, requestId, at(), at(deletionGraceMs)]);
    await client.query("UPDATE accounts SET deletion_requested_at = $2 WHERE id = $1", [accountId, at()]);
    await client.query("UPDATE sessions SET revoked_at = $2 WHERE account_id = $1 AND revoked_at IS NULL", [accountId, at()]);
    const { rows: environments } = await client.query(
      "SELECT environment FROM credit_balances WHERE account_id = $1 ORDER BY environment", [accountId]);
    for (const row of environments) {
      await lockBalance(client, accountId, row.environment);
      await endReservations(client, accountId, row.environment, "");
    }
    return { identities };
  });

  /// `access`: what happened to the app's access at the provider. Then the deletion completes, if it is due.
  const settleProviderAccess = (accountId, access) => transaction(pool, async client => {
    await client.query("UPDATE account_deletions SET provider_access = $2 WHERE account_id = $1 AND provider_access = 'waiting'", [accountId, access]);
    await completeDeletion(client, accountId);
    const { rows: [row] } = await client.query("SELECT * FROM account_deletions WHERE account_id = $1", [accountId]);
    return deletionView(row);
  });

  /// Cuts the account from its identity, once its deletion is due and the provider was told. What stays is the record
  /// of store transactions and their ledger under an id that leads to nobody: a refund still finds its purchase, and a
  /// purchase is never credited a second time. False when it is not time yet.
  /// Today's free song counts for the next account also when it was given back here although the AI had answered.
  async function completeDeletion(client, accountId) {
    const { rows: [row] } = await client.query("SELECT * FROM account_deletions WHERE account_id = $1 FOR UPDATE", [accountId]);
    if (!row) return false;
    if (row.completed_at) return true;
    if (row.due_at > at() || row.provider_access === "waiting") return false;
    const { rows: identities } = await client.query("DELETE FROM account_identities WHERE account_id = $1 RETURNING provider, subject", [accountId]);
    for (const { provider, subject } of identities) {
      await client.query(
        `INSERT INTO free_songs_of_deleted (identity_hash, environment, day)
         SELECT $1, o.environment, o.free_day FROM operations o
         WHERE o.account_id = $2 AND o.free_day >= $3 AND (o.state <> 'released' OR ${textGiven})
         ON CONFLICT DO NOTHING`, [identityHash(provider, subject), accountId, today()]);
    }
    await client.query("UPDATE account_deletions SET completed_at = $2 WHERE account_id = $1", [accountId, at()]);
    return true;
  }

  /// Completes the deletions that are due, also those whose server stopped half way: the provider was given ten minutes.
  async function finishDeletions() {
    await pool.query("DELETE FROM free_songs_of_deleted WHERE day < $1", [today()]);
    await pool.query("DELETE FROM sessions s USING account_deletions d WHERE s.account_id = d.account_id AND s.expires_at <= $1", [at()]);
    await pool.query("UPDATE account_deletions SET provider_access = 'manual' WHERE provider_access = 'waiting' AND requested_at < $1", [at(-600_000)]);
    const { rows } = await pool.query("SELECT account_id FROM account_deletions WHERE completed_at IS NULL AND due_at <= $1 AND provider_access <> 'waiting'", [at()]);
    for (const { account_id } of rows) await transaction(pool, client => completeDeletion(client, account_id));
    return rows.length;
  }

  // MARK: Balance

  /// Locks the account's balance in one environment and gives back reservations that ran out.
  async function lockBalance(client, accountId, environment) {
    await client.query("INSERT INTO credit_balances (account_id, environment) VALUES ($1, $2) ON CONFLICT DO NOTHING", [accountId, environment]);
    await client.query("SELECT 1 FROM credit_balances WHERE account_id = $1 AND environment = $2 FOR UPDATE", [accountId, environment]);
    await endReservations(client, accountId, environment, "AND expires_at <= $3");
  }

  async function endReservations(client, accountId, environment, which) {
    const { rows } = await client.query(
      `UPDATE operations SET state = 'released', expired = true, settled_at = $3
       WHERE account_id = $1 AND environment = $2 AND state = 'reserved' ${which} RETURNING source`, [accountId, environment, at()]);
    const credits = rows.filter(row => row.source === "credit").length;
    if (credits) await giveBackReserved(client, accountId, environment, credits);
  }

  async function readBalance(client, accountId, environment) {
    const { rows: [row] } = await client.query(
      "SELECT balance, reserved FROM credit_balances WHERE account_id = $1 AND environment = $2", [accountId, environment]);
    const { balance, reserved } = row || { balance: 0, reserved: 0 };
    return { environment, balance, reserved, available: balance - reserved };
  }

  /// The AI gave a text for operation `o`.
  const textGiven = "EXISTS (SELECT 1 FROM operation_steps s WHERE s.operation_id = o.id AND s.drafts > 0)";

  /// Who has used the free song of `today`: the account, or the one the same person deleted today. A reservation that ran
  /// out after the AI had answered keeps its day, for the phone that may still confirm it, until that phone gives it back.
  async function freeLeft(client, accountId, environment) {
    const { rows: [row] } = await client.query(
      `SELECT EXISTS (SELECT 1 FROM operations o WHERE o.account_id = $1 AND o.environment = $2 AND o.free_day = $3
         AND (o.state <> 'released' OR (o.expired AND ${textGiven}))) AS used`,
      [accountId, environment, today()]);
    if (row.used) return 0;
    const { rows: identities } = await client.query("SELECT provider, subject FROM account_identities WHERE account_id = $1", [accountId]);
    const { rowCount } = await client.query(
      "SELECT 1 FROM free_songs_of_deleted WHERE identity_hash = ANY($1) AND environment = $2 AND day = $3",
      [identities.map(i => identityHash(i.provider, i.subject)), environment, today()]);
    return rowCount ? 0 : 1;
  }

  /// What a phone is told: the balance, and the free song of the server's day.
  const creditsView = async (client, accountId, environment) => ({ ...await readBalance(client, accountId, environment),
    free: { left: await freeLeft(client, accountId, environment), resetsAt: nextDay() } });

  async function addLine(client, accountId, environment, kind, credits, key) {
    await client.query("INSERT INTO ledger_entries (account_id, environment, kind, credits, entry_key) VALUES ($1, $2, $3, $4, $5)",
      [accountId, environment, kind, credits, key]);
    await client.query("UPDATE credit_balances SET balance = balance + $3 WHERE account_id = $1 AND environment = $2",
      [accountId, environment, credits]);
  }

  async function refundsWaiting(client, accountId, environment) {
    return (await client.query(
      `SELECT transaction_id, refund_outstanding FROM store_transactions
       WHERE account_id = $1 AND environment = $2 AND refund_outstanding > 0 ORDER BY refund_event_at, transaction_id`,
      [accountId, environment])).rows;
  }

  /// Reserved credits come back. Those a refund was still waiting for are taken instead of becoming available.
  async function giveBackReserved(client, accountId, environment, count) {
    await client.query("UPDATE credit_balances SET reserved = reserved - $3 WHERE account_id = $1 AND environment = $2",
      [accountId, environment, count]);
    let left = count;
    for (const row of await refundsWaiting(client, accountId, environment)) {
      const take = Math.min(left, row.refund_outstanding);
      if (!take) break;
      left -= take;
      await client.query(
        `UPDATE store_transactions SET refund_taken = refund_taken + $3, refund_outstanding = refund_outstanding - $3
         WHERE environment = $1 AND transaction_id = $2`, [environment, row.transaction_id, take]);
      await addLine(client, accountId, environment, "refund", -take, `refund:${environment}:${row.transaction_id}:late:${randomUUID()}`);
    }
  }

  /// A refund cannot wait for more credits than are still set aside: the others were used.
  async function capWaitingRefunds(client, accountId, environment) {
    let room = (await readBalance(client, accountId, environment)).reserved;
    for (const row of await refundsWaiting(client, accountId, environment)) {
      const keep = Math.min(room, row.refund_outstanding);
      room -= keep;
      if (keep === row.refund_outstanding) continue;
      await client.query("UPDATE store_transactions SET refund_outstanding = $3 WHERE environment = $1 AND transaction_id = $2",
        [environment, row.transaction_id, keep]);
    }
  }

  const balance = (accountId, environment) => transaction(pool, async client => {
    await lockBalance(client, accountId, environment);
    return creditsView(client, accountId, environment);
  });

  // MARK: Generation rights

  const operationView = row => ({ operationId: row.id, projectId: row.project_id, state: row.state, source: row.source, debited: row.debited });

  async function ownOperation(client, accountId, operationId) {
    const { rows: [row] } = await client.query("SELECT * FROM operations WHERE id = $1 AND account_id = $2", [operationId, accountId]);
    if (!row) throw new CreditsError(404, "unknown_operation");
    return row;
  }

  /// Locks the balance the operation belongs to, then reads the operation.
  async function lockOperation(client, accountId, operationId) {
    const { environment } = await ownOperation(client, accountId, operationId);
    await lockBalance(client, accountId, environment);
    return ownOperation(client, accountId, operationId);
  }

  const answer = async (client, row) => ({ operation: operationView(row), credits: await creditsView(client, row.account_id, row.environment) });

  /// Sets one right aside for one project, before anything is generated: a credit, or the free song of the server's day
  /// when the phone asks for that. One is never taken in place of the other. Asking again with the same operation id
  /// returns what happened to it and sets nothing else aside.
  async function reserve(accountId, { operationId, projectId, environment, regeneration = false, source = "credit" }) {
    try {
      return await transaction(pool, async client => {
        await lockBalance(client, accountId, environment);
        const { rows: [same] } = await client.query("SELECT * FROM operations WHERE id = $1", [operationId]);
        if (same) {
          if (same.account_id !== accountId || same.project_id !== projectId || same.environment !== environment || same.source !== source) {
            throw new CreditsError(409, "operation_conflict");
          }
          return answer(client, same);
        }
        const { rows } = await client.query(
          "SELECT state FROM operations WHERE account_id = $1 AND environment = $2 AND project_id = $3 AND state <> 'released'",
          [accountId, environment, projectId]);
        if (rows.some(row => row.state === "reserved")) throw new CreditsError(409, "project_busy");
        // A second credit for the same song only when the person asked for a new version of it.
        if (rows.length && !regeneration) throw new CreditsError(409, "project_already_paid");
        // A phone may say that nothing usable came of an answered request. Said without end, it would be free songs.
        const { rows: [{ wasted }] } = await client.query(
          `SELECT count(DISTINCT o.id)::int AS wasted FROM operations o JOIN operation_steps s ON s.operation_id = o.id
           WHERE o.account_id = $1 AND o.state = 'released' AND s.drafts > 0 AND o.settled_at > $2`, [accountId, at(-DAY_MS)]);
        if (wasted >= WASTED_A_DAY) throw new CreditsError(429, "too_many_failures");
        const refuse = async code => { throw new CreditsError(409, code, { credits: await creditsView(client, accountId, environment) }); };
        if (source === "free") {
          if (!await freeLeft(client, accountId, environment)) await refuse("free_song_used");
        } else {
          const taken = await client.query(
            "UPDATE credit_balances SET reserved = reserved + 1 WHERE account_id = $1 AND environment = $2 AND balance - reserved >= 1",
            [accountId, environment]);
          if (taken.rowCount !== 1) await refuse("insufficient_credits");
        }
        const { rows: [created] } = await client.query(
          `INSERT INTO operations (id, account_id, environment, project_id, state, created_at, expires_at, source, free_day)
           VALUES ($1, $2, $3, $4, 'reserved', $5, $6, $7, $8) RETURNING *`,
          [operationId, accountId, environment, projectId, at(), at(reservationMs), source, source === "free" ? today() : null]);
        return answer(client, created);
      });
    } catch (error) {
      // The same new id sent by two accounts at once: one of them owns it.
      if (error.code === "23505") throw new CreditsError(409, "operation_conflict");
      throw error;
    }
  }

  /// The result is saved on the phone: the right is used, once. Also when the reservation had run out meanwhile (a phone
  /// that was offline): then one available credit is used, and with none left the song stays and nothing is owed. A free
  /// song counts for the day it was begun; if another one took that day meanwhile, it stays too, and takes no credit.
  const confirm = (accountId, operationId) => transaction(pool, async client => {
    const row = await lockOperation(client, accountId, operationId);
    if (row.state === "confirmed") return answer(client, row);
    const { environment } = row;
    if (row.source === "free") {
      const { rows: [free] } = await client.query(
        `UPDATE operations o SET state = 'confirmed', settled_at = $2, free_day = CASE WHEN o.state = 'reserved' OR NOT EXISTS (
           SELECT 1 FROM operations p WHERE p.account_id = o.account_id AND p.environment = o.environment AND p.free_day = o.free_day
             AND p.state <> 'released' AND p.id <> o.id) THEN o.free_day END
         WHERE id = $1 RETURNING *`, [operationId, at()]);
      return answer(client, free);
    }
    let debited = true;
    if (row.state === "reserved") {
      await client.query("UPDATE credit_balances SET reserved = reserved - 1 WHERE account_id = $1 AND environment = $2", [accountId, environment]);
    } else {
      debited = (await readBalance(client, accountId, environment)).available >= 1;
    }
    if (debited) await addLine(client, accountId, environment, "debit", -1, `debit:${operationId}`);
    const { rows: [confirmed] } = await client.query(
      "UPDATE operations SET state = 'confirmed', debited = $2, settled_at = $3 WHERE id = $1 RETURNING *", [operationId, debited, at()]);
    await capWaitingRefunds(client, accountId, environment);
    return answer(client, confirmed);
  });

  /// Nothing usable was made: the credit comes back, once. A confirmed right is not given back. With what the attempt
  /// was for (`projectId`, `environment`), a release may also arrive before the request it gives up, as after a cancel:
  /// the attempt is then closed, and that request sets nothing aside.
  const release = (accountId, operationId, attempt) => transaction(pool, async client => {
    if (attempt) {
      await lockBalance(client, accountId, attempt.environment);
      await client.query(
        `INSERT INTO operations (id, account_id, environment, project_id, state, created_at, expires_at, settled_at, source)
         VALUES ($1, $2, $3, $4, 'released', $5, $5, $5, $6) ON CONFLICT (id) DO NOTHING`,
        [operationId, accountId, attempt.environment, attempt.projectId, at(), attempt.source]);
    }
    const row = await lockOperation(client, accountId, operationId);
    if (row.state === "confirmed") throw new CreditsError(409, "already_confirmed", await answer(client, row));
    if (row.state === "released") {
      // It had run out; now the phone says that nothing came of it.
      await client.query("UPDATE operations SET expired = false WHERE id = $1 AND expired AND free_day IS NOT NULL", [operationId]);
      return answer(client, row);
    }
    const { rows: [released] } = await client.query(
      "UPDATE operations SET state = 'released', settled_at = $2 WHERE id = $1 RETURNING *", [operationId, at()]);
    if (row.source === "credit") await giveBackReserved(client, accountId, row.environment, 1);
    return answer(client, released);
  });

  const status = (accountId, operationId) => transaction(pool, async client =>
    answer(client, await lockOperation(client, accountId, operationId)));

  // MARK: Generation requests

  const STEPS = ["style", "lyrics", "secondVariant"];

  /// Before a request goes to the AI: the operation must be this account's, for this song, set aside now or already used
  /// by it, and the step one the song still needs. `draft` asks for the text itself; anything else is a correction of it.
  /// Counted here, before the request, so that many at once cannot pass together. Throws when it is not allowed.
  const startRequest = (accountId, { operationId, projectId, step, draft }, { drafts, calls }) => transaction(pool, async client => {
    // Someone else's operation looks like one that does not exist.
    const { rows: [row] } = await client.query("SELECT * FROM operations WHERE id = $1 AND account_id = $2 FOR SHARE", [operationId, accountId]);
    if (!row) throw new CreditsError(404, "unknown_operation");
    if (row.project_id !== projectId) throw new CreditsError(409, "operation_conflict");
    if (row.state === "released") throw new CreditsError(409, row.expired ? "operation_expired" : "operation_closed");
    if (row.state === "reserved" && row.expires_at <= at()) throw new CreditsError(409, "operation_expired");
    const { rows } = await client.query("SELECT step, drafts FROM operation_steps WHERE operation_id = $1", [operationId]);
    const written = name => rows.some(r => r.step === name && r.drafts > 0);
    // A song goes forward only. Writing again what came before is a new generation, with a right of its own.
    if (STEPS.slice(STEPS.indexOf(step) + 1).some(written)) throw new CreditsError(409, "step_done");
    // The second variant belongs to lyrics this song has, whichever of its rights paid for them.
    if (step === "secondVariant" && !written("lyrics")) {
      const { rowCount: lyrics } = await client.query(
        `SELECT 1 FROM operation_steps s JOIN operations o ON o.id = s.operation_id
         WHERE o.account_id = $1 AND o.project_id = $2 AND o.state <> 'released' AND s.step = 'lyrics' AND s.drafts > 0 LIMIT 1`, [accountId, projectId]);
      if (!lyrics) throw new CreditsError(409, "step_not_allowed");
    }
    if (!draft && !written(step)) throw new CreditsError(409, "step_not_allowed");
    const { rowCount } = await client.query(
      `INSERT INTO operation_steps AS s (operation_id, step, calls, drafts) VALUES ($1, $2, 1, $3)
       ON CONFLICT (operation_id, step) DO UPDATE SET calls = s.calls + 1, drafts = s.drafts + $3
       WHERE s.calls < $4 AND s.drafts + $3 <= $5`, [operationId, step, draft ? 1 : 0, calls, drafts]);
    if (!rowCount) throw new CreditsError(409, "step_limit");
  });

  /// The AI gave no text for a counted draft.
  const returnDraft = (operationId, step) => pool.query(
    "UPDATE operation_steps SET drafts = drafts - 1 WHERE operation_id = $1 AND step = $2 AND drafts > 0", [operationId, step]);

  // MARK: Purchases

  /// Applies a verified store transaction to the account its `appAccountToken` names, whoever delivered it.
  /// Deliveries may repeat and come in any order, so every event first makes sure the purchase itself is written.
  /// `event` is "purchase", "refund" or "refund_reversed"; `signedAt` is when Apple signed it.
  async function applyTransaction(client, purchase, event, signedAt) {
    if (!purchase.appAccountToken) throw new CreditsError(422, "missing_account");
    const { rows: [account] } = await client.query(
      `SELECT a.id, d.account_id IS NOT NULL AS deleted FROM accounts a LEFT JOIN account_deletions d ON d.account_id = a.id
       WHERE a.app_account_token = $1`, [purchase.appAccountToken]);
    if (!account) throw new CreditsError(422, "unknown_account");
    const { environment, transactionId, credits } = purchase;
    const key = `${environment}:${transactionId}`;
    await lockBalance(client, account.id, environment);

    const added = await client.query(
      `INSERT INTO store_transactions (environment, transaction_id, account_id, product_id, quantity, credits, purchased_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [environment, transactionId, account.id, purchase.productId, purchase.quantity, credits, purchase.purchasedAt]);
    if (added.rowCount === 1) await addLine(client, account.id, environment, "purchase", credits, `purchase:${key}`);
    const { rows: [row] } = await client.query(
      "SELECT * FROM store_transactions WHERE environment = $1 AND transaction_id = $2 FOR UPDATE", [environment, transactionId]);
    if (row.account_id !== account.id || row.product_id !== purchase.productId || row.credits !== credits) {
      throw new CreditsError(409, "transaction_conflict");
    }

    let refunded = row.refund_credits;
    if (event !== "purchase" && (!row.refund_event_at || signedAt > row.refund_event_at)) {
      let taken = row.refund_taken, waiting = row.refund_outstanding;
      if (event === "refund") {
        // Only credits still there are taken, whichever purchase they came from: a used one leaves no debt, and credits
        // bought after the refund are never touched. One set aside for a running generation is taken if it comes back.
        const wanted = Math.max(0, purchase.refundCredits - refunded);
        refunded = Math.max(refunded, purchase.refundCredits);
        const { available, reserved } = await readBalance(client, account.id, environment);
        const take = Math.min(wanted, available);
        if (take) await addLine(client, account.id, environment, "refund", -take, `refund:${key}:${signedAt.getTime()}`);
        taken += take;
        waiting += Math.min(wanted - take, reserved);
      } else {
        if (taken) await addLine(client, account.id, environment, "refund_reversed", taken, `refund_reversed:${key}:${signedAt.getTime()}`);
        refunded = taken = waiting = 0;
      }
      await client.query(
        `UPDATE store_transactions SET refund_event_at = $3, refund_credits = $4, refund_taken = $5, refund_outstanding = $6
         WHERE environment = $1 AND transaction_id = $2`, [environment, transactionId, signedAt, refunded, taken, waiting]);
      await capWaitingRefunds(client, account.id, environment);
    }
    return { accountId: account.id, deleted: account.deleted, outcome: refunded ? "refunded" : added.rowCount === 1 ? "credited" : "already_credited" };
  }

  /// A transaction sent by a signed-in phone. The credits go to the account named in the signed purchase, also when
  /// another account is signed in on that phone; that account learns only that the purchase is not its own.
  const recordPurchase = (accountId, purchase) => transaction(pool, async client => {
    const event = purchase.refundCredits === undefined ? "purchase" : "refund";
    const result = await applyTransaction(client, purchase, event, purchase.signedAt);
    // Paid for an account deleted since: recorded with it, so Apple can refund it, and never given to another.
    if (result.deleted) return { status: "deleted_account" };
    if (result.accountId !== accountId) return { status: "other_account" };
    return { status: result.outcome, credits: await creditsView(client, accountId, purchase.environment) };
  });

  /// An App Store Server Notification. A repeated one changes nothing. CONSUMPTION_REQUEST, REFUND_DECLINED and
  /// every other type are only noted: none of them is a refund.
  const recordNotification = notification => transaction(pool, async client => {
    const { id, environment, type, signedAt, transaction: purchase } = notification;
    const added = await client.query(
      `INSERT INTO store_notifications (notification_id, environment, type, signed_at, outcome)
       VALUES ($1, $2, $3, $4, 'noted') ON CONFLICT DO NOTHING`, [id, environment, type, signedAt]);
    if (added.rowCount !== 1) return "repeated";
    if (!purchase) return "noted";
    const event = { ONE_TIME_CHARGE: "purchase", REFUND: "refund", REFUND_REVERSED: "refund_reversed" }[type];
    const refundCredits = purchase.refundCredits === undefined ? purchase.credits : purchase.refundCredits;
    let outcome;
    await client.query("SAVEPOINT event");
    try {
      ({ outcome } = await applyTransaction(client, { ...purchase, refundCredits }, event, signedAt));
    } catch (error) {
      // Not tied to an account of ours: kept for support, and Apple is not asked to send it again.
      if (!(error instanceof CreditsError)) throw error;
      await client.query("ROLLBACK TO SAVEPOINT event");
      outcome = error.code;
    }
    await client.query("UPDATE store_notifications SET outcome = $2 WHERE notification_id = $1", [id, outcome]);
    return outcome;
  });

  return { createChallenge, signIn, accountOfSession, sessionUsed, sessionState, signOut, deletionOfSession, isDeleted, requestDeletion,
    settleProviderAccess, finishDeletions,
    balance, reserve, confirm, release, status, startRequest, returnDraft, recordPurchase, recordNotification };
}

/// Compares every balance with the sum of its ledger lines, and every reserved count with its open operations.
async function auditBalances(pool) {
  const { rows: [row] } = await pool.query(`
    SELECT count(*)::int AS checked,
           count(*) FILTER (WHERE b.balance <> COALESCE(l.total, 0) OR b.reserved <> COALESCE(o.open, 0))::int AS wrong
    FROM credit_balances b
    LEFT JOIN (SELECT account_id, environment, sum(credits) AS total FROM ledger_entries GROUP BY 1, 2) l USING (account_id, environment)
    LEFT JOIN (SELECT account_id, environment, count(*) AS open FROM operations WHERE state = 'reserved' AND source = 'credit' GROUP BY 1, 2) o
      USING (account_id, environment)`);
  return row;
}

module.exports = { createLedger, auditBalances };
