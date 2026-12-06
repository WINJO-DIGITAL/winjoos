import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Starts a throwaway PostgreSQL server for tests when TEST_ADMIN_DATABASE_URL is not given (CI gives one). Uses the
 * machine's Postgres binaries; when running as root, the server runs as the "postgres" OS user, as Postgres requires.
 */
export type LocalPostgres = { adminUrl: string; dir: string; stop: () => void };

function findBin(): string {
  for (const v of ["17", "16", "15"]) {
    const dir = `/usr/lib/postgresql/${v}/bin`;
    if (existsSync(path.join(dir, "pg_ctl"))) return dir;
  }
  const which = spawnSync("sh", ["-c", "dirname $(command -v pg_ctl)"], { encoding: "utf8" });
  if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
  throw new Error("PostgreSQL binaries not found. Install PostgreSQL 15+ or set TEST_ADMIN_DATABASE_URL.");
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => (typeof addr === "object" && addr ? resolve(addr.port) : reject(new Error("no port"))));
    });
  });
}

export async function startLocalPostgres(): Promise<LocalPostgres> {
  const bin = findBin();
  const dir = mkdtempSync(path.join(tmpdir(), "winjo-os-pg-"));
  chmodSync(dir, 0o777);
  const dataDir = path.join(dir, "data");
  const port = await freePort();
  const asRoot = process.getuid?.() === 0;
  const run = (cmd: string, args: string[]) =>
    asRoot ? execFileSync("runuser", ["-u", "postgres", "--", path.join(bin, cmd), ...args], { stdio: "pipe" })
           : execFileSync(path.join(bin, cmd), args, { stdio: "pipe" });

  run("initdb", ["-D", dataDir, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--locale=C.UTF-8"]);
  run("pg_ctl", ["-D", dataDir, "-l", path.join(dir, "log"), "-w", "-o",
    `-p ${port} -k ${dir} -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=200`, "start"]);

  return { adminUrl: `postgres://postgres@127.0.0.1:${port}/postgres`, dir, stop: () => stopLocalPostgres(dir) };
}

/** Stops a server started by startLocalPostgres and removes its files. Safe to call twice. */
export function stopLocalPostgres(dir: string): void {
  const bin = findBin();
  const dataDir = path.join(dir, "data");
  const args = ["-D", dataDir, "-m", "immediate", "stop"];
  try {
    if (process.getuid?.() === 0) execFileSync("runuser", ["-u", "postgres", "--", path.join(bin, "pg_ctl"), ...args], { stdio: "pipe" });
    else execFileSync(path.join(bin, "pg_ctl"), args, { stdio: "pipe" });
  } catch { /* already stopped */ }
  rmSync(dir, { recursive: true, force: true });
}
