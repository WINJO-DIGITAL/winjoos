/**
 * Applies database migrations. Uses MIGRATION_DATABASE_URL when set (a direct, non-pooled connection, which DDL and
 * advisory locks need on Supabase), otherwise DATABASE_URL.
 *   npm run db:migrate
 */
import { createPool } from "@/lib/db";
import { loadMigrations, migrate } from "@/lib/migrations";

const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) {
  console.error("Set MIGRATION_DATABASE_URL or DATABASE_URL.");
  process.exit(1);
}
const pool = createPool(url, { max: 1 });
try {
  const result = await migrate(pool, await loadMigrations());
  console.log(result.applied.length ? `Applied: ${result.applied.join(", ")}` : "Database is up to date.");
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
