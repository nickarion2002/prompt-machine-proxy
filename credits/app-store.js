const { X509Certificate } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { decode, signatureIsValid } = require("./jws");
const { CreditsError } = require("./errors");

// Extension ids Apple puts in the certificates that sign App Store data (DER of 1.2.840.113635.100.6.11.1 on the
// signing certificate, 1.2.840.113635.100.6.2.1 on the intermediate one).
const APP_STORE_SIGNING = Buffer.from("060a2a864886f76364060b01", "hex");
const APPLE_INTERMEDIATE = Buffer.from("060a2a864886f76364060201", "hex");
const APPLE_ROOT_G3_SHA256 = "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79";

function appleRoot() {
  const root = new X509Certificate(readFileSync(join(__dirname, "certs", "AppleRootCA-G3.pem")));
  if (root.fingerprint256 !== APPLE_ROOT_G3_SHA256) throw new Error("The Apple root certificate file was changed.");
  return root;
}

/// Verifies data signed by the App Store: its certificate chain must end in `root` and be meant for App Store data.
/// Revocation lists (OCSP) are not asked; see credits/README.md.
function createChainVerifier(root, { now = Date.now } = {}) {
  return function verifySigned(jws) {
    const token = decode(jws, "invalid_transaction");
    const refuse = () => new CreditsError(422, "invalid_transaction");
    let chain;
    try {
      const { x5c } = token.header;
      if (!Array.isArray(x5c) || x5c.length !== 3) throw new Error("chain");
      chain = x5c.map(item => new X509Certificate(Buffer.from(item, "base64")));
    } catch { throw refuse(); }
    const [leaf, intermediate, sentRoot] = chain;
    // The time the data was signed: an old transaction stays valid after its signing certificate has expired.
    const at = Number.isFinite(token.payload.signedDate) ? Math.min(token.payload.signedDate, now()) : now();
    const inTime = cert => Date.parse(cert.validFrom) <= at + 60_000 && at <= Date.parse(cert.validTo);
    const ok = sentRoot.raw.equals(root.raw)
      && intermediate.ca && !leaf.ca
      && intermediate.checkIssued(root) && intermediate.verify(root.publicKey)
      && leaf.checkIssued(intermediate) && leaf.verify(intermediate.publicKey)
      && leaf.raw.includes(APP_STORE_SIGNING) && intermediate.raw.includes(APPLE_INTERMEDIATE)
      && chain.every(inTime)
      && token.header.alg === "ES256" && signatureIsValid(token, leaf.publicKey);
    if (!ok) throw refuse();
    return token.payload;
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const asDate = value => (Number.isFinite(value) && value > 0 ? new Date(value) : undefined);

/// Reads App Store data for this app. `verifySigned` decides whom to believe; `environmentNames` maps the store's
/// own names to ours, and only the environments in `environments` are accepted.
function createAppStore({ verifySigned, bundleId, appAppleId, environments, packs,
  environmentNames = { Production: "production", Sandbox: "sandbox" } }) {
  function environmentOf(name) {
    const environment = Object.hasOwn(environmentNames, name) ? environmentNames[name] : undefined;
    if (!environment || !environments.includes(environment)) throw new CreditsError(422, "wrong_environment");
    return environment;
  }

  /// A verified purchase of one of our packs, or a refusal.
  function readTransaction(jws) {
    const payload = verifySigned(jws);
    if (payload.bundleId !== bundleId) throw new CreditsError(422, "wrong_app");
    const environment = environmentOf(payload.environment);
    const each = Object.hasOwn(packs, payload.productId) ? packs[payload.productId] : undefined;
    if (!each || payload.type !== "Consumable") throw new CreditsError(422, "unknown_product");
    const quantity = payload.quantity ?? 1;
    const purchasedAt = asDate(payload.purchaseDate), signedAt = asDate(payload.signedDate);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10 || !purchasedAt || !signedAt
        || typeof payload.transactionId !== "string" || !/^[0-9A-Za-z-]{1,64}$/.test(payload.transactionId)) {
      throw new CreditsError(422, "invalid_transaction");
    }
    if (payload.inAppOwnershipType && payload.inAppOwnershipType !== "PURCHASED") throw new CreditsError(422, "not_the_purchaser");
    const token = typeof payload.appAccountToken === "string" && UUID.test(payload.appAccountToken)
      ? payload.appAccountToken.toLowerCase() : undefined;
    const credits = each * quantity;
    // A partial refund (revocationPercentage, in thousandths of a percent) takes whole credits only.
    const share = Number.isFinite(payload.revocationPercentage)
      ? Math.min(Math.max(payload.revocationPercentage, 0), 100_000) / 100_000 : 1;
    return {
      environment, transactionId: payload.transactionId, productId: payload.productId, quantity, credits,
      purchasedAt, signedAt, appAccountToken: token,
      refundCredits: asDate(payload.revocationDate) ? Math.floor(credits * share) : undefined,
    };
  }

  /// A verified App Store Server Notification (version 2). `transaction` only for the events that can change a
  /// balance, and only for our packs.
  function readNotification(signedPayload) {
    const payload = verifySigned(signedPayload);
    const type = payload.notificationType, signedAt = asDate(payload.signedDate);
    if (typeof payload.notificationUUID !== "string" || !UUID.test(payload.notificationUUID)
        || typeof type !== "string" || !signedAt) throw new CreditsError(422, "invalid_notification");
    const data = payload.data || {};
    if (payload.data && data.bundleId !== bundleId) throw new CreditsError(422, "wrong_app");
    const environment = environmentOf(data.environment || payload.summary?.environment || payload.externalPurchaseToken?.environment);
    if (environment === "production" && appAppleId && data.appAppleId !== appAppleId) throw new CreditsError(422, "wrong_app");
    const notification = { id: payload.notificationUUID.toLowerCase(), type, environment, signedAt };
    if (["ONE_TIME_CHARGE", "REFUND", "REFUND_REVERSED"].includes(type) && data.signedTransactionInfo) {
      try {
        notification.transaction = readTransaction(data.signedTransactionInfo);
      } catch (error) {
        // A subscription's refund, for example: not ours to act on.
        if (error.code !== "unknown_product") throw error;
      }
      if (notification.transaction && notification.transaction.environment !== environment) {
        throw new CreditsError(422, "wrong_environment");
      }
    }
    return notification;
  }

  return { readTransaction, readNotification };
}

module.exports = { createAppStore, createChainVerifier, appleRoot, APP_STORE_SIGNING, APPLE_INTERMEDIATE };
