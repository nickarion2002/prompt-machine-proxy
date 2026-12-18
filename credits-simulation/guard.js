/// Everything in this folder invents identities and purchases. It runs only on a developer's Mac, against a database on
/// that Mac. The deployed server (server.js, credits/) never loads it, and no setting makes it.
function assertLocalOnly({ env = process.env, databaseURL } = {}) {
  if (env.NODE_ENV === "production" || env.RENDER || env.RENDER_SERVICE_ID || env.CREDITS_ENABLED === "true") {
    throw new Error("Simulated identities and purchases cannot run on a deployed server.");
  }
  if (databaseURL) {
    const { hostname } = new URL(databaseURL);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname)) {
      throw new Error("Simulated identities and purchases use only a database on this computer.");
    }
  }
}

module.exports = { assertLocalOnly };
