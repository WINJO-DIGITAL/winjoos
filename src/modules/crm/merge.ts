import type { Db } from "@/lib/db";
import { recordAudit } from "@/modules/platform";
import { actorLabel, InvalidInput, need, NotFound, type Ctx } from "./context";
import { addActivity } from "./timeline";

const ORG_RANK: Record<string, number> = {
  disqualified: 0, prospect: 1, former_customer: 2, lead: 3, qualified: 4, opportunity: 5, customer: 6,
};
const PERSON_RANK: Record<string, number> = {
  disqualified: 0, prospect: 1, former_customer: 2, lead: 3, qualified: 4, customer: 5,
};

export type MergeResult = { survivorId: string; mergedId: string; moved: Record<string, number> };

/**
 * Merges one organisation into another in the caller's transaction. The survivor keeps its own values and gains any
 * it lacked; people, contact details, deals, tasks, appointments, revenue and every timeline entry move across. The
 * removed record is kept as a snapshot in os.merges. Run inside `sql.begin`.
 */
export async function mergeOrganizations(sql: Db, ctx: Ctx, survivorId: string, mergedId: string): Promise<MergeResult> {
  need(ctx, "crm.merge");
  if (survivorId === mergedId) throw new InvalidInput("Choose two different organisations.");
  const rows = await sql<{ id: string; name: string; lifecycle: string; snapshot: Record<string, unknown> }[]>`
    select id::text, name, lifecycle, to_jsonb(o) - 'name_norm' - 'subscriber_type' as snapshot
    from os.organizations o where id in (${survivorId}, ${mergedId}) and venture_id = ${ctx.ventureId}
    order by id for update`;
  const s = rows.find((r) => r.id === survivorId);
  const m = rows.find((r) => r.id === mergedId);
  if (!s || !m) throw new NotFound("Organisation");

  // Free the merged record's unique keys first, so the survivor can take them.
  await sql`update os.organizations set company_number = null, domain = null where id = ${mergedId}`;
  const lifecycle = (ORG_RANK[m.lifecycle] ?? 0) > (ORG_RANK[s.lifecycle] ?? 0) ? m.lifecycle : s.lifecycle;
  const mv = m.snapshot as Record<string, string | null>;
  await sql`
    update os.organizations s set
      legal_name = coalesce(s.legal_name, ${mv.legal_name}),
      company_number = coalesce(s.company_number, ${mv.company_number}),
      legal_form = case when s.legal_form = 'unknown' then ${mv.legal_form} else s.legal_form end,
      website = coalesce(s.website, ${mv.website}),
      domain = coalesce(s.domain, ${mv.domain}),
      phone_e164 = coalesce(s.phone_e164, ${mv.phone_e164}),
      address_line1 = coalesce(s.address_line1, ${mv.address_line1}),
      address_line2 = coalesce(s.address_line2, ${mv.address_line2}),
      town = coalesce(s.town, ${mv.town}),
      postcode = coalesce(s.postcode, ${mv.postcode}),
      category = coalesce(s.category, ${mv.category}),
      owner_user_id = coalesce(s.owner_user_id, ${mv.owner_user_id}::uuid),
      sic_codes = (select array(select distinct unnest(s.sic_codes || (select sic_codes from os.organizations where id = ${mergedId})))),
      custom = (select custom from os.organizations where id = ${mergedId}) || s.custom,
      lifecycle = ${lifecycle}
    where s.id = ${survivorId}`;

  const moved: Record<string, number> = {};
  moved.people = (await sql`update os.people set organization_id = ${survivorId} where organization_id = ${mergedId}`).count;
  moved.contact_points = (await sql`update os.contact_points set organization_id = ${survivorId} where organization_id = ${mergedId}`).count;
  moved.deals = (await sql`update os.deals set organization_id = ${survivorId} where organization_id = ${mergedId}`).count;
  moved.tasks = (await sql`update os.tasks set organization_id = ${survivorId} where organization_id = ${mergedId}`).count;
  moved.appointments = (await sql`update os.appointments set organization_id = ${survivorId} where organization_id = ${mergedId}`).count;
  moved.revenue = (await sql`update os.revenue_entries set organization_id = ${survivorId} where organization_id = ${mergedId}`).count;
  moved.activities = (await sql`update os.activities set organization_id = ${survivorId} where organization_id = ${mergedId}`).count;
  await sql`update os.import_rows set organization_id = ${survivorId} where organization_id = ${mergedId}`;
  await closeCandidates(sql, ctx, "organization", survivorId, mergedId);
  await sql`delete from os.organizations where id = ${mergedId}`;
  await finish(sql, ctx, "organization", s.id, m.id, m.name, m.snapshot, moved);
  return { survivorId, mergedId, moved };
}

/** Merges one person into another, as for organisations. Run inside `sql.begin`. */
export async function mergePeople(sql: Db, ctx: Ctx, survivorId: string, mergedId: string): Promise<MergeResult> {
  need(ctx, "crm.merge");
  if (survivorId === mergedId) throw new InvalidInput("Choose two different people.");
  const rows = await sql<{ id: string; full_name: string; lifecycle: string; snapshot: Record<string, unknown> }[]>`
    select id::text, full_name, lifecycle, to_jsonb(p) - 'name_norm' as snapshot
    from os.people p where id in (${survivorId}, ${mergedId}) and venture_id = ${ctx.ventureId}
    order by id for update`;
  const s = rows.find((r) => r.id === survivorId);
  const m = rows.find((r) => r.id === mergedId);
  if (!s || !m) throw new NotFound("Person");
  const mv = m.snapshot as Record<string, string | null>;
  const lifecycle = (PERSON_RANK[m.lifecycle] ?? 0) > (PERSON_RANK[s.lifecycle] ?? 0) ? m.lifecycle : s.lifecycle;
  await sql`
    update os.people s set
      role_title = coalesce(s.role_title, ${mv.role_title}),
      organization_id = coalesce(s.organization_id, ${mv.organization_id}::uuid),
      owner_user_id = coalesce(s.owner_user_id, ${mv.owner_user_id}::uuid),
      custom = (select custom from os.people where id = ${mergedId}) || s.custom,
      lifecycle = ${lifecycle}
    where s.id = ${survivorId}`;
  const moved: Record<string, number> = {};
  moved.contact_points = (await sql`update os.contact_points set person_id = ${survivorId}, is_primary = false where person_id = ${mergedId}`).count;
  moved.deals = (await sql`update os.deals set person_id = ${survivorId} where person_id = ${mergedId}`).count;
  moved.tasks = (await sql`update os.tasks set person_id = ${survivorId} where person_id = ${mergedId}`).count;
  moved.appointments = (await sql`update os.appointments set person_id = ${survivorId} where person_id = ${mergedId}`).count;
  moved.revenue = (await sql`update os.revenue_entries set person_id = ${survivorId} where person_id = ${mergedId}`).count;
  moved.activities = (await sql`update os.activities set person_id = ${survivorId} where person_id = ${mergedId}`).count;
  await sql`update os.import_rows set person_id = ${survivorId} where person_id = ${mergedId}`;
  await closeCandidates(sql, ctx, "person", survivorId, mergedId);
  await sql`delete from os.people where id = ${mergedId}`;
  await finish(sql, ctx, "person", s.id, m.id, m.full_name, m.snapshot, moved);
  return { survivorId, mergedId, moved };
}

async function closeCandidates(sql: Db, ctx: Ctx, entity: string, survivorId: string, mergedId: string) {
  const [a, b] = survivorId < mergedId ? [survivorId, mergedId] : [mergedId, survivorId];
  await sql`
    update os.duplicate_candidates set status = 'merged', decided_by = ${actorLabel(ctx.actor)}, decided_at = now()
    where entity = ${entity} and a_id = ${a} and b_id = ${b}`;
  // Other open pairs that involve the removed record no longer make sense; the nightly scan finds any that still apply.
  await sql`delete from os.duplicate_candidates where entity = ${entity} and status = 'open' and (a_id = ${mergedId} or b_id = ${mergedId})`;
}

async function finish(
  sql: Db, ctx: Ctx, entity: "organization" | "person", survivorId: string, mergedId: string, mergedName: string,
  snapshot: Record<string, unknown>, moved: Record<string, number>,
) {
  await sql`
    insert into os.merges (venture_id, entity, survivor_id, merged_id, merged_snapshot, moved, merged_by)
    values (${ctx.ventureId}, ${entity}, ${survivorId}, ${mergedId}, ${sql.json(snapshot as never)}, ${sql.json(moved as never)},
      ${actorLabel(ctx.actor)})`;
  await addActivity(sql, ctx.ventureId, ctx.actor, {
    type: "merged", [entity === "organization" ? "organizationId" : "personId"]: survivorId,
    summary: `Merged with ${mergedName}`, data: { merged_id: mergedId, moved },
  });
  await recordAudit(sql, { actorType: ctx.actor.type, actorId: ctx.actor.id, ventureId: ctx.ventureId,
    action: `crm.${entity}_merged`, entityType: entity, entityId: survivorId, detail: { merged_id: mergedId, moved } });
}
