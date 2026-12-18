const { execFileSync } = require("node:child_process");
const { createPrivateKey, createSign, generateKeyPairSync, randomUUID, sign, X509Certificate } = require("node:crypto");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { assertLocalOnly } = require("./guard");
const { createChainVerifier, createAppStore } = require("../credits/app-store");
const { decode, signatureIsValid, createKeySet } = require("../credits/jws");
const { CreditsError } = require("../credits/errors");
const { PACKS } = require("../credits/config");

const BUNDLE_ID = "com.Traian.PromptMaschine.Prompt-Maschine";
const GOOGLE_CLIENT_ID = "simulated-client.apps.googleusercontent.com";
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");

/// Certificates shaped like the App Store's (root, intermediate, signing), made now with openssl. `marks: false`
/// leaves out Apple's extension on the signing certificate.
function makeChain({ marks = true } = {}) {
  const folder = mkdtempSync(join(tmpdir(), "pmchain-"));
  const file = name => join(folder, name);
  const openssl = (...args) => execFileSync("openssl", args, { cwd: folder, stdio: ["ignore", "ignore", "pipe"] });
  try {
    writeFileSync(file("ext.cnf"), `
[req]
distinguished_name = dn
[dn]
[root]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
[intermediate]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
1.2.840.113635.100.6.2.1 = ASN1:NULL
[leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
${marks ? "1.2.840.113635.100.6.11.1 = ASN1:NULL" : ""}
`);
    const make = (name, issuer) => {
      openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${name}.key`);
      openssl("req", "-new", "-key", `${name}.key`, "-subj", `/CN=Simulated ${name}`, "-config", "ext.cnf", "-out", `${name}.csr`);
      openssl("x509", "-req", "-in", `${name}.csr`, "-days", "3650", "-sha256", "-extfile", "ext.cnf", "-extensions", name,
        "-set_serial", String(1 + Math.floor(Math.random() * 1e9)), "-out", `${name}.pem`,
        ...(issuer ? ["-CA", `${issuer}.pem`, "-CAkey", `${issuer}.key`] : ["-signkey", `${name}.key`]));
      return new X509Certificate(readFileSync(file(`${name}.pem`)));
    };
    const root = make("root"), intermediate = make("intermediate", "root"), leaf = make("leaf", "intermediate");
    return { root, x5c: [leaf, intermediate, root].map(cert => cert.raw.toString("base64")), key: createPrivateKey(readFileSync(file("leaf.key"))) };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/// Apple, Google and the App Store played by this Mac, with keys made at start. The checks are the server's own: only
/// whom they believe differs.
function createSimulation({ now = Date.now } = {}) {
  assertLocalOnly();
  const people = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...people.publicKey.export({ format: "jwk" }), kid: "simulated-1", use: "sig", alg: "RS256" };
  const keyFor = createKeySet({ url: "simulated", fetchJSON: async () => ({ keys: [jwk] }) });
  const issuers = { apple: "https://appleid.apple.com", google: "https://accounts.google.com" };
  const audiences = { apple: BUNDLE_ID, google: GOOGLE_CLIENT_ID };
  const chain = makeChain();
  const verifyChain = createChainVerifier(chain.root, { now });

  function identityToken({ provider = "apple", subject, nonceHash, key = people.privateKey, header = {}, claims = {} }) {
    const seconds = Math.floor(now() / 1000);
    const head = encode({ alg: "RS256", kid: jwk.kid, ...header });
    const body = encode({ iss: issuers[provider], aud: audiences[provider], sub: subject, iat: seconds, exp: seconds + 600, nonce: nonceHash, ...claims });
    return `${head}.${body}.${createSign("RSA-SHA256").update(`${head}.${body}`).sign(key).toString("base64url")}`;
  }

  function signStoreData(payload, { by = chain } = {}) {
    const head = encode({ alg: "ES256", x5c: by.x5c });
    const body = encode({ signedDate: now(), ...payload });
    return `${head}.${body}.${sign("SHA256", Buffer.from(`${head}.${body}`), { key: by.key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
  }

  const purchase = ({ productId, appAccountToken, quantity = 1, transactionId = `sim-${randomUUID()}`, ...more }) => ({
    transactionId, originalTransactionId: transactionId, bundleId: BUNDLE_ID, productId, quantity, type: "Consumable",
    inAppOwnershipType: "PURCHASED", purchaseDate: now(), environment: "Simulation", appAccountToken, ...more });

  const notification = ({ type, transaction, signedDate = now(), id = randomUUID(), environment = "Simulation", ...data }) => signStoreData({
    notificationType: type, notificationUUID: id, version: "2.0", signedDate,
    data: { bundleId: BUNDLE_ID, environment, signedTransactionInfo: transaction && signStoreData({ ...transaction, signedDate }), ...data } });

  /// Xcode's local StoreKit signs with a certificate of its own. Its transaction ids start again in every session, so
  /// the purchase time is made part of them.
  function verifySigned(jws) {
    const token = decode(jws, "invalid_transaction");
    if (token.payload.environment !== "Xcode") return verifyChain(jws);
    const certificate = new X509Certificate(Buffer.from(token.header.x5c?.[0] || "", "base64"));
    if (!/StoreKit Testing/i.test(certificate.subject || "") || !signatureIsValid(token, certificate.publicKey)) {
      throw new CreditsError(422, "invalid_transaction");
    }
    return { ...token.payload, transactionId: `${token.payload.transactionId}-${token.payload.purchaseDate}` };
  }

  /// Sign in with Apple's side of a deletion: one-time codes of a person, and whose access was ended.
  const codes = new Map(), revoked = [];
  const apple = { down: false, revoked,
    code(subject) { const code = randomUUID(); codes.set(code, subject); return code; },
    async revoke({ subject, authorizationCode }) {
      if (apple.down) throw new Error("Apple does not answer");
      const owner = codes.get(authorizationCode);
      codes.delete(authorizationCode);
      if (owner !== subject) throw new Error("The code belongs to another Apple account");
      revoked.push(subject);
    } };

  return {
    chain, identityToken, signStoreData, purchase, notification, apple,
    providers: Object.fromEntries(Object.keys(issuers).map(name => [name, { issuers: [issuers[name]], audiences: [audiences[name]], keyFor }])),
    appStore: (options = {}) => createAppStore({ verifySigned, bundleId: BUNDLE_ID, environments: ["simulation"], packs: PACKS,
      environmentNames: { Simulation: "simulation", Xcode: "simulation" }, ...options }),
  };
}

module.exports = { createSimulation, makeChain, BUNDLE_ID, GOOGLE_CLIENT_ID };
