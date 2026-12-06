import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  claim, complete, createRegistry, enqueue, fail, handle, PermanentJobError, queueStats, recoverStale, retryDead, runTick,
} from "@/modules/platform";
import { createPool, type Pool } from "@/lib/db";
import { createTestDb, type TestDb } from "../support/db";

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
  await t.pool`update os.schedules set enabled = false`; // keep seeded maintenance jobs out of these tests
});
afterAll(async () => { await t.drop(); });
afterEach(async () => {
  await t.pool`delete from os.jobs`;
  await t.pool`delete from os.outbox`;
});

describe("job queue", () => {
  it("enqueue is idempotent by key", async () => {
    const a = await enqueue(t.pool, { queue: "test.echo", idempotencyKey: "k1" });
    const b = await enqueue(t.pool, { queue: "test.echo", idempotencyKey: "k1" });
    expect(a.created).toBe(true);
    expect(b).toEqual({ id: a.id, created: false });
  });

  it("does not claim jobs before run_at", async () => {
    await enqueue(t.pool, { queue: "test.echo", runAt: new Date(Date.now() + 60_000) });
    expect(await claim(t.pool, 10)).toEqual([]);
  });

  it("claims by priority, then run_at", async () => {
    const low = await enqueue(t.pool, { queue: "test.echo", priority: 9 });
    const high = await enqueue(t.pool, { queue: "test.echo", priority: 1 });
    const [first] = await claim(t.pool, 1);
    expect(first.id).toBe(high.id);
    const [second] = await claim(t.pool, 1);
    expect(second.id).toBe(low.id);
  });

  it("1,000 jobs across 4 concurrent workers each run exactly once", async () => {
    await t.pool`create table if not exists os.test_runs (job_id uuid not null, worker int not null)`;
    for (let i = 0; i < 1000; i += 250) {
      await t.pool`insert into os.jobs (queue, payload) select 'test.count', '{}'::jsonb from generate_series(1, 250)`;
    }
    const pools: Pool[] = Array.from({ length: 4 }, () => createPool(t.url, { max: 4 }));
    const registries = pools.map((_, w) => {
      const r = createRegistry();
      handle(r, "test.count", async (_p, { pool, job }) => { await pool`insert into os.test_runs values (${job.id}, ${w})`; });
      return r;
    });
    let ran = 0;
    for (let round = 0; round < 30; round++) {
      const results = await Promise.all(pools.map((p, w) => runTick(p, registries[w], { driver: "test", concurrency: 8, budgetMs: 2_000 })));
      ran += results.reduce((n, r) => n + r.jobsRun, 0);
      if ((await queueStats(t.pool)).queued === 0) break;
    }
    await Promise.all(pools.map((p) => p.end()));
    const [counts] = await t.pool<{ total: number; distinct_jobs: number; workers: number }[]>`
      select count(*)::int as total, count(distinct job_id)::int as distinct_jobs, count(distinct worker)::int as workers from os.test_runs`;
    expect(counts.total).toBe(1000);
    expect(counts.distinct_jobs).toBe(1000);
    expect(ran).toBe(1000);
    expect(counts.workers).toBeGreaterThan(1);
    const [done] = await t.pool<{ n: number }[]>`select count(*)::int as n from os.jobs where status = 'done'`;
    expect(done.n).toBe(1000);
  });

  it("a job whose worker died is retried once its lock expires", async () => {
    const { id } = await enqueue(t.pool, { queue: "test.echo" });
    const [job] = await claim(t.pool, 1, 60);
    expect(job.attempts).toBe(1);
    expect(await recoverStale(t.pool)).toBe(0); // lock still valid
    await t.pool`update os.jobs set locked_until = now() - interval '1 second' where id = ${id}`;
    expect(await recoverStale(t.pool)).toBe(1);
    const [again] = await claim(t.pool, 1);
    expect(again.id).toBe(id);
    expect(again.attempts).toBe(2);
    await complete(t.pool, again.id);
    const [row] = await t.pool`select status from os.jobs where id = ${id}`;
    expect(row.status).toBe("done");
  });

  it("a stale job with no attempts left goes dead and emits job.dead", async () => {
    const { id } = await enqueue(t.pool, { queue: "test.echo", maxAttempts: 1 });
    await claim(t.pool, 1);
    await t.pool`update os.jobs set locked_until = now() - interval '1 second' where id = ${id}`;
    await recoverStale(t.pool);
    const [row] = await t.pool`select status from os.jobs where id = ${id}`;
    expect(row.status).toBe("dead");
    const events = await t.pool`select type, subject_id from os.outbox`;
    expect(events).toEqual([{ type: "job.dead", subject_id: id }]);
  });

  it("retries with backoff, then goes dead after max_attempts", async () => {
    const { id } = await enqueue(t.pool, { queue: "test.echo", maxAttempts: 3 });
    for (let attempt = 1; attempt <= 3; attempt++) {
      await t.pool`update os.jobs set run_at = now() where id = ${id}`;
      const [job] = await claim(t.pool, 1);
      expect(job.attempts).toBe(attempt);
      const outcome = await fail(t.pool, job, new Error(`boom ${attempt}`), () => 0.5);
      expect(outcome).toBe(attempt < 3 ? "retry" : "dead");
      if (attempt < 3) {
        const [row] = await t.pool<{ delay: number }[]>`select extract(epoch from run_at - now())::int as delay from os.jobs where id = ${id}`;
        expect(row.delay).toBeGreaterThanOrEqual(30 * 2 ** (attempt - 1) - 2);
      }
    }
    const [row] = await t.pool`select status, last_error from os.jobs where id = ${id}`;
    expect(row).toEqual({ status: "dead", last_error: "boom 3" });
  });

  it("a permanent error skips the remaining attempts", async () => {
    await enqueue(t.pool, { queue: "test.echo", maxAttempts: 5 });
    const [job] = await claim(t.pool, 1);
    expect(await fail(t.pool, job, new PermanentJobError("bad payload"))).toBe("dead");
  });

  it("a person can put a dead job back with fresh attempts, and it is audited", async () => {
    const { id } = await enqueue(t.pool, { queue: "test.echo", maxAttempts: 1 });
    const [job] = await claim(t.pool, 1);
    await fail(t.pool, job, new Error("x"));
    expect(await retryDead(t.pool, id, "user-1")).toBe(true);
    expect(await retryDead(t.pool, id, "user-1")).toBe(false);
    const [row] = await t.pool`select status, attempts from os.jobs where id = ${id}`;
    expect(row).toEqual({ status: "queued", attempts: 0 });
    const [audit] = await t.pool`select action, entity_id from os.audit_log where action = 'job.retried'`;
    expect(audit.entity_id).toBe(id);
  });
});

describe("worker tick", () => {
  it("runs handlers, fails unknown queues permanently, and records a heartbeat", async () => {
    const registry = createRegistry();
    const seen: unknown[] = [];
    handle(registry, "test.echo", async (payload) => { seen.push(payload); });
    await enqueue(t.pool, { queue: "test.echo", payload: { n: 1 } });
    await enqueue(t.pool, { queue: "test.nobody" });
    const result = await runTick(t.pool, registry, { driver: "test", budgetMs: 5_000 });
    expect(seen).toEqual([{ n: 1 }]);
    expect(result.jobsRun).toBe(1);
    expect(result.jobsFailed).toBe(1);
    const [dead] = await t.pool`select queue, last_error from os.jobs where status = 'dead'`;
    expect(dead.queue).toBe("test.nobody");
    expect(dead.last_error).toMatch(/No handler/);
    const [tick] = await t.pool`select driver, jobs_run, jobs_failed from os.worker_ticks order by id desc limit 1`;
    expect(tick).toEqual({ driver: "test", jobs_run: 1, jobs_failed: 1 });
  });

  it("times out a hung handler and retries it later", async () => {
    const registry = createRegistry();
    handle(registry, "test.hang", (_p, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve())));
    const { id } = await enqueue(t.pool, { queue: "test.hang" });
    await runTick(t.pool, registry, { driver: "test", budgetMs: 1_500, lockSeconds: 6 });
    const [row] = await t.pool`select status, last_error from os.jobs where id = ${id}`;
    expect(row.status).toBe("queued");
    expect(row.last_error).toMatch(/did not finish/);
  });

  it("stops claiming when its time budget is spent", async () => {
    const registry = createRegistry();
    handle(registry, "test.slow", () => new Promise((r) => setTimeout(r, 200)));
    for (let i = 0; i < 20; i++) await enqueue(t.pool, { queue: "test.slow" });
    const result = await runTick(t.pool, registry, { driver: "test", concurrency: 1, budgetMs: 700 });
    expect(result.jobsRun).toBeGreaterThan(0);
    expect(result.jobsRun).toBeLessThan(20);
  });
});
