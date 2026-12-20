const express = require("express");
const { CreditsError } = require("./errors");
const { createGenerationGate } = require("./generation");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/// Requests allowed for each caller in a time window, in memory.
function limiter(max, windowMs, now = Date.now) {
  const seen = new Map();
  return key => {
    const time = now();
    if (seen.size > 10_000) for (const [id, entry] of seen) if (time - entry.start > windowMs) seen.delete(id);
    let entry = seen.get(key);
    if (!entry || time - entry.start > windowMs) seen.set(key, entry = { start: time, count: 0 });
    entry.count += 1;
    return entry.count <= max;
  };
}

/// The account API. Nobody is recognised by an e-mail, a local id, "guest" or the app's shared key: only by one of our
/// own sessions, given for a provider token verified here.
function createRouter({ ledger, verifyIdentity, appStore, play, revokeApple, isLyrics = () => false, environments, clientIp, log = console.log }) {
  const router = express.Router();
  const signInAllowed = limiter(30, 10 * 60_000);
  const requestAllowed = limiter(600, 60 * 60_000);

  // Every answer is personal to a session. Logs carry the route and a code: no account, token, transaction or address.
  // `passed`: the request went on to the next handler, which answers it.
  const passed = Symbol("passed");
  const route = work => async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const name = `${req.method} ${req.route.path}`;
    try {
      const body = await work(req, res, () => { next(); return passed; });
      log(`[credits] ${name} ok`);
      if (body !== passed && !res.headersSent) res.json(body ?? { ok: true });
    } catch (error) {
      const known = error instanceof CreditsError;
      log(`[credits] ${name} ${known ? error.code : `failed (${error.code || error.name})`}`);
      // Anything unexpected, such as a database that does not answer, is "try again", never a refusal.
      res.status(known ? error.status : 503).json({ error: known ? error.code : "credits_unavailable", ...(known && error.extra) });
    }
  };

  const limited = (allowed, key) => { if (!allowed(key)) throw new CreditsError(429, "too_many_requests"); };

  const tokenOf = req => (/^Bearer ([A-Za-z0-9_-]+)$/.exec(req.get("Authorization") || "") || [])[1];

  /// `use`: whether a request accepted here makes the session used. Ending a session does not.
  const signedIn = (work, { use = true } = {}) => route(async (req, res, next) => {
    const token = tokenOf(req);
    const account = await ledger.accountOfSession(token);
    if (!account) {
      // Says so to a phone of a deleted account, which then removes what it keeps of it.
      const deletion = await ledger.deletionOfSession(token);
      throw deletion ? new CreditsError(410, "account_deleted", { deletion }) : new CreditsError(401, "session_ended");
    }
    limited(requestAllowed, account.id);
    const answer = await work(account, req, token, res, next);
    // The first request accepted with a session: from now on it lasts until its date. A refusal is not a use (the work
    // threw). When this cannot be written the answer stands, and the next request marks it.
    if (use && account.unused) {
      await ledger.sessionUsed(token).catch(error => log(`[credits] the first use of a session was not written (${error.code || error.name})`));
    }
    return answer;
  });

  const uuid = (value, name) => {
    if (typeof value !== "string" || !UUID.test(value)) throw new CreditsError(400, `invalid_${name}`);
    return value.toLowerCase();
  };
  const environmentIn = value => {
    if (!environments.includes(value)) throw new CreditsError(400, "wrong_environment");
    return value;
  };

  const sourceIn = (value = "credit") => {
    if (value !== "credit" && value !== "free") throw new CreditsError(400, "invalid_source");
    return value;
  };

  router.post("/auth/challenge", route(async req => {
    limited(signInAllowed, clientIp(req));
    return { nonce: await ledger.createChallenge() };
  }));

  router.post("/auth/session", route(async req => {
    limited(signInAllowed, clientIp(req));
    const { provider, identityToken, nonce, previousAccount } = req.body || {};
    const known = previousAccount === undefined ? undefined : uuid(previousAccount, "account");
    const answer = await ledger.signIn(await verifyIdentity({ provider, identityToken, nonce }));
    // A phone that still has songs of an earlier account of this person learns here that it was deleted meanwhile.
    return known && known !== answer.accountId ? { ...answer, previousAccountDeleted: await ledger.isDeleted(known) } : answer;
  }));

  router.delete("/auth/session", signedIn((account, req, token) => ledger.signOut(token), { use: false }));

  // May be asked again with the same session, which the first request ended: the answer is what became of the deletion.
  router.post("/account/deletion", route(async req => {
    const token = tokenOf(req);
    const account = await ledger.accountOfSession(token);
    if (!account) {
      const deletion = await ledger.deletionOfSession(token);
      if (!deletion) throw new CreditsError(401, "session_ended");
      return { deletion };
    }
    limited(requestAllowed, account.id);
    const { requestId, environment, available, authorizationCode } = req.body || {};
    if (!Number.isInteger(available) || available < 0) throw new CreditsError(400, "invalid_balance");
    const { identities } = await ledger.requestDeletion(account.id, { requestId: uuid(requestId, "request"),
      environment: environmentIn(environment), seen: available });
    return { deletion: await ledger.settleProviderAccess(account.id, await endProviderAccess(identities, authorizationCode)) };
  }));

  /// Google is disconnected by the app itself. For Apple, "manual" when Apple could not be told: the account is deleted all
  /// the same, and the person removes the app in their Apple Account settings.
  async function endProviderAccess(identities, authorizationCode) {
    const apple = identities.find(identity => identity.provider === "apple");
    if (!apple) return "app";
    if (!revokeApple || typeof authorizationCode !== "string" || !authorizationCode) return "manual";
    try {
      await revokeApple({ subject: apple.subject, authorizationCode });
      return "revoked";
    } catch (error) {
      log(`[credits] Apple access not revoked (${error.name})`);
      return "manual";
    }
  }

  router.get("/credits", signedIn((account, req) => ledger.balance(account.id, environmentIn(req.query.environment))));

  router.post("/purchases", signedIn((account, req) => {
    if (Object.hasOwn(req.body || {}, "googlePlay")) {
      if (Object.hasOwn(req.body, "signedTransaction")) throw new CreditsError(400, "ambiguous_purchase");
      if (!play) throw new CreditsError(503, "play_unavailable");
      return play.purchase(account.id, req.body.googlePlay);
    }
    return ledger.recordPurchase(account.id, appStore.readTransaction(req.body?.signedTransaction));
  }));

  if (play) router.post("/google-play/notifications", route(req => play.notification(req.get("Authorization"), req.body)));

  router.post("/operations", signedIn((account, req) => {
    const { operationId, projectId, environment, regeneration, source } = req.body || {};
    return ledger.reserve(account.id, { operationId: uuid(operationId, "operation"), projectId: uuid(projectId, "project"),
      environment: environmentIn(environment), regeneration: regeneration === true, source: sourceIn(source) });
  }));
  router.get("/operations/:id", signedIn((account, req) => ledger.status(account.id, uuid(req.params.id, "operation"))));
  router.post("/operations/:id/confirm", signedIn((account, req) => ledger.confirm(account.id, uuid(req.params.id, "operation"))));
  router.post("/operations/:id/release", signedIn((account, req) => {
    const { projectId, environment, source } = req.body || {};
    const attempt = projectId === undefined ? undefined
      : { projectId: uuid(projectId, "project"), environment: environmentIn(environment), source: sourceIn(source) };
    return ledger.release(account.id, uuid(req.params.id, "operation"), attempt);
  }));

  // App Store Server Notifications, version 2. Apple signs them; a refusal (4xx/5xx) makes Apple send it again.
  router.post("/app-store/notifications", route(async req => {
    await ledger.recordNotification(appStore.readNotification(req.body?.signedPayload));
  }));

  return { router, generationGate: createGenerationGate({ ledger, signedIn, uuid, isDraft: isLyrics }) };
}

module.exports = { createRouter };
