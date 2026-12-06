import { mkdtemp, writeFile, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrations, migrate, DEFAULT_MIGRATIONS_DIR } from "@/lib/migrations";
import { createTestDb, type TestDb } from "../support/db";

describe("migrations", () => {
  let t: TestDb;
  beforeAll(async () => { t = await createTestDb({ migrate: false }); });
  afterAll(async () => { await t.drop(); });

  it("apply from an empty database, then do nothing on a second run", async () => {
    const migrations = await loadMigrations();
    const first = await migrate(t.pool, migrations);
    expect(first.applied).toEqual(migrations.map((m) => m.version));
    const second = await migrate(t.pool, migrations);
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toEqual(migrations.map((m) => m.version));
  });

  it("seed the WINJO Digital venture, its sales pipeline and the recurring jobs", async () => {
    const ventures = await t.pool`select slug, tenant_id::text from os.ventures`;
    expect(ventures).toEqual([{ slug: "winjo-digital", tenant_id: "00000000-0000-4000-8000-000000000001" }]);
    const schedules = await t.pool`select name from os.schedules order by name`;
    expect(schedules.map((s) => s.name)).toEqual([
      "crm.duplicate_scan", "crm.website_ingest",
      "maintenance.prune_finished_jobs", "maintenance.prune_rate_limits", "maintenance.prune_sessions",
    ]);
    const stages = await t.pool`select s.key, s.kind from os.pipeline_stages s join os.pipelines p on p.id = s.pipeline_id
      where p.is_default order by s.position`;
    expect(stages.map((s) => `${s.key}:${s.kind}`)).toEqual(
      ["new:open", "contacted:open", "qualified:open", "proposal:open", "won:won", "lost:lost"]);
  });

  it("build no website views on a database without the website's tables", async () => {
    const [r] = await t.pool`select to_regclass('os_src.enquiries') as v`;
    expect(r.v).toBeNull();
  });

  it("enable row-level security on every os table", async () => {
    const rows = await t.pool<{ relname: string; relrowsecurity: boolean }[]>`
      select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'os' and c.relkind = 'r' and c.relname <> 'schema_migrations'`;
    expect(rows.length).toBeGreaterThan(10);
    expect(rows.filter((r) => !r.relrowsecurity).map((r) => r.relname)).toEqual([]);
  });

  it("refuse a migration that was edited after being applied", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mig-"));
    await cp(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
    const [first] = (await loadMigrations(dir));
    await writeFile(path.join(dir, `${first.version}_${first.name}.sql`), first.sql + "\n-- edited\n");
    await expect(migrate(t.pool, await loadMigrations(dir))).rejects.toThrow(/changed after it was applied/);
  });

  it("refuse badly named files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mig-"));
    await writeFile(path.join(dir, "1_bad.sql"), "select 1");
    await expect(loadMigrations(dir)).rejects.toThrow(/not recognised/);
  });
});

describe("Supabase API roles", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb({ migrate: false });
    // Recreate Supabase's API roles, then migrate: the migration must lock them out of schema os.
    for (const r of ["anon", "authenticated", "service_role"]) {
      await t.pool.unsafe(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${r}') then create role ${r} nologin; end if; end $$`);
    }
    await t.pool.unsafe("grant usage on schema public to anon, authenticated, service_role");
    await migrate(t.pool, await loadMigrations());
  });
  afterAll(async () => {
    await t.drop();
    // Roles are cluster-wide; remove them so other test databases are unaffected.
    const { default: postgres } = await import("postgres");
    const { inject } = await import("vitest");
    const admin = postgres(inject("adminUrl"), { max: 1, onnotice: () => {} });
    for (const r of ["anon", "authenticated", "service_role"]) await admin.unsafe(`drop role if exists ${r}`).catch(() => {});
    await admin.end();
  });

  it("cannot use schema os", async () => {
    for (const r of ["anon", "authenticated", "service_role"]) {
      const [row] = await t.pool<{ ok: boolean }[]>`select has_schema_privilege(${r}, 'os', 'USAGE') as ok`;
      expect(row.ok, r).toBe(false);
    }
  });
});
