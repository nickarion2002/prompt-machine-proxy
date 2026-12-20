const { execFileSync } = require("node:child_process");
const { existsSync, mkdtempSync, rmSync } = require("node:fs");
const { createServer } = require("node:net");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const BIN = [process.env.PG_BIN, "/opt/homebrew/opt/postgresql@17/bin", "/usr/local/opt/postgresql@17/bin", "/usr/lib/postgresql/17/bin"]
  .find(folder => folder && existsSync(join(folder, process.platform === "win32" ? "initdb.exe" : "initdb")));

const freePort = () => new Promise(resolve => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

/// A PostgreSQL server of its own in a new folder, reachable only from this computer. `folder` keeps the data between
/// runs (restart checks); without it the data is deleted by `stop`.
async function startDatabase({ folder } = {}) {
  if (!BIN) throw new Error("PostgreSQL 17 was not found. Set PG_BIN to the folder with initdb.");
  const root = folder || mkdtempSync(join(tmpdir(), "pmcredits-"));
  const data = join(root, "data");
  const env = { ...process.env, LC_ALL: "C" };
  if (!existsSync(data)) {
    execFileSync(join(BIN, process.platform === "win32" ? "initdb.exe" : "initdb"), ["-D", data, "-U", "credits", "-A", "trust", "-E", "UTF8", "--no-locale"], { stdio: "ignore", env });
  }
  const port = await freePort();
  const options = `-c listen_addresses=127.0.0.1 -c port=${port} -c unix_socket_directories= -c max_connections=60`;
  const start = () => execFileSync(join(BIN, process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl"), ["-D", data, "-l", join(root, "postgres.log"), "-o", options, "-w", "start"], { stdio: "ignore", env });
  const stop = () => execFileSync(join(BIN, process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl"), ["-D", data, "-m", "fast", "-w", "stop"], { stdio: "ignore", env });
  start();
  return {
    url: `postgres://credits@127.0.0.1:${port}/postgres`,
    folder: root,
    restart() { stop(); start(); },
    stop() {
      stop();
      if (!folder) rmSync(root, { recursive: true, force: true });
    },
  };
}

module.exports = { startDatabase, hasPostgres: Boolean(BIN), BIN };
