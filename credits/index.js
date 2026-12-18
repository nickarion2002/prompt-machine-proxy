const { createPool } = require("./database");
const { createLedger } = require("./ledger");
const { createIdentityVerifier, realProviders } = require("./identity");
const { createAppStore, createChainVerifier, appleRoot } = require("./app-store");
const { createRouter } = require("./routes");
const { createAppleAccess } = require("./apple-access");
const { readConfig } = require("./config");

/// The account API over a database, with whom to believe passed in. `isLyrics` tells a request for lyrics from others.
function createCredits({ config, providers, appStore, revokeApple, isLyrics, clientIp, log, now }) {
  const pool = createPool(config.database);
  const ledger = createLedger(pool, { ...config, now });
  const { router, generationGate } = createRouter({ ledger, appStore, revokeApple, isLyrics, clientIp, log, environments: config.environments,
    verifyIdentity: createIdentityVerifier(providers, { now }) });
  // Deletions that wait for their day, or were interrupted.
  const deletions = setInterval(() => ledger.finishDeletions().catch(() => {}), 60_000);
  deletions.unref();
  return { router, generationGate, ledger, pool, close: () => { clearInterval(deletions); return pool.end(); } };
}

/// The account API with the real Apple and Google, or null when CREDITS_ENABLED is not "true". Nothing in the
/// environment can replace these with simulated ones.
function createCreditsFromEnvironment({ env = process.env, clientIp, isLyrics }) {
  const config = readConfig(env);
  if (!config) return null;
  const appStore = createAppStore({ ...config, verifySigned: createChainVerifier(appleRoot()) });
  const revokeApple = config.appleKey && createAppleAccess({ ...config.appleKey, bundleId: config.bundleId });
  return createCredits({ config, providers: realProviders(config), appStore, revokeApple, isLyrics, clientIp });
}

module.exports = { createCredits, createCreditsFromEnvironment };
