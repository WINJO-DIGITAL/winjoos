import type { Db, Pool } from "@/lib/db";
import { retryDelayMs } from "./domain/backoff";
import { emit } from "./outbox";
import { recordAudit } from "./audit";

/**
 * The job queue: a Postgres table claimed with FOR UPDATE SKIP LOCKED, so any number of workers can run side by side
 * and each job is handed to exactly one of them. A job's effect must be safe to repeat (use `idempotencyKey` and check
 * before acting), because a worker that dies mid-job leaves it to be retried once its lock expires.
 */
export type Job = {
  id: string; queue: string; payload: Record<string, unknown>; attempts: number; max_attempts: number;
  idempotency_key: string | null; run_at: Date;
};

export type EnqueueInput = {
  queue: string;
  payload?: Record<string, unknown>;
  runAt?: Date;
  priority?: number;
  maxAttempts?: number;
  idempotencyKey?: string;
};

/** Thrown by a handler when retrying cannot help (bad payload, missing record). The job goes straight to dead. */
export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentJobError";
  }
}

export async function enqueue(sql: Db, j: EnqueueInput): Promise<{ id: string; created: boolean }> {
  const rows = await sql<{ id: string }[]>`
    insert into os.jobs (queue, payload, run_at, priority, max_attempts, idempotency_key)
    values (${j.queue}, ${sql.json((j.payload ?? {}) as never)}, ${j.runAt ?? new Date()}::timestamptz,
            ${j.priority ?? 5}, ${j.maxAttempts ?? 5}, ${j.idempotencyKey ?? null})
    on conflict (idempotency_key) do nothing
    returning id::text`;
  if (rows.length) return { id: rows[0].id, created: true };
  const existing = await sql<{ id: string }[]>`select id::text from os.jobs where idempotency_key = ${j.idempotencyKey ?? null}`;
  return { id: existing[0].id, created: false };
}

/** Claims up to `limit` due jobs for `lockSeconds`. Attempts are counted at claim time. */
export async function claim(sql: Db, limit: number, lockSeconds = 120): Promise<Job[]> {
  return sql<Job[]>`
    update os.jobs j set status = 'running', attempts = j.attempts + 1, started_at = now(),
      locked_until = now() + make_interval(secs => ${lockSeconds})
    where j.id in (
      select id from os.jobs where status = 'queued' and run_at <= now()
      order by priority, run_at, created_at limit ${limit} for update skip locked)
    returning j.id::text, j.queue, j.payload, j.attempts, j.max_attempts, j.idempotency_key, j.run_at`;
}

export async function complete(sql: Db, id: string): Promise<void> {
  await sql`update os.jobs set status = 'done', finished_at = now(), locked_until = null, last_error = null where id = ${id} and status = 'running'`;
}

/** Records a failure: requeue with backoff, or mark dead and emit `job.dead` when attempts are used up. */
export async function fail(
  sql: Pool,
  job: Pick<Job, "id" | "queue" | "attempts" | "max_attempts">,
  error: unknown,
  random: () => number = Math.random,
): Promise<"retry" | "dead"> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
  const permanent = error instanceof PermanentJobError;
  if (!permanent && job.attempts < job.max_attempts) {
    const runAt = new Date(Date.now() + retryDelayMs(job.attempts, random));
    await sql`
      update os.jobs set status = 'queued', run_at = ${runAt}::timestamptz, locked_until = null, last_error = ${message}
      where id = ${job.id} and status = 'running'`;
    return "retry";
  }
  await sql.begin(async (tx) => {
    await tx`update os.jobs set status = 'dead', finished_at = now(), locked_until = null, last_error = ${message} where id = ${job.id}`;
    await emit(tx, { type: "job.dead", subjectId: job.id, payload: { queue: job.queue, attempts: job.attempts, error: message } });
  });
  return "dead";
}

/**
 * Jobs whose worker vanished (lock expired while running) go back in the queue, or to dead if they have used every
 * attempt. Runs at the start of every tick.
 */
export async function recoverStale(sql: Pool): Promise<number> {
  return sql.begin(async (tx) => {
    const stale = await tx<{ id: string; queue: string; attempts: number; max_attempts: number }[]>`
      select id::text, queue, attempts, max_attempts from os.jobs
      where status = 'running' and locked_until < now() for update skip locked`;
    for (const j of stale) {
      if (j.attempts >= j.max_attempts) {
        await tx`update os.jobs set status = 'dead', finished_at = now(), locked_until = null,
                   last_error = coalesce(last_error, 'Worker stopped before finishing (lock expired)') where id = ${j.id}`;
        await emit(tx, { type: "job.dead", subjectId: j.id, payload: { queue: j.queue, attempts: j.attempts, error: "lock expired" } });
      } else {
        await tx`update os.jobs set status = 'queued', run_at = now(), locked_until = null,
                   last_error = 'Worker stopped before finishing (lock expired)' where id = ${j.id}`;
      }
    }
    return stale.length;
  });
}

/** A person puts a dead job back in the queue with a fresh set of attempts. */
export async function retryDead(sql: Pool, id: string, actorId: string): Promise<boolean> {
  return sql.begin(async (tx) => {
    const res = await tx`update os.jobs set status = 'queued', attempts = 0, run_at = now(), finished_at = null where id = ${id} and status = 'dead'`;
    if (res.count) await recordAudit(tx, { actorType: "user", actorId, action: "job.retried", entityType: "job", entityId: id });
    return res.count > 0;
  });
}

export type QueueStats = { queued: number; due: number; running: number; dead: number; oldest_due_seconds: number | null };

export async function queueStats(sql: Db): Promise<QueueStats> {
  const [row] = await sql<QueueStats[]>`
    select
      count(*) filter (where status = 'queued')::int as queued,
      count(*) filter (where status = 'queued' and run_at <= now())::int as due,
      count(*) filter (where status = 'running')::int as running,
      count(*) filter (where status = 'dead')::int as dead,
      extract(epoch from now() - min(run_at) filter (where status = 'queued' and run_at <= now()))::int as oldest_due_seconds
    from os.jobs`;
  return row;
}

export type DeadJob = { id: string; queue: string; attempts: number; last_error: string | null; finished_at: Date };

export async function deadJobs(sql: Db, limit = 20): Promise<DeadJob[]> {
  return sql<DeadJob[]>`select id::text, queue, attempts, last_error, finished_at from os.jobs where status = 'dead' order by finished_at desc limit ${limit}`;
}
