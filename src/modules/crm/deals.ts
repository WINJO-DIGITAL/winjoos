import type { Db } from "@/lib/db";
import { emit, recordAudit } from "@/modules/platform";
import { actorLabel, InvalidInput, need, NotFound, type Ctx } from "./context";
import { applyCustom, customFieldDefs, validateCustom } from "./custom-fields";
import { formatPence, parsePence } from "./domain/normalise";
import { addActivity } from "./timeline";

export const LOST_REASONS = {
  price: "Price", timing: "Timing", no_response: "No response", competitor: "Chose a competitor", not_fit: "Not a fit",
  no_budget: "No budget", went_elsewhere: "Went elsewhere", duplicate: "Duplicate", other: "Other",
} as const;
export type LostReason = keyof typeof LOST_REASONS;

export type Stage = { id: string; key: string; name: string; position: number; kind: "open" | "won" | "lost";
  probability_pct: number; sla_hours: number | null };
export type Pipeline = { id: string; name: string; is_default: boolean; stages: Stage[] };

export async function pipelines(sql: Db, ventureId: string): Promise<Pipeline[]> {
  const ps = await sql<{ id: string; name: string; is_default: boolean }[]>`
    select id::text, name, is_default from os.pipelines where venture_id = ${ventureId} order by is_default desc, name`;
  const stages = await sql<(Stage & { pipeline_id: string })[]>`
    select s.id::text, s.pipeline_id::text, s.key, s.name, s.position, s.kind, s.probability_pct, s.sla_hours
    from os.pipeline_stages s join os.pipelines p on p.id = s.pipeline_id
    where p.venture_id = ${ventureId} order by s.position`;
  return ps.map((p) => ({ ...p, stages: stages.filter((s) => s.pipeline_id === p.id) }));
}

export async function defaultPipeline(sql: Db, ventureId: string): Promise<Pipeline> {
  const all = await pipelines(sql, ventureId);
  const p = all.find((x) => x.is_default) ?? all[0];
  if (!p) throw new NotFound("Pipeline");
  return p;
}

/** Renames a stage or changes its probability or time limit. Stages are never deleted while deals use them. */
export async function updateStage(
  sql: Db, ctx: Ctx, stageId: string, patch: { name?: string; probabilityPct?: number; slaHours?: number | null },
): Promise<void> {
  need(ctx, "venture.settings");
  const sets: Record<string, unknown> = {};
  if (patch.name !== undefined) {
    if (!patch.name.trim()) throw new InvalidInput("A stage needs a name.", "name");
    sets.name = patch.name.trim().slice(0, 60);
  }
  if (patch.probabilityPct !== undefined) {
    if (!Number.isInteger(patch.probabilityPct) || patch.probabilityPct < 0 || patch.probabilityPct > 100)
      throw new InvalidInput("Probability must be a whole number from 0 to 100.", "probabilityPct");
    sets.probability_pct = patch.probabilityPct;
  }
  if (patch.slaHours !== undefined) {
    if (patch.slaHours !== null && (!Number.isInteger(patch.slaHours) || patch.slaHours < 1))
      throw new InvalidInput("The time limit must be a whole number of hours, or empty.", "slaHours");
    sets.sla_hours = patch.slaHours;
  }
  if (!Object.keys(sets).length) return;
  const r = await sql`
    update os.pipeline_stages s set ${sql(sets as Record<string, never>)}
    from os.pipelines p where s.id = ${stageId} and p.id = s.pipeline_id and p.venture_id = ${ctx.ventureId}`;
  if (!r.count) throw new NotFound("Stage");
  await recordAudit(sql, { actorType: ctx.actor.type, actorId: ctx.actor.id, ventureId: ctx.ventureId,
    action: "crm.stage_updated", entityType: "pipeline_stage", entityId: stageId, detail: sets });
}

export type DealInput = {
  title: string;
  organizationId?: string | null;
  personId?: string | null;
  value?: string | number | null; // pounds as typed ("£1,200"), or pence as a number
  expectedClose?: string | null;
  stageKey?: string;
  ownerUserId?: string | null;
  custom?: Record<string, unknown>;
  source: string;
  sourceRef?: string | null;
  openedAt?: Date;
};

function toPence(v: string | number | null | undefined): number | null {
  if (v == null || v === "") return null;
  if (typeof v === "number") {
    if (!Number.isInteger(v) || v < 0) throw new InvalidInput("The value must be a positive amount.", "value");
    return v;
  }
  const p = parsePence(v);
  if (p == null) throw new InvalidInput(`"${v}" is not an amount of money.`, "value");
  return p;
}

function toDate(v: string | null | undefined): string | null {
  if (!v) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw new InvalidInput("Use a date like 2027-03-31.", "expectedClose");
  return v;
}

/** Creates a deal. With a source reference, creating the same deal twice returns the first one. */
export async function createDeal(sql: Db, ctx: Ctx, input: DealInput): Promise<{ id: string; created: boolean }> {
  need(ctx, "crm.edit");
  const title = input.title.trim().replace(/\s+/g, " ").slice(0, 200);
  if (!title) throw new InvalidInput("A deal needs a title.", "title");
  if (!input.organizationId && !input.personId) throw new InvalidInput("A deal needs an organisation or a person.");
  if (input.sourceRef) {
    const [existing] = await sql<{ id: string }[]>`
      select id::text from os.deals where venture_id = ${ctx.ventureId} and source = ${input.source} and source_ref = ${input.sourceRef}`;
    if (existing) return { id: existing.id, created: false };
  }
  const pipeline = await defaultPipeline(sql, ctx.ventureId);
  const stage = input.stageKey ? pipeline.stages.find((s) => s.key === input.stageKey) : pipeline.stages.find((s) => s.kind === "open");
  if (!stage || stage.kind !== "open") throw new InvalidInput("A new deal must start in an open stage.", "stage");
  const custom = input.custom && Object.keys(input.custom).length
    ? applyCustom({}, validateCustom(await customFieldDefs(sql, ctx.ventureId, "deal"), input.custom)) : {};
  const openedAt = input.openedAt ?? new Date();
  const [{ id }] = await sql<{ id: string }[]>`
    insert into os.deals (venture_id, organization_id, person_id, pipeline_id, stage_id, title, value_pence, expected_close,
      owner_user_id, source, source_ref, custom, opened_at, stage_entered_at)
    values (${ctx.ventureId}, ${input.organizationId ?? null}, ${input.personId ?? null}, ${pipeline.id}, ${stage.id}, ${title},
      ${toPence(input.value)}, ${toDate(input.expectedClose)}, ${input.ownerUserId ?? null}, ${input.source},
      ${input.sourceRef ?? null}, ${sql.json(custom as never)}, ${openedAt}::timestamptz, ${openedAt}::timestamptz)
    returning id::text`;
  await sql`insert into os.deal_stage_history (deal_id, from_stage, to_stage, changed_at, changed_by)
    values (${id}, null, ${stage.id}, ${openedAt}::timestamptz, ${actorLabel(ctx.actor)})`;
  await addActivity(sql, ctx.ventureId, ctx.actor, { type: "deal_opened", dealId: id, organizationId: input.organizationId ?? null,
    personId: input.personId ?? null, occurredAt: openedAt, summary: `Deal opened: ${title}` });
  await emit(sql, { type: "crm.deal_opened", ventureId: ctx.ventureId, subjectId: id, payload: { source: input.source } });
  return { id, created: true };
}

type DealState = { id: string; title: string; stage_id: string; status: string; organization_id: string | null;
  person_id: string | null; pipeline_id: string; value_pence: string | null };

async function lockDeal(sql: Db, ctx: Ctx, id: string): Promise<DealState> {
  const [d] = await sql<DealState[]>`
    select id::text, title, stage_id::text, status, organization_id::text, person_id::text, pipeline_id::text, value_pence::text
    from os.deals where id = ${id} and venture_id = ${ctx.ventureId} for update`;
  if (!d) throw new NotFound("Deal");
  return d;
}

/**
 * Moves a deal to another stage. Moving into a won or lost stage closes the deal (lost needs a reason); moving a
 * closed deal back to an open stage reopens it. Every move is kept in the stage history and on the timeline.
 */
export async function moveDeal(
  sql: Db, ctx: Ctx, dealId: string, stageId: string,
  opts: { lostReasonCode?: LostReason; lostReason?: string; at?: Date } = {},
): Promise<void> {
  need(ctx, "crm.edit");
  const d = await lockDeal(sql, ctx, dealId);
  const [to] = await sql<Stage[]>`
    select id::text, key, name, position, kind, probability_pct, sla_hours from os.pipeline_stages
    where id = ${stageId} and pipeline_id = ${d.pipeline_id}`;
  if (!to) throw new InvalidInput("That stage is not in this deal's pipeline.", "stage");
  if (to.id === d.stage_id) return;
  const [from] = await sql<{ name: string }[]>`select name from os.pipeline_stages where id = ${d.stage_id}`;
  const at = opts.at ?? new Date();
  if (to.kind === "lost") {
    if (!opts.lostReasonCode || !(opts.lostReasonCode in LOST_REASONS)) throw new InvalidInput("Say why the deal was lost.", "lostReasonCode");
    await sql`update os.deals set stage_id = ${to.id}, status = 'lost', lost_reason_code = ${opts.lostReasonCode},
      lost_reason = ${opts.lostReason?.trim() || null}, closed_at = ${at}::timestamptz, stage_entered_at = ${at}::timestamptz
      where id = ${dealId}`;
  } else if (to.kind === "won") {
    await sql`update os.deals set stage_id = ${to.id}, status = 'won', lost_reason_code = null, lost_reason = null,
      closed_at = ${at}::timestamptz, stage_entered_at = ${at}::timestamptz where id = ${dealId}`;
  } else {
    await sql`update os.deals set stage_id = ${to.id}, status = 'open', lost_reason_code = null, lost_reason = null,
      closed_at = null, stage_entered_at = ${at}::timestamptz where id = ${dealId}`;
  }
  await sql`insert into os.deal_stage_history (deal_id, from_stage, to_stage, changed_at, changed_by)
    values (${dealId}, ${d.stage_id}, ${to.id}, ${at}::timestamptz, ${actorLabel(ctx.actor)})`;
  const reopened = d.status !== "open" && to.kind === "open";
  const summary = to.kind === "won" ? `Deal won: ${d.title}`
    : to.kind === "lost" ? `Deal lost: ${d.title} (${LOST_REASONS[opts.lostReasonCode!]})`
      : reopened ? `Deal reopened at ${to.name}` : `Stage: ${from.name} → ${to.name}`;
  await addActivity(sql, ctx.ventureId, ctx.actor, {
    type: to.kind === "won" ? "deal_won" : to.kind === "lost" ? "deal_lost" : "stage_changed",
    dealId, organizationId: d.organization_id, personId: d.person_id, occurredAt: at, summary,
    body: to.kind === "lost" ? opts.lostReason?.trim() || null : null,
    data: { from_stage: d.stage_id, to_stage: to.id, lost_reason_code: opts.lostReasonCode ?? null },
  });
  const type = to.kind === "won" ? "crm.deal_won" : to.kind === "lost" ? "crm.deal_lost" : "crm.deal_stage_changed";
  await emit(sql, { type, ventureId: ctx.ventureId, subjectId: dealId, payload: { from_stage: d.stage_id, to_stage: to.id } });

  // A won deal makes its organisation and person customers.
  if (to.kind === "won") {
    if (d.organization_id) await sql`update os.organizations set lifecycle = 'customer' where id = ${d.organization_id} and lifecycle <> 'customer'`;
    if (d.person_id) await sql`update os.people set lifecycle = 'customer' where id = ${d.person_id} and lifecycle <> 'customer'`;
  }
}

export async function moveDealToKey(sql: Db, ctx: Ctx, dealId: string, stageKey: string, opts: Parameters<typeof moveDeal>[4] = {}) {
  const [s] = await sql<{ id: string }[]>`
    select s.id::text from os.pipeline_stages s join os.deals d on d.pipeline_id = s.pipeline_id
    where d.id = ${dealId} and d.venture_id = ${ctx.ventureId} and s.key = ${stageKey}`;
  if (!s) throw new NotFound("Stage");
  return moveDeal(sql, ctx, dealId, s.id, opts);
}

export async function updateDeal(
  sql: Db, ctx: Ctx, dealId: string,
  patch: { title?: string; value?: string | number | null; expectedClose?: string | null; ownerUserId?: string | null;
    organizationId?: string | null; personId?: string | null; custom?: Record<string, unknown> },
): Promise<void> {
  need(ctx, "crm.edit");
  const d = await lockDeal(sql, ctx, dealId);
  const sets: Record<string, unknown> = {};
  if (patch.title !== undefined) {
    const t = patch.title.trim().slice(0, 200);
    if (!t) throw new InvalidInput("A deal needs a title.", "title");
    sets.title = t;
  }
  if (patch.value !== undefined) sets.value_pence = toPence(patch.value);
  if (patch.expectedClose !== undefined) sets.expected_close = toDate(patch.expectedClose);
  if (patch.ownerUserId !== undefined) {
    if (patch.ownerUserId) {
      const [m] = await sql`select 1 from os.memberships where venture_id = ${ctx.ventureId} and user_id = ${patch.ownerUserId}`;
      if (!m) throw new InvalidInput("That person is not a member of this venture.", "owner");
    }
    sets.owner_user_id = patch.ownerUserId;
  }
  if (patch.organizationId !== undefined) sets.organization_id = patch.organizationId;
  if (patch.personId !== undefined) sets.person_id = patch.personId;
  if (patch.custom) {
    const [cur] = await sql<{ custom: Record<string, unknown> }[]>`select custom from os.deals where id = ${dealId}`;
    sets.custom = sql.json(applyCustom(cur.custom, validateCustom(await customFieldDefs(sql, ctx.ventureId, "deal"), patch.custom)) as never);
  }
  if (!Object.keys(sets).length) return;
  await sql`update os.deals set ${sql(sets as Record<string, never>)} where id = ${dealId}`;
  if (sets.value_pence !== undefined && String(sets.value_pence ?? "") !== String(d.value_pence ?? "")) {
    await addActivity(sql, ctx.ventureId, ctx.actor, { type: "deal_value_changed", dealId, organizationId: d.organization_id,
      personId: d.person_id, summary: `Value: ${formatPence(d.value_pence == null ? null : Number(d.value_pence))} → ${formatPence(sets.value_pence as number | null)}` });
  }
}

export type DealRow = {
  id: string; title: string; value_pence: string | null; status: string; stage_id: string; stage_name: string;
  stage_kind: string; organization_id: string | null; organization_name: string | null; person_id: string | null;
  person_name: string | null; owner_user_id: string | null; owner_name: string | null; expected_close: string | null;
  lost_reason_code: string | null; lost_reason: string | null; source: string; source_ref: string | null;
  opened_at: Date; closed_at: Date | null; stage_entered_at: Date; sla_hours: number | null; overdue: boolean;
  custom: Record<string, unknown>; revenue_pence: string;
};

const DEAL_SELECT = (sql: Db) => sql`
  select d.id::text, d.title, d.value_pence::text, d.status, d.stage_id::text, s.name as stage_name, s.kind as stage_kind,
    d.organization_id::text, o.name as organization_name, d.person_id::text, p.full_name as person_name,
    d.owner_user_id::text, u.display_name as owner_name, to_char(d.expected_close, 'YYYY-MM-DD') as expected_close,
    d.lost_reason_code, d.lost_reason, d.source, d.source_ref, d.opened_at, d.closed_at, d.stage_entered_at, s.sla_hours,
    (d.status = 'open' and s.sla_hours is not null and d.stage_entered_at < now() - make_interval(hours => s.sla_hours)) as overdue,
    d.custom,
    (select coalesce(sum(r.amount_pence), 0)::text from os.revenue_entries r where r.deal_id = d.id) as revenue_pence
  from os.deals d
  join os.pipeline_stages s on s.id = d.stage_id
  left join os.organizations o on o.id = d.organization_id
  left join os.people p on p.id = d.person_id
  left join os.users u on u.id = d.owner_user_id`;

export async function getDeal(sql: Db, ctx: Ctx, id: string): Promise<DealRow> {
  need(ctx, "crm.view");
  const [d] = await sql<DealRow[]>`${DEAL_SELECT(sql)} where d.id = ${id} and d.venture_id = ${ctx.ventureId}`;
  if (!d) throw new NotFound("Deal");
  return d;
}

export async function dealsFor(sql: Db, ctx: Ctx, target: { organizationId?: string; personId?: string }): Promise<DealRow[]> {
  need(ctx, "crm.view");
  return sql<DealRow[]>`${DEAL_SELECT(sql)}
    where d.venture_id = ${ctx.ventureId}
      and (d.organization_id = ${target.organizationId ?? null}::uuid or d.person_id = ${target.personId ?? null}::uuid)
    order by (d.status = 'open') desc, d.opened_at desc`;
}

/** The board: open deals by stage, plus deals closed in the last 30 days. */
export async function board(sql: Db, ctx: Ctx, opts: { ownerUserId?: string } = {}): Promise<{ pipeline: Pipeline; deals: DealRow[] }> {
  need(ctx, "crm.view");
  const pipeline = await defaultPipeline(sql, ctx.ventureId);
  const deals = await sql<DealRow[]>`${DEAL_SELECT(sql)}
    where d.venture_id = ${ctx.ventureId} and d.pipeline_id = ${pipeline.id}
      and (d.status = 'open' or d.closed_at > now() - interval '30 days')
      and (${opts.ownerUserId ?? null}::uuid is null or d.owner_user_id = ${opts.ownerUserId ?? null}::uuid)
    order by d.stage_entered_at`;
  return { pipeline, deals };
}

export async function stageHistory(sql: Db, ctx: Ctx, dealId: string) {
  need(ctx, "crm.view");
  return sql<{ from_name: string | null; to_name: string; changed_at: Date; changed_by: string }[]>`
    select f.name as from_name, t.name as to_name, h.changed_at, h.changed_by
    from os.deal_stage_history h join os.deals d on d.id = h.deal_id
    left join os.pipeline_stages f on f.id = h.from_stage join os.pipeline_stages t on t.id = h.to_stage
    where h.deal_id = ${dealId} and d.venture_id = ${ctx.ventureId} order by h.changed_at, h.id`;
}
