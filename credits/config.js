// Account credits are off unless CREDITS_ENABLED=true. Only real providers can be configured here: simulated
// identities and purchases are not part of this folder and cannot be reached from any of these settings.
const STORE_ENVIRONMENTS = ["production", "sandbox"];

// Packs the server sells credits for. A transaction for any other product adds nothing.
const PACKS = {
  "com.promptmaschine.generations.3": 3,
  "com.promptmaschine.generations.5": 5,
  "com.promptmaschine.generations.10": 10,
};

const list = value => String(value || "").split(",").map(item => item.trim()).filter(Boolean);

function positive(env, name, fallback) {
  if (env[name] === undefined || env[name] === "") return fallback;
  const value = Number(env[name]);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number.`);
  return value;
}

/// The configuration, or null when account credits are off. Throws when they are on but incomplete, so a
/// half-configured server does not start accepting purchases.
function readConfig(env = process.env) {
  if (env.CREDITS_ENABLED !== "true") return null;
  if (!env.CREDITS_DATABASE_URL) throw new Error("CREDITS_DATABASE_URL is required when CREDITS_ENABLED=true.");
  const environments = list(env.CREDITS_STORE_ENVIRONMENTS || "production");
  const unknown = environments.filter(name => !STORE_ENVIRONMENTS.includes(name));
  if (!environments.length || unknown.length) {
    throw new Error("CREDITS_STORE_ENVIRONMENTS accepts only production and sandbox.");
  }
  // How long a deletion waits before it is final is a decision, not a default: 0 deletes at once.
  const graceDays = Number(env.CREDITS_DELETION_GRACE_DAYS);
  if (!env.CREDITS_DELETION_GRACE_DAYS || !Number.isFinite(graceDays) || graceDays < 0) {
    throw new Error("CREDITS_DELETION_GRACE_DAYS is required: the days before a requested account deletion is final, 0 for at once.");
  }
  // All three, or none: without them a deleted Apple account keeps the app in its Sign in with Apple list, and the person
  // is told how to remove it.
  const apple = { teamId: env.CREDITS_APPLE_TEAM_ID, keyId: env.CREDITS_APPLE_KEY_ID, privateKey: env.CREDITS_APPLE_PRIVATE_KEY };
  const given = Object.values(apple).filter(Boolean).length;
  if (given % 3) throw new Error("CREDITS_APPLE_TEAM_ID, CREDITS_APPLE_KEY_ID and CREDITS_APPLE_PRIVATE_KEY are needed together.");
  const appAppleId = env.CREDITS_APP_APPLE_ID ? Number(env.CREDITS_APP_APPLE_ID) : undefined;
  return {
    database: { connectionString: env.CREDITS_DATABASE_URL, ssl: env.CREDITS_DATABASE_SSL === "true" },
    bundleId: env.CREDITS_BUNDLE_ID || "com.Traian.PromptMaschine.Prompt-Maschine",
    appAppleId,
    googleClientIds: list(env.CREDITS_GOOGLE_CLIENT_IDS),
    environments,
    packs: PACKS,
    reservationMs: positive(env, "CREDITS_RESERVATION_MINUTES", 30) * 60_000,
    sessionMs: positive(env, "CREDITS_SESSION_DAYS", 180) * 86_400_000,
    challengeMs: 10 * 60_000,
    deletionGraceMs: graceDays * 86_400_000,
    appleKey: given ? apple : undefined,
  };
}

module.exports = { readConfig, PACKS, STORE_ENVIRONMENTS };
