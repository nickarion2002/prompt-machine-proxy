/// A refusal the app can act on: an HTTP status and a stable code, never a personal detail.
class CreditsError extends Error {
  constructor(status, code, extra = undefined) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

module.exports = { CreditsError };
