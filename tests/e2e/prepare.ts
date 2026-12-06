/**
 * Prepares a database for the browser tests: a throwaway Postgres (or E2E_ADMIN_DATABASE_URL in CI), migrated, with
 * one owner account. Writes tests/e2e/.state.json for playwright.config.ts and the tests. Run by `npm run e2e`.
 */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import postgres from "postgres";
import { createPool } from "@/lib/db";
import { loadMigrations, migrate } from "@/lib/migrations";
import { createUser } from "@/modules/platform";
import { startLocalPostgres } from "../support/local-postgres";

let adminUrl = process.env.E2E_ADMIN_DATABASE_URL;
let pgDir: string | null = null;
if (!adminUrl) {
  const pg = await startLocalPostgres();
  adminUrl = pg.adminUrl;
  pgDir = pg.dir;
}
const name = `wos_e2e_${randomBytes(4).toString("hex")}`;
const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
await admin.unsafe(`create database ${name}`);
await admin.end();
const databaseUrl = adminUrl.replace(/\/[^/?]+(\?|$)/, `/${name}$1`);

const pool = createPool(databaseUrl, { max: 2 });
await migrate(pool, await loadMigrations());
const email = "owner@e2e.winjo.test";
const password = "e2e correct horse battery";
await createUser(pool, { email, displayName: "E2E Owner", password, ventureSlug: "winjo-digital", role: "owner", actor: { type: "system" } });
await pool.end();

const state = {
  databaseUrl, pgDir, email, password,
  dataKey: randomBytes(32).toString("base64"),
  cronSecret: randomBytes(32).toString("base64url"),
};
writeFileSync(new URL("./.state.json", import.meta.url), JSON.stringify(state, null, 2));
console.log(`E2E database ready: ${name}`);
