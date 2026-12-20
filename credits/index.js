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
  let play;
  let stopPlay;
  if (config.play) {
    const { createPlay } = require("./google-play");
    const { playApi } = require("./play-api");
    play = createPlay({ pool, ledger, api: playApi(config.play), config: config.play, environments: config.environments, log });
    stopPlay = play.start();
  }
  const { router, generationGate } = createRouter({ ledger, play, appStore, revokeApple, isLyrics, clientIp, log, environments: config.environments,
    verifyIdentity: createIdentityVerifier(providers, { now }) });
  // Deletions that wait for their day, or were interrupted.
  const deletions = setInterval(() => ledger.finishDeletions().catch(() => {}), 60_000);
  deletions.unref();
  return { router, generationGate, ledger, pool, close: () => { clearInterval(deletions); stopPlay?.(); return pool.end(); } };
}

/// The account API with the real Apple and Google, or null when CREDITS_ENABLED is not "true". Nothing in the
/// environment can replace these with simulated ones.
function createCreditsFromEnvironment({ env = process.env, clientIp, isLyrics }) {
  const config = readConfig(env);
  if (!config) return null;
  if (env.CREDITS_PLAY_ENABLED === "true") {
    try { config.play = require("./play-api").playConfig(env); }
    catch { console.error("[credits] Play configuration invalid, Android purchases disabled"); }
  }
  const appStore = createAppStore({ ...config, verifySigned: createChainVerifier(appleRoot()) });
  const revokeApple = config.appleKey && createAppleAccess({ ...config.appleKey, bundleId: config.bundleId });
  return createCredits({ config, providers: realProviders(config), appStore, revokeApple, isLyrics, clientIp });
}

module.exports = { createCredits, createCreditsFromEnvironment };
