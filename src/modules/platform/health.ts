import type { Db } from "@/lib/db";
import { queueStats, type QueueStats } from "./jobs";

export type Health = {
  status: "ok" | "degraded" | "down";
  checkedAt: string;
  problems: string[];
  database: { ok: boolean; latencyMs: number | null };
  queue: QueueStats | null;
  outbox: { pending: number; oldestSeconds: number | null; failing: number } | null;
  worker: { lastTickAt: string | null; lastTickAgeSeconds: number | null; lastError: string | null } | null;
};

export const THRESHOLDS = { workerStaleSeconds: 300, queueLagSeconds: 600, outboxLagSeconds: 300 };

/** Everything an operator needs to know at a glance. Never includes personal data or secrets. */
export async function checkHealth(sql: Db): Promise<Health> {
  const checkedAt = new Date().toISOString();
  const started = Date.now();
  try {
    await sql`select 1`;
  } catch {
    return { status: "down", checkedAt, problems: ["Database unreachable"], database: { ok: false, latencyMs: null }, queue: null, outbox: null, worker: null };
  }
  const latencyMs = Date.now() - started;
  const queue = await queueStats(sql);
  const [outbox] = await sql<{ pending: number; oldest_seconds: number | null; failing: number }[]>`
    select count(*)::int as pending,
           extract(epoch from now() - min(occurred_at))::int as oldest_seconds,
           count(*) filter (where dispatch_error is not null)::int as failing
    from os.outbox where dispatched_at is null`;
  const [tick] = await sql<{ started_at: Date; age: number; error: string | null }[]>`
    select started_at, extract(epoch from now() - started_at)::int as age, error from os.worker_ticks order by id desc limit 1`;

  const problems: string[] = [];
  if (!tick) problems.push("The worker has never run");
  else if (tick.age > THRESHOLDS.workerStaleSeconds) problems.push(`The worker last ran ${Math.round(tick.age / 60)} minutes ago`);
  if (tick?.error) problems.push(`The last worker run failed: ${tick.error}`);
  if (queue.dead > 0) problems.push(`${queue.dead} job(s) failed permanently and need a look`);
  if ((queue.oldest_due_seconds ?? 0) > THRESHOLDS.queueLagSeconds) problems.push("Jobs are waiting longer than 10 minutes");
  if ((outbox.oldest_seconds ?? 0) > THRESHOLDS.outboxLagSeconds) problems.push("Events are waiting longer than 5 minutes");
  if (outbox.failing > 0) problems.push(`${outbox.failing} event(s) failing to dispatch`);

  return {
    status: problems.length ? "degraded" : "ok",
    checkedAt,
    problems,
    database: { ok: true, latencyMs },
    queue,
    outbox: { pending: outbox.pending, oldestSeconds: outbox.oldest_seconds, failing: outbox.failing },
    worker: tick ? { lastTickAt: tick.started_at.toISOString(), lastTickAgeSeconds: tick.age, lastError: tick.error } : null,
  };
}
