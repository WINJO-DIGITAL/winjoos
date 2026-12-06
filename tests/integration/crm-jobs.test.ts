import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getImport, runImport, setImportMapping, uploadImport } from "@/modules/crm";
import { runTick } from "@/modules/platform";
import { appRegistry } from "@/server/registry";
import { createTestDb, type TestDb } from "../support/db";
import { userCtx, ventureId } from "../support/crm";
import { addEnquiry, createWebsiteTables } from "../support/website-fixture";

/** The CRM's background work runs through the real worker tick with the app's own registry. */
let t: TestDb;
beforeAll(async () => {
  t = await createTestDb({ beforeMigrate: createWebsiteTables });
  await t.pool`update os.schedules set enabled = (name like 'crm.%'), next_run_at = now() - interval '1 minute'`;
});
afterAll(async () => { await t.drop(); });

describe("CRM jobs through the worker", () => {
  it("the scheduled ingest and duplicate scan run cleanly and take in a new enquiry", async () => {
    await addEnquiry(t.pool, { reference: "ENQ-J1", name: "Jo Tick", email: "jo@tickjoinery.co.uk", company: "Tick Joinery" });
    const r = await runTick(t.pool, appRegistry(), { driver: "test", budgetMs: 10_000 });
    expect(r).toMatchObject({ scheduled: 2, jobsFailed: 0 });
    expect(r.jobsRun).toBeGreaterThanOrEqual(2);
    const [d] = await t.pool`select title from os.deals where source = 'website_enquiry'`;
    expect(d.title).toBe("Tick Joinery: Enquiry");
    const [run] = await t.pool`select bool_and(last_enqueued_at is not null) as ran from os.schedules where name like 'crm.%'`;
    expect(run.ran).toBe(true);
  });

  it("an import started from the screen is finished by the worker", async () => {
    const owner = await userCtx(t.pool, "owner");
    const rows = Array.from({ length: 300 }, (_, i) => `Worker Firm ${i},worker${i}.test`).join("\n");
    const id = await uploadImport(t.pool, owner, "w.csv", `Company,Website\n${rows}\n`);
    await setImportMapping(t.pool, owner, id, (await getImport(t.pool, owner, id)).mapping);
    await runImport(t.pool, owner, id);
    let ticks = 0;
    while ((await getImport(t.pool, owner, id)).status === "committing" && ticks++ < 10) {
      const r = await runTick(t.pool, appRegistry(), { driver: "test", budgetMs: 20_000 });
      expect(r.jobsFailed).toBe(0);
    }
    expect(await getImport(t.pool, owner, id)).toMatchObject({ status: "committed", created_count: 300, error_count: 0 });
    expect(await ventureId(t.pool)).toBe(owner.ventureId);
  }, 120_000);
});
