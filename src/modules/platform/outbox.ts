import type { Db, Pool } from "@/lib/db";
import type { TransactionSql } from "postgres";
import { log } from "@/lib/log";

/**
 * Domain events. A service writes its change and its event in the same transaction (`emit`), so an event exists if
 * and only if the change committed. The worker dispatches pending events to subscribers, which usually enqueue jobs
 * inside the same dispatch transaction.
 */
export type DomainEvent = {
  id: string; type: string; venture_id: string | null; subject_id: string | null;
  payload: Record<string, unknown>; occurred_at: Date;
};

export type Subscriber = (event: DomainEvent, tx: TransactionSql) => Promise<void>;
export type Subscribers = Map<string, Subscriber[]>;

export const MAX_DISPATCH_ATTEMPTS = 5;

export async function emit(
  sql: Db,
  e: { type: string; ventureId?: string | null; subjectId?: string | null; payload?: Record<string, unknown> },
): Promise<void> {
  await sql`
    insert into os.outbox (type, venture_id, subject_id, payload)
    values (${e.type}, ${e.ventureId ?? null}, ${e.subjectId ?? null}, ${sql.json((e.payload ?? {}) as never)})`;
}

export function subscribe(registry: Subscribers, type: string, fn: Subscriber): void {
  const list = registry.get(type) ?? [];
  list.push(fn);
  registry.set(type, list);
}

/**
 * Dispatches up to `limit` pending events in id order. Each event's subscribers run in a savepoint: if one throws,
 * that event's work is rolled back and retried on a later tick; after MAX_DISPATCH_ATTEMPTS it is set aside with the
 * error recorded, so one bad event cannot block the rest.
 */
export async function dispatchPending(pool: Pool, registry: Subscribers, limit = 50): Promise<number> {
  return pool.begin(async (tx) => {
    const events = await tx<(DomainEvent & { dispatch_attempts: number })[]>`
      select id::text, type, venture_id, subject_id, payload, occurred_at, dispatch_attempts
      from os.outbox where dispatched_at is null
      order by id limit ${limit} for update skip locked`;
    let handled = 0;
    for (const event of events) {
      const subscribers = registry.get(event.type) ?? [];
      try {
        await tx.savepoint(async (sp) => {
          for (const fn of subscribers) await fn(event, sp as unknown as TransactionSql);
        });
        await tx`update os.outbox set dispatched_at = now(), dispatch_attempts = dispatch_attempts + 1, dispatch_error = null where id = ${event.id}`;
        handled++;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const giveUp = event.dispatch_attempts + 1 >= MAX_DISPATCH_ATTEMPTS;
        log.error("outbox.dispatch_failed", { eventId: event.id, type: event.type, error: message, giveUp });
        await tx`
          update os.outbox set dispatch_attempts = dispatch_attempts + 1, dispatch_error = ${message},
            dispatched_at = ${giveUp ? new Date() : null}::timestamptz
          where id = ${event.id}`;
      }
    }
    return handled;
  });
}
