const { createPrivateKey, sign } = require("node:crypto");

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");

/// Ends the app's access to an Apple account when the account is deleted here. The phone sends a fresh authorization code
/// (valid five minutes, once): it is exchanged for a token and the token revoked. Nothing of it is stored or logged.
/// https://developer.apple.com/documentation/technotes/tn3194-handling-account-deletions-and-revoking-tokens-for-sign-in-with-apple
function createAppleAccess({ teamId, keyId, privateKey, bundleId, fetch = global.fetch, now = Date.now }) {
  const key = createPrivateKey(privateKey);

  function clientSecret() {
    const seconds = Math.floor(now() / 1000);
    const content = `${encode({ alg: "ES256", kid: keyId })}.${encode({ iss: teamId, iat: seconds, exp: seconds + 300,
      aud: "https://appleid.apple.com", sub: bundleId })}`;
    return `${content}.${sign("SHA256", Buffer.from(content), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
  }

  async function post(path, fields) {
    const answer = await fetch(`https://appleid.apple.com/auth/${path}`, { method: "POST", signal: AbortSignal.timeout(8_000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: bundleId, client_secret: clientSecret(), ...fields }).toString() });
    if (!answer.ok) throw new Error(`Apple answered ${answer.status}`);
    return answer;
  }

  return async function revoke({ subject, authorizationCode }) {
    const tokens = await (await post("token", { grant_type: "authorization_code", code: authorizationCode })).json();
    // The code must be of the account being deleted, not of another Apple account on that phone.
    const { sub } = JSON.parse(Buffer.from(String(tokens.id_token).split(".")[1] || "", "base64url").toString());
    if (sub !== subject) throw new Error("The code belongs to another Apple account");
    await post("revoke", { token: tokens.refresh_token, token_type_hint: "refresh_token" });
  };
}

module.exports = { createAppleAccess };
