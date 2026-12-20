const { GoogleAuth, OAuth2Client } = require("google-auth-library");
const { createPrivateKey } = require("node:crypto");
const { CreditsError } = require("./errors");

const PACKAGE = "com.traianarion.promptmaschine";
const PACKS = new Map([3, 5, 10].map(n => [`prompt_maschine_generations_${n}`, n]));
const ROOT = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}/purchases`;

function playConfig(env) {
  if (env.CREDITS_PLAY_ENABLED !== "true") return null;
  const audience = env.CREDITS_PLAY_RTDN_AUDIENCE;
  const email = env.CREDITS_PLAY_RTDN_EMAIL;
  const subscription = env.CREDITS_PLAY_RTDN_SUBSCRIPTION;
  const tokenKey = env.CREDITS_PLAY_TOKEN_KEY;
  try {
    const { client_email, private_key } = JSON.parse(env.CREDITS_PLAY_SERVICE_ACCOUNT_JSON);
    if (!/^https:\/\/[a-z0-9.-]+\/v1\/google-play\/notifications$/.test(audience) ||
        !/^projects\/[a-z0-9-]+\/subscriptions\/[a-zA-Z0-9_-]+$/.test(subscription) ||
        ![client_email, email].every(v => /^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(v)) ||
        email === client_email || !/^[0-9a-f]{64}$/i.test(tokenKey) ||
        createPrivateKey(private_key).asymmetricKeyType !== "rsa") throw new Error();
    return { audience, email, subscription, tokenKey: Buffer.from(tokenKey, "hex"),
      credentials: { client_email, private_key }, sandboxOnly: env.CREDITS_PLAY_PRODUCTION !== "true" };
  } catch {
    throw new Error("Google Play configuration incomplete or invalid.");
  }
}

function playApi(config) {
  const auth = new GoogleAuth({ credentials: config.credentials, scopes: ["https://www.googleapis.com/auth/androidpublisher"] });
  const verifier = new OAuth2Client();
  async function call(path, method = "GET") {
    try {
      const bearer = await auth.getAccessToken();
      if (!bearer) throw new Error();
      const response = await fetch(ROOT + path, { method, redirect: "error", signal: AbortSignal.timeout(8000),
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        ...(method === "POST" ? { body: "{}" } : {}) });
      if (method === "GET" && path.startsWith("/products/") && [400,404,410].includes(response.status)) {
        throw new CreditsError(422, "invalid_purchase");
      }
      if (!response.ok) throw new Error();
      if (method !== "POST") return await response.json();
      await response.text();
    } catch (error) {
      if (error instanceof CreditsError) throw error;
      throw new CreditsError(503, "play_unavailable");
    }
  }
  const path = (product, token) => `/products/${encodeURIComponent(product)}/tokens/${encodeURIComponent(token)}`;
  return {
    read: (product, token) => call(path(product, token)),
    acknowledge: (product, token) => call(path(product, token) + ":acknowledge", "POST"),
    voids: (start, end, token) => call("/voidedpurchases?" + new URLSearchParams(token ? { token, type: "0", includeQuantityBasedPartialRefund: "true" } :
      { type: "0", startTime: String(start), endTime: String(end), maxResults: "1000", includeQuantityBasedPartialRefund: "true" })),
    async verify(idToken) {
      try {
        const ticket = await verifier.verifyIdToken({ idToken, audience: config.audience });
        return ticket.getPayload();
      } catch { throw new CreditsError(401, "invalid_push"); }
    },
  };
}

module.exports = { PACKAGE, PACKS, playConfig, playApi };
