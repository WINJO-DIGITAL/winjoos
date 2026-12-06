import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createRegistry, dispatchPending, emit, enqueue, enqueueDueSchedules, registerMaintenance, runTick, subscribe,
} from "@/modules/platform";
import { createTestDb, type TestDb } from "../support/db";

let t: TestDb;
beforeAll(async () => { t = await createTestDb(); });
afterAll(async () => { await t.drop(); });
beforeEach(async () => {
  await t.pool`delete from os.outbox`;
  await t.pool`delete from os.jobs`;
});

describe("outbox", () => {
  it("an event exists only if its transaction commits", async () => {
    await expect(t.pool.begin(async (tx) => {
      await emit(tx, { type: "test.happened", subjectId: "a" });
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    await t.pool.begin((tx) => emit(tx, { type: "test.happened", subjectId: "b" }));
    const rows = await t.pool`select subject_id from os.outbox`;
    expect(rows.map((r) => r.subject_id)).toEqual(["b"]);
  });

  it("dispatches in order, and subscribers enqueue jobs atomically with the dispatch", async () => {
    const registry = createRegistry();
    const order: string[] = [];
    subscribe(registry.subscribers, "test.happened", async (e, tx) => {
      order.push(e.subject_id!);
      await enqueue(tx, { queue: "test.follow", idempotencyKey: `follow:${e.id}` });
    });
    for (const s of ["1", "2", "3"]) await emit(t.pool, { type: "test.happened", subjectId: s });
    expect(await dispatchPending(t.pool, registry.subscribers)).toBe(3);
    expect(order).toEqual(["1", "2", "3"]);
    expect((await t.pool`select count(*)::int as n from os.jobs`)[0].n).toBe(3);
    expect(await dispatchPending(t.pool, registry.subscribers)).toBe(0);
  });

  it("a failing subscriber rolls back its own work, is retried, and is set aside after 5 attempts", async () => {
    const registry = createRegistry();
    subscribe(registry.subscribers, "test.bad", async (_e, tx) => {
      await enqueue(tx, { queue: "test.should_not_exist" });
      throw new Error("subscriber broke");
    });
    subscribe(registry.subscribers, "test.good", async () => {});
    await emit(t.pool, { type: "test.bad" });
    await emit(t.pool, { type: "test.good" });
    expect(await dispatchPending(t.pool, registry.subscribers)).toBe(1); // the good one still goes through
    for (let i = 0; i < 4; i++) await dispatchPending(t.pool, registry.subscribers);
    const [bad] = await t.pool`select dispatch_attempts, dispatch_error, dispatched_at is not null as set_aside from os.outbox where type = 'test.bad'`;
    expect(bad).toEqual({ dispatch_attempts: 5, dispatch_error: "subscriber broke", set_aside: true });
    expect((await t.pool`select count(*)::int as n from os.jobs where queue = 'test.should_not_exist'`)[0].n).toBe(0);
  });
});

describe("schedules", () => {
  it("two overlapping ticks enqueue a due schedule only once", async () => {
    await t.pool`update os.schedules set next_run_at = now() - interval '1 minute', enabled = (name like 'maintenance.%')`; // other modules' schedules are tested with them
    const counts = await Promise.all([enqueueDueSchedules(t.pool), enqueueDueSchedules(t.pool)]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(3);
    const jobs = await t.pool`select queue from os.jobs order by queue`;
    expect(jobs.map((j) => j.queue)).toEqual([
      "maintenance.prune_finished_jobs", "maintenance.prune_rate_limits", "maintenance.prune_sessions",
    ]);
    expect(await enqueueDueSchedules(t.pool)).toBe(0); // next run is an interval away
  });

  it("maintenance handlers run cleanly through a real tick", async () => {
    await t.pool`update os.schedules set next_run_at = now() - interval '1 minute', enabled = (name like 'maintenance.%')`; // other modules' schedules are tested with them
    const registry = createRegistry();
    registerMaintenance(registry);
    const result = await runTick(t.pool, registry, { driver: "test", budgetMs: 5_000 });
    expect(result.scheduled).toBe(3);
    expect(result.jobsRun).toBe(3);
    expect(result.jobsFailed).toBe(0);
  });
});
