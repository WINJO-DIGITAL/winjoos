import type { Db } from "@/lib/db";
import { emit } from "@/modules/platform";
import { actorLabel, InvalidInput, need, NotFound, type Ctx } from "./context";
import { addActivity } from "./timeline";

type Links = { personId?: string | null; organizationId?: string | null; dealId?: string | null };

async function checkLinks(sql: Db, ventureId: string, l: Links): Promise<void> {
  if (l.personId) {
    const [r] = await sql`select 1 from os.people where id = ${l.personId} and venture_id = ${ventureId}`;
    if (!r) throw new NotFound("Person");
  }
  if (l.organizationId) {
    const [r] = await sql`select 1 from os.organizations where id = ${l.organizationId} and venture_id = ${ventureId}`;
    if (!r) throw new NotFound("Organisation");
  }
  if (l.dealId) {
    const [r] = await sql`select 1 from os.deals where id = ${l.dealId} and venture_id = ${ventureId}`;
    if (!r) throw new NotFound("Deal");
  }
}

export type TaskInput = Links & {
  title: string; notes?: string | null; dueAt?: Date | null; priority?: 1 | 2 | 3; assignedTo?: string | null;
  origin?: "manual" | "system" | "import";
};

export async function createTask(sql: Db, ctx: Ctx, t: TaskInput): Promise<string> {
  need(ctx, "crm.edit");
  const title = t.title.trim().slice(0, 200);
  if (!title) throw new InvalidInput("A task needs a title.", "title");
  if (t.priority !== undefined && ![1, 2, 3].includes(t.priority)) throw new InvalidInput("Unknown priority.", "priority");
  if (t.dueAt && Number.isNaN(t.dueAt.getTime())) throw new InvalidInput("That due date is not valid.", "dueAt");
  await checkLinks(sql, ctx.ventureId, t);
  if (t.assignedTo) {
    const [m] = await sql`select 1 from os.memberships where venture_id = ${ctx.ventureId} and user_id = ${t.assignedTo}`;
    if (!m) throw new InvalidInput("That person is not a member of this venture.", "assignedTo");
  }
  const [{ id }] = await sql<{ id: string }[]>`
    insert into os.tasks (venture_id, title, notes, due_at, priority, assigned_to, person_id, organization_id, deal_id, origin, created_by)
    values (${ctx.ventureId}, ${title}, ${t.notes?.trim() || null}, ${t.dueAt ?? null}::timestamptz, ${t.priority ?? 2},
      ${t.assignedTo ?? null}, ${t.personId ?? null}, ${t.organizationId ?? null}, ${t.dealId ?? null}, ${t.origin ?? "manual"},
      ${actorLabel(ctx.actor)})
    returning id::text`;
  if (t.personId || t.organizationId || t.dealId) {
    await addActivity(sql, ctx.ventureId, ctx.actor, { type: "task_created", personId: t.personId, organizationId: t.organizationId,
      dealId: t.dealId, summary: `Task: ${title}`, refTable: "tasks", refId: id,
      data: { due_at: t.dueAt?.toISOString() ?? null } });
  }
  return id;
}

export async function setTaskStatus(sql: Db, ctx: Ctx, id: string, status: "open" | "done" | "cancelled"): Promise<void> {
  need(ctx, "crm.edit");
  const [t] = await sql<{ title: string; person_id: string | null; organization_id: string | null; deal_id: string | null; status: string }[]>`
    select title, person_id::text, organization_id::text, deal_id::text, status from os.tasks
    where id = ${id} and venture_id = ${ctx.ventureId} for update`;
  if (!t) throw new NotFound("Task");
  if (t.status === status) return;
  await sql`update os.tasks set status = ${status}, completed_at = ${status === "done" ? sql`now()` : null} where id = ${id}`;
  if (status !== "open" && (t.person_id || t.organization_id || t.deal_id)) {
    await addActivity(sql, ctx.ventureId, ctx.actor, { type: status === "done" ? "task_completed" : "task_cancelled",
      personId: t.person_id, organizationId: t.organization_id, dealId: t.deal_id, refTable: "tasks", refId: id,
      summary: `${status === "done" ? "Done" : "Cancelled"}: ${t.title}` });
  }
}

export type TaskRow = {
  id: string; title: string; notes: string | null; due_at: Date | null; priority: number; status: string;
  assigned_to: string | null; assignee_name: string | null; origin: string; overdue: boolean;
  person_id: string | null; person_name: string | null; organization_id: string | null; organization_name: string | null;
  deal_id: string | null; deal_title: string | null; created_at: Date; completed_at: Date | null;
};

export async function listTasks(
  sql: Db, ctx: Ctx,
  f: { status?: "open" | "done"; assignedTo?: string | "none"; personId?: string; organizationId?: string; dealId?: string; limit?: number } = {},
): Promise<TaskRow[]> {
  need(ctx, "crm.view");
  const status = f.status ?? "open";
  return sql<TaskRow[]>`
    select t.id::text, t.title, t.notes, t.due_at, t.priority, t.status, t.assigned_to::text, u.display_name as assignee_name,
      t.origin, (t.status = 'open' and t.due_at < now()) as overdue,
      t.person_id::text, p.full_name as person_name, t.organization_id::text, o.name as organization_name,
      t.deal_id::text, d.title as deal_title, t.created_at, t.completed_at
    from os.tasks t
    left join os.users u on u.id = t.assigned_to
    left join os.people p on p.id = t.person_id
    left join os.organizations o on o.id = t.organization_id
    left join os.deals d on d.id = t.deal_id
    where t.venture_id = ${ctx.ventureId} and t.status = ${status}
      and (${f.assignedTo ?? null}::text is null or (${f.assignedTo ?? null} = 'none' and t.assigned_to is null)
           or t.assigned_to::text = ${f.assignedTo ?? null})
      and (${f.personId ?? null}::uuid is null or t.person_id = ${f.personId ?? null}::uuid)
      and (${f.organizationId ?? null}::uuid is null or t.organization_id = ${f.organizationId ?? null}::uuid
           or t.person_id in (select id from os.people where organization_id = ${f.organizationId ?? null}::uuid)
           or t.deal_id in (select id from os.deals where organization_id = ${f.organizationId ?? null}::uuid))
      and (${f.dealId ?? null}::uuid is null or t.deal_id = ${f.dealId ?? null}::uuid)
    order by ${status === "open" ? sql`t.due_at nulls last, t.priority, t.created_at` : sql`t.completed_at desc`}
    limit ${f.limit ?? 200}`;
}

// ───────────────────────────── Appointments ─────────────────────────────

export const APPOINTMENT_STATUSES = ["booked", "attended", "no_show", "cancelled"] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];

export async function bookAppointment(
  sql: Db, ctx: Ctx, a: Links & { title: string; startsAt: Date; endsAt: Date; location?: string | null },
): Promise<string> {
  need(ctx, "crm.edit");
  const title = a.title.trim().slice(0, 200);
  if (!title) throw new InvalidInput("An appointment needs a title.", "title");
  if (Number.isNaN(a.startsAt.getTime()) || Number.isNaN(a.endsAt.getTime())) throw new InvalidInput("Give a start and end time.", "startsAt");
  if (a.endsAt <= a.startsAt) throw new InvalidInput("The appointment must end after it starts.", "endsAt");
  if (!a.personId && !a.organizationId && !a.dealId) throw new InvalidInput("An appointment needs a record to attach to.");
  await checkLinks(sql, ctx.ventureId, a);
  const [{ id }] = await sql<{ id: string }[]>`
    insert into os.appointments (venture_id, title, person_id, organization_id, deal_id, starts_at, ends_at, location, created_by)
    values (${ctx.ventureId}, ${title}, ${a.personId ?? null}, ${a.organizationId ?? null}, ${a.dealId ?? null},
      ${a.startsAt}::timestamptz, ${a.endsAt}::timestamptz, ${a.location?.trim() || null}, ${actorLabel(ctx.actor)})
    returning id::text`;
  await addActivity(sql, ctx.ventureId, ctx.actor, { type: "appointment_booked", personId: a.personId, organizationId: a.organizationId,
    dealId: a.dealId, refTable: "appointments", refId: id, summary: `Appointment booked: ${title}`,
    data: { starts_at: a.startsAt.toISOString(), ends_at: a.endsAt.toISOString(), location: a.location ?? null } });
  await emit(sql, { type: "crm.appointment_booked", ventureId: ctx.ventureId, subjectId: id,
    payload: { person_id: a.personId ?? null, deal_id: a.dealId ?? null, starts_at: a.startsAt.toISOString() } });
  return id;
}

export async function setAppointmentStatus(sql: Db, ctx: Ctx, id: string, status: AppointmentStatus): Promise<void> {
  need(ctx, "crm.edit");
  if (!APPOINTMENT_STATUSES.includes(status)) throw new InvalidInput("Unknown appointment status.", "status");
  const [a] = await sql<{ title: string; status: string; person_id: string | null; organization_id: string | null; deal_id: string | null }[]>`
    select title, status, person_id::text, organization_id::text, deal_id::text from os.appointments
    where id = ${id} and venture_id = ${ctx.ventureId} for update`;
  if (!a) throw new NotFound("Appointment");
  if (a.status === status) return;
  await sql`update os.appointments set status = ${status} where id = ${id}`;
  const label = { booked: "Rebooked", attended: "Attended", no_show: "No-show", cancelled: "Cancelled" }[status];
  await addActivity(sql, ctx.ventureId, ctx.actor, { type: `appointment_${status}`, personId: a.person_id,
    organizationId: a.organization_id, dealId: a.deal_id, refTable: "appointments", refId: id, summary: `${label}: ${a.title}` });
  await emit(sql, { type: `crm.appointment_${status}`, ventureId: ctx.ventureId, subjectId: id, payload: {} });
}

export type AppointmentRow = {
  id: string; title: string; starts_at: Date; ends_at: Date; location: string | null; status: string;
  person_id: string | null; person_name: string | null; organization_id: string | null; organization_name: string | null; deal_id: string | null;
};

export async function listAppointments(
  sql: Db, ctx: Ctx, f: { organizationId?: string; personId?: string; dealId?: string; upcomingOnly?: boolean } = {},
): Promise<AppointmentRow[]> {
  need(ctx, "crm.view");
  return sql<AppointmentRow[]>`
    select a.id::text, a.title, a.starts_at, a.ends_at, a.location, a.status, a.person_id::text, p.full_name as person_name,
      a.organization_id::text, o.name as organization_name, a.deal_id::text
    from os.appointments a left join os.people p on p.id = a.person_id left join os.organizations o on o.id = a.organization_id
    where a.venture_id = ${ctx.ventureId}
      and (${f.organizationId ?? null}::uuid is null or a.organization_id = ${f.organizationId ?? null}::uuid
           or a.person_id in (select id from os.people where organization_id = ${f.organizationId ?? null}::uuid))
      and (${f.personId ?? null}::uuid is null or a.person_id = ${f.personId ?? null}::uuid)
      and (${f.dealId ?? null}::uuid is null or a.deal_id = ${f.dealId ?? null}::uuid)
      and (not ${f.upcomingOnly ?? false} or (a.status = 'booked' and a.ends_at > now()))
    order by a.starts_at desc
    limit 100`;
}
