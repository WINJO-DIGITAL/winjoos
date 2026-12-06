import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Sql } from "postgres";

/**
 * A small, owned migration runner. Files are `NNNN_name.sql`, applied in order, each in its own transaction, under an
 * advisory lock so two deploys cannot migrate at once. The checksum of every applied file is recorded; changing a file
 * after it has run is refused, because the database would no longer match the code.
 */
export type Migration = { version: string; name: string; sql: string; checksum: string };
export type MigrationResult = { applied: string[]; alreadyApplied: string[] };

const FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const LOCK_KEY = 74_811_202; // arbitrary, fixed: "WINJO OS migrations"

export const DEFAULT_MIGRATIONS_DIR = path.join(process.cwd(), "db", "migrations");

export async function loadMigrations(dir = DEFAULT_MIGRATIONS_DIR): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const migrations: Migration[] = [];
  for (const file of files) {
    const match = FILE.exec(file);
    if (!match) throw new Error(`Migration file name not recognised: ${file} (expected NNNN_name.sql)`);
    const sql = await readFile(path.join(dir, file), "utf8");
    migrations.push({ version: match[1], name: match[2], sql, checksum: createHash("sha256").update(sql).digest("hex") });
  }
  const versions = migrations.map((m) => m.version);
  if (new Set(versions).size !== versions.length) throw new Error("Two migration files share a version number");
  return migrations;
}

export async function migrate(sql: Sql, migrations: Migration[]): Promise<MigrationResult> {
  const reserved = await sql.reserve();
  try {
    await reserved`select pg_advisory_lock(${LOCK_KEY})`;
    await reserved`create schema if not exists os`;
    await reserved`
      create table if not exists os.schema_migrations (
        version text primary key,
        name text not null,
        checksum text not null,
        applied_at timestamptz not null default now()
      )`;
    const rows = await reserved<{ version: string; checksum: string }[]>`select version, checksum from os.schema_migrations`;
    const done = new Map(rows.map((r) => [r.version, r.checksum]));

    for (const [version, checksum] of done) {
      const file = migrations.find((m) => m.version === version);
      if (!file) throw new Error(`Database has migration ${version}, which is missing from the code`);
      if (file.checksum !== checksum) throw new Error(`Migration ${version}_${file.name} was changed after it was applied`);
    }

    const result: MigrationResult = { applied: [], alreadyApplied: [] };
    for (const m of migrations) {
      if (done.has(m.version)) {
        result.alreadyApplied.push(m.version);
        continue;
      }
      // Explicit BEGIN/COMMIT on the reserved connection, so the advisory lock and the transaction share a session.
      await reserved`begin`;
      try {
        await reserved.unsafe(m.sql);
        await reserved`insert into os.schema_migrations (version, name, checksum) values (${m.version}, ${m.name}, ${m.checksum})`;
        await reserved`commit`;
      } catch (err) {
        await reserved`rollback`.catch(() => {});
        throw new Error(`Migration ${m.version}_${m.name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      result.applied.push(m.version);
    }
    return result;
  } finally {
    await reserved`select pg_advisory_unlock(${LOCK_KEY})`.catch(() => {});
    reserved.release();
  }
}
