const { decode, signatureIsValid, createKeySet, sha256Hex } = require("./jws");
const { CreditsError } = require("./errors");

const CLOCK_SKEW_S = 60;

// https://developer.apple.com/documentation/signinwithapple/verifying-a-user
// https://developers.google.com/identity/sign-in/ios/backend-auth
function realProviders({ bundleId, googleClientIds }) {
  const providers = {
    apple: {
      issuers: ["https://appleid.apple.com"],
      audiences: [bundleId],
      keyFor: createKeySet({ url: "https://appleid.apple.com/auth/keys" }),
    },
  };
  if (googleClientIds.length) {
    providers.google = {
      issuers: ["https://accounts.google.com", "accounts.google.com"],
      audiences: googleClientIds,
      keyFor: createKeySet({ url: "https://www.googleapis.com/oauth2/v3/certs" }),
    };
  }
  return providers;
}

/// Checks a provider's identity token: signature, issuer, audience, times and the one-time value of this sign-in.
/// Returns the provider's stable id for the person. An e-mail, a name or an id sent by the app is never used.
function createIdentityVerifier(providers, { now = Date.now } = {}) {
  return async function verifyIdentity({ provider, identityToken, nonce }) {
    const trusted = Object.hasOwn(providers, provider) ? providers[provider] : undefined;
    if (!trusted) throw new CreditsError(400, "unsupported_provider");
    const token = decode(identityToken, "invalid_identity_token");
    const refuse = () => new CreditsError(401, "invalid_identity_token");
    const key = typeof token.header.kid === "string" ? await trusted.keyFor(token.header.kid) : undefined;
    if (!key || !signatureIsValid(token, key)) throw refuse();
    const { iss, aud, exp, iat, sub, nonce: signedNonce } = token.payload;
    const seconds = now() / 1000;
    if (!trusted.issuers.includes(iss) || typeof aud !== "string" || !trusted.audiences.includes(aud)) throw refuse();
    if (!Number.isFinite(exp) || exp + CLOCK_SKEW_S <= seconds) throw refuse();
    if (!Number.isFinite(iat) || iat - CLOCK_SKEW_S > seconds) throw refuse();
    if (typeof sub !== "string" || !sub || sub.length > 255) throw refuse();
    // The app gives the provider the SHA-256 of our value and sends us the value itself.
    if (typeof nonce !== "string" || !nonce || signedNonce !== sha256Hex(nonce)) throw refuse();
    return { provider, subject: sub, nonceHash: sha256Hex(nonce) };
  };
}

module.exports = { createIdentityVerifier, realProviders };
