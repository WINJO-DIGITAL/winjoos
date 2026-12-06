import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { inject } from "vitest";
import { createPool, type Pool } from "@/lib/db";
import { loadMigrations, migrate } from "@/lib/migrations";

/** A fresh, fully migrated database per test file, dropped afterwards. */
export type TestDb = { pool: Pool; url: string; drop: () => Promise<void> };

export async function createTestDb(
  options: { migrate?: boolean; beforeMigrate?: (pool: Pool) => Promise<void> } = {},
): Promise<TestDb> {
  const adminUrl = inject("adminUrl");
  const name = `wos_test_${randomBytes(6).toString("hex")}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  await admin.unsafe(`create database ${name}`);
  await admin.end();
  const url = adminUrl.replace(/\/[^/?]+(\?|$)/, `/${name}$1`);
  const pool = createPool(url, { max: 10 });
  if (options.beforeMigrate) await options.beforeMigrate(pool);
  if (options.migrate !== false) await migrate(pool, await loadMigrations());
  return {
    pool,
    url,
    drop: async () => {
      await pool.end({ timeout: 5 });
      const a = postgres(adminUrl, { max: 1, onnotice: () => {} });
      await a.unsafe(`drop database if exists ${name} with (force)`);
      await a.end();
    },
  };
}

export const TEST_KEY = Buffer.alloc(32, 7);
