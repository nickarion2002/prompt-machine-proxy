const { createHash, createPublicKey, verify } = require("node:crypto");
const { CreditsError } = require("./errors");

const sha256Hex = text => createHash("sha256").update(text).digest("hex");

function parsePart(part) {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error("not base64url");
  const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
  return value;
}

/// Splits a compact JWS. Nothing in it is trusted until `signatureIsValid` says so.
function decode(token, code) {
  try {
    if (typeof token !== "string" || token.length > 20_000) throw new Error("size");
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("parts");
    return { header: parsePart(parts[0]), payload: parsePart(parts[1]),
      signed: Buffer.from(`${parts[0]}.${parts[1]}`), signature: Buffer.from(parts[2], "base64url") };
  } catch {
    throw new CreditsError(400, code);
  }
}

/// The algorithm follows from the trusted key, never from the token: an RSA key means RS256, a P-256 key ES256.
function signatureIsValid(token, key) {
  if (key.asymmetricKeyType === "rsa") {
    return token.header.alg === "RS256" && verify("RSA-SHA256", token.signed, key, token.signature);
  }
  if (key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1") {
    return token.header.alg === "ES256" && verify("SHA256", token.signed, { key, dsaEncoding: "ieee-p1363" }, token.signature);
  }
  return false;
}

/// The public keys a provider publishes, kept for an hour. An unknown key id is looked up again, at most once a
/// minute, because providers rotate their keys.
function createKeySet({ url, fetchJSON = defaultFetchJSON, now = Date.now, keepMs = 3_600_000, retryMs = 60_000 }) {
  let keys = new Map();
  let fetchedAt = -Infinity;
  let loading = null;

  function load() {
    loading ||= (async () => {
      const body = await fetchJSON(url);
      const next = new Map();
      for (const jwk of body?.keys || []) {
        if (jwk.kid && (!jwk.use || jwk.use === "sig")) next.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }));
      }
      if (!next.size) throw new Error("no keys");
      keys = next;
      fetchedAt = now();
    })().finally(() => { loading = null; });
    return loading;
  }

  return async function keyFor(kid) {
    const age = now() - fetchedAt;
    if (age > keepMs || (!keys.has(kid) && age > retryMs)) {
      try { await load(); } catch {
        // A provider that does not answer is not a wrong token: the app tries again later.
        if (!keys.has(kid)) throw new CreditsError(503, "identity_provider_unavailable");
      }
    }
    return keys.get(kid);
  };
}

async function defaultFetchJSON(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

module.exports = { decode, signatureIsValid, createKeySet, sha256Hex };
