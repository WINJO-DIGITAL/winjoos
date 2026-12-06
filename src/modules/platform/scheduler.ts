import type { Pool } from "@/lib/db";
import { enqueue } from "./jobs";

/**
 * Recurring work. Each due schedule enqueues one job, keyed by schedule and slot, so two overlapping ticks cannot
 * enqueue the same run twice. If the system was down, missed slots are not replayed: the next run is one interval
 * from now.
 */
export async function enqueueDueSchedules(pool: Pool): Promise<number> {
  return pool.begin(async (tx) => {
    const due = await tx<{ name: string; queue: string; payload: Record<string, unknown>; interval_seconds: number; next_run_at: Date }[]>`
      select name, queue, payload, interval_seconds, next_run_at from os.schedules
      where enabled and next_run_at <= now() for update skip locked`;
    for (const s of due) {
      await enqueue(tx, { queue: s.queue, payload: s.payload, idempotencyKey: `schedule:${s.name}:${s.next_run_at.getTime()}` });
      await tx`update os.schedules set next_run_at = now() + make_interval(secs => ${s.interval_seconds}), last_enqueued_at = now() where name = ${s.name}`;
    }
    return due.length;
  });
}
