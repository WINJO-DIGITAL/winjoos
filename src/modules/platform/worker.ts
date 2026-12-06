import type { Pool } from "@/lib/db";
import { log } from "@/lib/log";
import { claim, complete, fail, PermanentJobError, recoverStale, type Job } from "./jobs";
import { dispatchPending, type Subscribers } from "./outbox";
import { enqueueDueSchedules } from "./scheduler";

/**
 * One unit of background work. Both drivers call `runTick`: Vercel Cron once a minute, or a loop on a server. A tick
 * recovers stale jobs, enqueues due schedules, dispatches events, then runs jobs until its time budget is spent.
 */
export type JobContext = { pool: Pool; job: Job; signal: AbortSignal };
export type JobHandler = (payload: Record<string, unknown>, ctx: JobContext) => Promise<void>;

export type Registry = { handlers: Map<string, JobHandler>; subscribers: Subscribers };

export function createRegistry(): Registry {
  return { handlers: new Map(), subscribers: new Map() };
}

export function handle(registry: Registry, queue: string, fn: JobHandler): void {
  if (registry.handlers.has(queue)) throw new Error(`A handler for ${queue} is already registered`);
  registry.handlers.set(queue, fn);
}

export type TickOptions = {
  driver: "cron" | "loop" | "manual" | "test";
  budgetMs?: number;
  concurrency?: number;
  lockSeconds?: number;
};

export type TickResult = { recovered: number; scheduled: number; eventsDispatched: number; jobsRun: number; jobsFailed: number; durationMs: number };

class JobTimeout extends Error {
  constructor(ms: number) {
    super(`Job did not finish within ${ms} ms`);
    this.name = "JobTimeout";
  }
}

async function runOne(pool: Pool, registry: Registry, job: Job, timeoutMs: number): Promise<boolean> {
  const handler = registry.handlers.get(job.queue);
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    if (!handler) throw new PermanentJobError(`No handler registered for queue ${job.queue}`);
    await Promise.race([
      handler(job.payload, { pool, job, signal: controller.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new JobTimeout(timeoutMs));
          controller.abort();
        }, timeoutMs);
      }),
    ]);
    // A handler that returns because it was aborted did not finish its work.
    if (controller.signal.aborted) throw new JobTimeout(timeoutMs);
    await complete(pool, job.id);
    return true;
  } catch (err) {
    const outcome = await fail(pool, job, err);
    log.warn("job.failed", { jobId: job.id, queue: job.queue, attempt: job.attempts, outcome, error: err });
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runTick(pool: Pool, registry: Registry, options: TickOptions): Promise<TickResult> {
  const startedAt = new Date();
  const start = Date.now();
  const budgetMs = options.budgetMs ?? 50_000;
  const concurrency = options.concurrency ?? 4;
  const lockSeconds = options.lockSeconds ?? 120;
  const result: TickResult = { recovered: 0, scheduled: 0, eventsDispatched: 0, jobsRun: 0, jobsFailed: 0, durationMs: 0 };
  let error: string | null = null;

  try {
    result.recovered = await recoverStale(pool);
    result.scheduled = await enqueueDueSchedules(pool);

    // Events first: they usually create the jobs this tick should run.
    for (;;) {
      const n = await dispatchPending(pool, registry.subscribers, 100);
      result.eventsDispatched += n;
      if (n < 100 || Date.now() - start > budgetMs / 2) break;
    }

    while (Date.now() - start < budgetMs) {
      const jobs = await claim(pool, concurrency, lockSeconds);
      if (jobs.length === 0) break;
      const remaining = Math.max(1_000, budgetMs - (Date.now() - start));
      const timeoutMs = Math.min(lockSeconds * 1000 - 5_000, remaining);
      const outcomes = await Promise.all(jobs.map((j) => runOne(pool, registry, j, timeoutMs)));
      for (const ok of outcomes) {
        if (ok) result.jobsRun++;
        else result.jobsFailed++;
      }
      // Jobs that died this tick emitted job.dead; dispatch so their reactions are not a minute late.
      if (outcomes.some((ok) => !ok)) result.eventsDispatched += await dispatchPending(pool, registry.subscribers, 100);
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    log.error("worker.tick_failed", { error: err });
  } finally {
    result.durationMs = Date.now() - start;
    await pool`
      insert into os.worker_ticks (driver, started_at, finished_at, jobs_run, jobs_failed, events_dispatched, recovered, error)
      values (${options.driver}, ${startedAt}::timestamptz, now(), ${result.jobsRun}, ${result.jobsFailed},
              ${result.eventsDispatched}, ${result.recovered}, ${error})`.catch((e) => log.error("worker.heartbeat_failed", { error: e }));
  }
  if (error) throw new Error(`Worker tick failed: ${error}`);
  return result;
}
