import type { Db, Pool } from "@/lib/db";
import { log } from "@/lib/log";
import { emit } from "@/modules/platform";
import type { Ctx } from "./context";
import { createDeal, moveDealToKey } from "./deals";
import { businessDomainOfEmail, normaliseEmail, normalisePhone } from "./domain/normalise";
import { createOrganization, createPerson } from "./records";
import { createTask, setTaskStatus } from "./tasks";
import { addActivity } from "./timeline";

/**
 * Takes the website's enquiries, quote progress and payments into the CRM through the read-only views in os_src.
 * Safe to run any number of times: every row taken in is recorded in os.ingested, payments are unique by their
 * website id, and each row is handled in its own transaction so one bad row cannot hold up the rest.
 *
 * Only the agency's own enquiries are taken in. Enquiries made on client sites (site_enquiries) belong to those
 * clients' businesses, not to WINJO Digital, and are left alone.
 */
export type IngestResult = {
  connected: boolean; enquiries: number; enquiriesSynced: number; quoteMoves: number; payments: number; failed: number;
};

type Enquiry = {
  id: string; reference: string; kind: string; name: string; email: string; company: string | null; topic: string | null;
  budget: string | null; timeline: string | null; subject: string; body: string; answers: Record<string, unknown> | null;
  handled_at: Date | null; created_at: Date;
};

const SOURCE = "website_enquiry";
const ACTOR = { type: "integration", id: "website" } as const;
const REPLY_TASK_WINDOW_DAYS = 30;

async function sourcesReady(sql: Db): Promise<boolean> {
  const [r] = await sql<{ ok: boolean }[]>`select to_regclass('os_src.enquiries') is not null as ok`;
  if (r.ok) return true;
  await sql`select os.refresh_source_views()`;
  const [again] = await sql<{ ok: boolean }[]>`select to_regclass('os_src.enquiries') is not null as ok`;
  return again.ok;
}

function phoneFromAnswers(a: Record<string, unknown> | null): string | null {
  if (!a) return null;
  const details = (a.details ?? {}) as Record<string, unknown>;
  const raw = typeof details.phone === "string" ? details.phone : typeof a.phone === "string" ? a.phone : null;
  return raw ? normalisePhone(raw) : null;
}

/** Handles one enquiry inside the caller's transaction. */
export async function ingestEnquiry(sql: Db, ventureId: string, e: Enquiry): Promise<Record<string, string | null>> {
  const ctx: Ctx = { ventureId, actor: ACTOR };
  const email = normaliseEmail(e.email);
  const phone = phoneFromAnswers(e.answers);
  const domain = businessDomainOfEmail(email);
  const company = e.company?.trim() || null;

  // The organisation: the company they named, else their business email's domain, else the person themselves.
  const org = await createOrganization(sql, ctx, {
    name: company ?? domain ?? e.name, website: domain, lifecycle: "lead", source: SOURCE, sourceRef: e.id,
  }, { strict: false, emails: email ? [email] : [] });
  if (org.status === "existing") {
    await sql`update os.organizations set lifecycle = 'lead' where id = ${org.id} and lifecycle in ('prospect', 'disqualified', 'former_customer')`;
  }

  const person = await createPerson(sql, ctx, {
    fullName: e.name, emails: email ? [email] : [], phones: phone ? [phone] : [], organizationId: org.id, lifecycle: "lead",
    source: SOURCE, sourceRef: e.id,
  }, { strict: false });
  if (person.status === "existing") {
    await sql`update os.people set organization_id = ${org.id} where id = ${person.id} and organization_id is null`;
    await sql`update os.people set lifecycle = 'lead' where id = ${person.id} and lifecycle in ('prospect', 'disqualified', 'former_customer')`;
  }

  const topic = e.topic?.trim() || (e.kind === "brief" ? "Project brief" : "Enquiry");
  const deal = await createDeal(sql, ctx, {
    title: `${company ?? e.name}: ${topic}`, organizationId: org.id, personId: person.id,
    stageKey: e.handled_at ? "contacted" : "new", source: SOURCE, sourceRef: e.id, openedAt: e.created_at,
  });

  await addActivity(sql, ventureId, ACTOR, {
    type: "form_submitted", personId: person.id, organizationId: org.id, dealId: deal.id, occurredAt: e.created_at,
    summary: e.subject, body: e.body, dedupeKey: `${SOURCE}:${e.id}`,
    data: { reference: e.reference, kind: e.kind, topic: e.topic, budget: e.budget, timeline: e.timeline, answers: e.answers },
  });

  let taskId: string | null = null;
  const recent = Date.now() - e.created_at.getTime() < REPLY_TASK_WINDOW_DAYS * 86_400_000;
  if (!e.handled_at && recent) {
    taskId = await createTask(sql, ctx, {
      title: `Reply to ${e.name} (enquiry ${e.reference})`, dueAt: new Date(e.created_at.getTime() + 3_600_000), priority: 1,
      personId: person.id, organizationId: org.id, dealId: deal.id, origin: "system",
    });
  }
  await emit(sql, { type: "crm.enquiry_received", ventureId, subjectId: deal.id,
    payload: { enquiry_id: e.id, reference: e.reference, person_id: person.id, organization_id: org.id, handled: !!e.handled_at } });
  return { organization_id: org.id, person_id: person.id, deal_id: deal.id, task_id: taskId };
}

export async function ingestWebsite(pool: Pool, ventureId: string, limit = 100): Promise<IngestResult> {
  const result: IngestResult = { connected: false, enquiries: 0, enquiriesSynced: 0, quoteMoves: 0, payments: 0, failed: 0 };
  const [v] = await pool<{ tenant_id: string | null }[]>`select tenant_id::text from os.ventures where id = ${ventureId}`;
  if (!v?.tenant_id || !(await sourcesReady(pool))) return result;
  result.connected = true;
  const tenant = v.tenant_id;

  const each = async <T>(rows: T[], what: string, ref: (r: T) => string, fn: (tx: Db, r: T) => Promise<boolean>) => {
    let n = 0;
    for (const r of rows) {
      try {
        if (await pool.begin((tx) => fn(tx, r))) n++;
      } catch (err) {
        result.failed++;
        log.error("ingest.row_failed", { what, ref: ref(r), error: err });
      }
    }
    return n;
  };

  // 1. New enquiries.
  const enquiries = await pool<Enquiry[]>`
    select e.id::text, e.reference, e.kind, e.name, e.email, e.company, e.topic, e.budget, e.timeline, e.subject, e.body,
      e.answers, e.handled_at, e.created_at
    from os_src.enquiries e
    where e.tenant_id = ${tenant}
      and not exists (select 1 from os.ingested i where i.source = ${SOURCE} and i.source_ref = e.id::text)
    order by e.created_at limit ${limit}`;
  result.enquiries = await each(enquiries, "enquiry", (e) => e.reference, async (tx, e) => {
    const [claim] = await tx`insert into os.ingested (source, source_ref, venture_id) values (${SOURCE}, ${e.id}, ${ventureId})
      on conflict do nothing returning 1`;
    if (!claim) return false; // another worker took it
    const ids = await ingestEnquiry(tx, ventureId, e);
    await tx`update os.ingested set result = ${tx.json(ids as never)} where source = ${SOURCE} and source_ref = ${e.id}`;
    return true;
  });

  // 2. Enquiries marked handled on the website since they were taken in: move the deal on and close the reply task.
  const handled = await pool<{ id: string; deal_id: string; task_id: string | null }[]>`
    select e.id::text, i.result->>'deal_id' as deal_id, i.result->>'task_id' as task_id
    from os_src.enquiries e
    join os.ingested i on i.source = ${SOURCE} and i.source_ref = e.id::text
    join os.deals d on d.id = (i.result->>'deal_id')::uuid
    join os.pipeline_stages s on s.id = d.stage_id
    where e.tenant_id = ${tenant} and e.handled_at is not null and s.key = 'new' and d.status = 'open'
    limit ${limit}`;
  result.enquiriesSynced = await each(handled, "handled", (h) => h.id, async (tx, h) => {
    const ctx: Ctx = { ventureId, actor: ACTOR };
    await moveDealToKey(tx, ctx, h.deal_id, "contacted");
    if (h.task_id) {
      const [t] = await tx`select 1 from os.tasks where id = ${h.task_id} and status = 'open'`;
      if (t) await setTaskStatus(tx, ctx, h.task_id, "done");
    }
    return true;
  });

  // 3. Quote progress: a sent quote moves the deal to "Proposal sent"; an accepted quote wins it. Each status is
  // applied once, so moving a deal back by hand is respected.
  const quotes = await pool<{ id: string; status: string; reference: string; deal_id: string; stage_key: string; deal_status: string; position: number }[]>`
    select q.id::text, q.status, q.reference, d.id::text as deal_id, s.key as stage_key, d.status as deal_status, s.position
    from os_src.quotes q
    join os.deals d on d.venture_id = ${ventureId} and d.source = ${SOURCE} and d.source_ref = q.enquiry_id::text
    join os.pipeline_stages s on s.id = d.stage_id
    where q.tenant_id = ${tenant} and q.status in ('sent', 'accepted')
      and not exists (select 1 from os.ingested i where i.source = 'website_quote_status' and i.source_ref = q.id::text || ':' || q.status)
    limit ${limit}`;
  result.quoteMoves = await each(quotes, "quote", (q) => q.reference, async (tx, q) => {
    const [claim] = await tx`insert into os.ingested (source, source_ref, venture_id) values ('website_quote_status', ${`${q.id}:${q.status}`}, ${ventureId})
      on conflict do nothing returning 1`;
    if (!claim) return false;
    const ctx: Ctx = { ventureId, actor: ACTOR };
    await addActivity(tx, ventureId, ACTOR, { type: q.status === "sent" ? "quote_sent" : "quote_accepted", dealId: q.deal_id,
      summary: `Quote ${q.reference} ${q.status}`, dedupeKey: `website_quote:${q.id}:${q.status}`, data: { quote_id: q.id } });
    if (q.deal_status !== "open") return true;
    if (q.status === "accepted") await moveDealToKey(tx, ctx, q.deal_id, "won");
    else if (q.position < 4) await moveDealToKey(tx, ctx, q.deal_id, "proposal");
    return true;
  });

  // 4. Payments for accepted quotes (deposits and balances), linked through quote → enquiry → deal.
  const quotePayments = await pool<{ id: string; kind: string; amount_pence: number; paid_at: Date; quote_reference: string;
    deal_id: string | null; organization_id: string | null; person_id: string | null; deal_status: string | null }[]>`
    select p.id::text, p.kind, p.amount_pence, p.paid_at, p.quote_reference, d.id::text as deal_id,
      d.organization_id::text, d.person_id::text, d.status as deal_status
    from os_src.quote_payments p
    left join os.deals d on d.venture_id = ${ventureId} and d.source = ${SOURCE} and d.source_ref = p.enquiry_id::text
    where p.tenant_id = ${tenant}
      and not exists (select 1 from os.revenue_entries r where r.source = 'website_quote_payment' and r.source_ref = p.id::text)
    order by p.paid_at limit ${limit}`;
  let paid = await each(quotePayments, "quote_payment", (p) => p.id, async (tx, p) => {
    const r = await tx`
      insert into os.revenue_entries (venture_id, deal_id, organization_id, person_id, amount_pence, kind, received_at,
        link_basis, source, source_ref)
      values (${ventureId}, ${p.deal_id}, ${p.organization_id}, ${p.person_id}, ${p.amount_pence},
        ${p.kind === "balance" ? "balance" : "deposit"}, ${p.paid_at}::timestamptz, ${p.deal_id ? "quote_enquiry" : "none"},
        'website_quote_payment', ${p.id})
      on conflict (source, source_ref) do nothing returning 1`;
    if (!r.count) return false;
    await recordRevenueActivity(tx, ventureId, p.deal_id, p.organization_id, p.person_id, p.amount_pence, p.paid_at,
      `${p.kind === "balance" ? "Balance" : "Deposit"} paid for quote ${p.quote_reference}`, `website_quote_payment:${p.id}`);
    if (p.deal_id && p.deal_status === "open") await moveDealToKey(tx, { ventureId, actor: ACTOR }, p.deal_id, "won");
    return true;
  });

  // 5. Website subscription payments, linked through the enquiry reference, else to the person by email.
  const subPayments = await pool<{ id: string; amount_pence: number; paid_at: Date; subscription_reference: string;
    subscription_kind: string; deal_id: string | null; deal_org: string | null; deal_person: string | null; deal_status: string | null;
    email_person: string | null; email_org: string | null }[]>`
    select p.id::text, p.amount_pence, p.paid_at, p.subscription_reference, p.subscription_kind,
      d.id::text as deal_id, d.organization_id::text as deal_org, d.person_id::text as deal_person, d.status as deal_status,
      pe.id::text as email_person, pe.organization_id::text as email_org
    from os_src.subscription_payments p
    left join os_src.enquiries e on e.reference = p.enquiry_reference and e.tenant_id = p.tenant_id
    left join os.deals d on d.venture_id = ${ventureId} and d.source = ${SOURCE} and d.source_ref = e.id::text
    left join os.contact_points cp on cp.venture_id = ${ventureId} and cp.kind = 'email' and cp.value_norm = lower(trim(p.email))
    left join os.people pe on pe.id = cp.person_id
    where p.tenant_id = ${tenant}
      and not exists (select 1 from os.revenue_entries r where r.source = 'website_subscription_payment' and r.source_ref = p.id::text)
    order by p.paid_at limit ${limit}`;
  paid += await each(subPayments, "subscription_payment", (p) => p.id, async (tx, p) => {
    const basis = p.deal_id ? "subscription_enquiry" : p.email_person ? "email" : "none";
    const orgId = p.deal_org ?? p.email_org;
    const personId = p.deal_person ?? p.email_person;
    const r = await tx`
      insert into os.revenue_entries (venture_id, deal_id, organization_id, person_id, amount_pence, kind, received_at,
        link_basis, source, source_ref)
      values (${ventureId}, ${p.deal_id}, ${orgId}, ${personId}, ${p.amount_pence},
        ${p.subscription_kind === "one_off" ? "one_off" : "subscription"}, ${p.paid_at}::timestamptz, ${basis},
        'website_subscription_payment', ${p.id})
      on conflict (source, source_ref) do nothing returning 1`;
    if (!r.count) return false;
    await recordRevenueActivity(tx, ventureId, p.deal_id, orgId, personId, p.amount_pence, p.paid_at,
      `Payment received for ${p.subscription_reference}`, `website_subscription_payment:${p.id}`);
    if (p.deal_id && p.deal_status === "open") await moveDealToKey(tx, { ventureId, actor: ACTOR }, p.deal_id, "won");
    return true;
  });
  result.payments = paid;
  return result;
}

async function recordRevenueActivity(
  sql: Db, ventureId: string, dealId: string | null, orgId: string | null, personId: string | null, pence: number,
  at: Date, summary: string, dedupeKey: string,
) {
  if (!dealId && !orgId && !personId) return;
  await addActivity(sql, ventureId, ACTOR, { type: "revenue_received", dealId, organizationId: orgId, personId, occurredAt: at,
    summary: `${summary}: £${(pence / 100).toFixed(2)}`, data: { amount_pence: pence }, dedupeKey });
}

/** Every venture linked to a website tenant. */
export async function ingestAllVentures(pool: Pool): Promise<IngestResult[]> {
  const ventures = await pool<{ id: string }[]>`select id::text from os.ventures where tenant_id is not null`;
  const out: IngestResult[] = [];
  for (const v of ventures) out.push(await ingestWebsite(pool, v.id));
  const failed = out.reduce((n, r) => n + r.failed, 0);
  if (failed) throw new Error(`${failed} website row(s) could not be taken in; see the logs. The rest were.`);
  return out;
}
