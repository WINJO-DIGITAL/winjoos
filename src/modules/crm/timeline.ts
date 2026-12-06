import type { Db } from "@/lib/db";
import type { Actor, Ctx } from "./context";
import { need, InvalidInput } from "./context";

export type ActivityInput = {
  type: string;
  summary: string;
  body?: string | null;
  data?: Record<string, unknown>;
  personId?: string | null;
  organizationId?: string | null;
  dealId?: string | null;
  occurredAt?: Date;
  refTable?: string;
  refId?: string;
  dedupeKey?: string;
};

/** Appends one entry to the timeline. With a dedupe key, a repeat is silently ignored (returns null). */
export async function addActivity(sql: Db, ventureId: string, actor: Actor, a: ActivityInput): Promise<string | null> {
  const rows = await sql<{ id: string }[]>`
    insert into os.activities (venture_id, occurred_at, type, person_id, organization_id, deal_id, actor_type, actor_id,
                               summary, body, data, ref_table, ref_id, dedupe_key)
    values (${ventureId}, ${a.occurredAt ?? new Date()}::timestamptz, ${a.type}, ${a.personId ?? null},
            ${a.organizationId ?? null}, ${a.dealId ?? null}, ${actor.type}, ${actor.id}, ${a.summary.slice(0, 500)},
            ${a.body ?? null}, ${sql.json((a.data ?? {}) as never)}, ${a.refTable ?? null}, ${a.refId ?? null},
            ${a.dedupeKey ?? null})
    on conflict (dedupe_key) do nothing
    returning id::text`;
  return rows[0]?.id ?? null;
}

export async function addNote(
  sql: Db, ctx: Ctx, target: { personId?: string | null; organizationId?: string | null; dealId?: string | null }, body: string,
): Promise<string> {
  need(ctx, "crm.edit");
  const text = body.trim();
  if (!text) throw new InvalidInput("A note cannot be empty.", "body");
  if (text.length > 20_000) throw new InvalidInput("A note can be at most 20,000 characters.", "body");
  if (!target.personId && !target.organizationId && !target.dealId) throw new InvalidInput("A note needs a record to attach to.");
  const firstLine = text.split("\n")[0];
  return (await addActivity(sql, ctx.ventureId, ctx.actor, {
    type: "note", summary: firstLine.length > 120 ? `${firstLine.slice(0, 117)}…` : firstLine, body: text, ...target,
  }))!;
}

export type ActivityRow = {
  id: string; occurred_at: Date; type: string; summary: string; body: string | null; data: Record<string, unknown>;
  actor_type: string; actor_id: string | null; actor_name: string | null;
  person_id: string | null; organization_id: string | null; deal_id: string | null;
};

/** The timeline for one record, newest first. An organisation's timeline includes its people's and deals' entries. */
export async function timeline(
  sql: Db, ventureId: string, target: { organizationId?: string; personId?: string; dealId?: string }, limit = 100,
): Promise<ActivityRow[]> {
  const where = target.organizationId
    ? sql`(a.organization_id = ${target.organizationId}
          or a.person_id in (select id from os.people where organization_id = ${target.organizationId})
          or a.deal_id in (select id from os.deals where organization_id = ${target.organizationId}))`
    : target.personId
      ? sql`(a.person_id = ${target.personId} or a.deal_id in (select id from os.deals where person_id = ${target.personId}))`
      : sql`a.deal_id = ${target.dealId!}`;
  return sql<ActivityRow[]>`
    select a.id::text, a.occurred_at, a.type, a.summary, a.body, a.data, a.actor_type, a.actor_id,
           u.display_name as actor_name, a.person_id::text, a.organization_id::text, a.deal_id::text
    from os.activities a
    left join os.users u on a.actor_type = 'user' and u.id::text = a.actor_id
    where a.venture_id = ${ventureId} and ${where}
    order by a.occurred_at desc, a.recorded_at desc
    limit ${limit}`;
}
