import type { Db } from "@/lib/db";
import { recordAudit } from "@/modules/platform";
import { actorLabel, need, NotFound, type Ctx } from "./context";
import { isFreeMailDomain } from "./domain/normalise";

/**
 * Duplicate detection (04-data-model.md §5). Keys are tried in order of strength and the best score per record wins:
 *
 *   organisation: company number 100 · email 95 · domain 90 · phone 85 · postcode + name ≥ 0.6 70 · town + name ≥ 0.8 50
 *   person:       email 95 · phone 85 · same organisation + name ≥ 0.8 70 · same name, different organisation 50
 *
 * 90 and above: the record is treated as already known (creation returns the existing one). 50–89: both are kept and a
 * candidate pair goes to the review queue. Nothing is ever merged automatically.
 */
export const BLOCK_AT = 90;
export const REVIEW_FROM = 50;

export type Match = { id: string; score: number; rule: string; name: string };

export type OrgProbe = {
  name?: string | null;
  companyNumber?: string | null;
  domain?: string | null;
  phone?: string | null;
  postcode?: string | null;
  town?: string | null;
  emails?: string[];
};

export async function findOrganizationMatches(sql: Db, ventureId: string, p: OrgProbe, excludeId?: string): Promise<Match[]> {
  const domain = p.domain && !isFreeMailDomain(p.domain) ? p.domain : null;
  const emails = p.emails ?? [];
  const rows = await sql<{ id: string; score: number; rule: string }[]>`
    with probe as (select os.norm_org_name(${p.name ?? null}) as nn)
    select id::text, score, rule from (
      select id, 100 as score, 'company_number' as rule from os.organizations
        where venture_id = ${ventureId} and ${p.companyNumber ?? null}::text is not null and company_number = ${p.companyNumber ?? null}
      union all
      select coalesce(cp.organization_id, pe.organization_id), 95, 'email'
        from os.contact_points cp left join os.people pe on pe.id = cp.person_id
        where cp.venture_id = ${ventureId} and cp.kind = 'email' and cp.value_norm = any(${emails}::text[])
      union all
      select id, 90, 'domain' from os.organizations
        where venture_id = ${ventureId} and ${domain}::text is not null and domain = ${domain}
      union all
      select id, 85, 'phone' from os.organizations
        where venture_id = ${ventureId} and ${p.phone ?? null}::text is not null and phone_e164 = ${p.phone ?? null}
      union all
      select coalesce(cp.organization_id, pe.organization_id), 85, 'phone'
        from os.contact_points cp left join os.people pe on pe.id = cp.person_id
        where cp.venture_id = ${ventureId} and cp.kind = 'phone' and ${p.phone ?? null}::text is not null
          and cp.value_norm = ${p.phone ?? null}
      union all
      select o.id, 70, 'postcode_and_name' from os.organizations o, probe
        where o.venture_id = ${ventureId} and ${p.postcode ?? null}::text is not null and o.postcode = ${p.postcode ?? null}
          and probe.nn is not null and similarity(o.name_norm, probe.nn) >= 0.6
      union all
      select o.id, 50, 'town_and_name' from os.organizations o, probe
        where o.venture_id = ${ventureId} and ${p.town ?? null}::text is not null and probe.nn is not null
          and o.name_norm % probe.nn and lower(o.town) = lower(${p.town ?? null})
          and similarity(o.name_norm, probe.nn) >= 0.8
    ) m
    where id is not null and (${excludeId ?? null}::uuid is null or id <> ${excludeId ?? null}::uuid)`;
  return best(sql, rows, "organization");
}

export type PersonProbe = { name?: string | null; emails?: string[]; phones?: string[]; organizationId?: string | null };

export async function findPersonMatches(sql: Db, ventureId: string, p: PersonProbe, excludeId?: string): Promise<Match[]> {
  const rows = await sql<{ id: string; score: number; rule: string }[]>`
    with probe as (select os.norm_person_name(${p.name ?? null}) as nn)
    select id::text, score, rule from (
      select person_id as id, 95 as score, 'email' as rule from os.contact_points
        where venture_id = ${ventureId} and kind = 'email' and value_norm = any(${p.emails ?? []}::text[])
      union all
      select person_id, 85, 'phone' from os.contact_points
        where venture_id = ${ventureId} and kind = 'phone' and value_norm = any(${p.phones ?? []}::text[])
      union all
      select pe.id, 70, 'organization_and_name' from os.people pe, probe
        where pe.venture_id = ${ventureId} and ${p.organizationId ?? null}::uuid is not null
          and pe.organization_id = ${p.organizationId ?? null}::uuid and probe.nn is not null
          and similarity(pe.name_norm, probe.nn) >= 0.8
      union all
      select pe.id, 50, 'same_name' from os.people pe, probe
        where pe.venture_id = ${ventureId} and probe.nn is not null and pe.name_norm = probe.nn
          and position(' ' in probe.nn) > 0
          and pe.organization_id is distinct from ${p.organizationId ?? null}::uuid
    ) m
    where id is not null and (${excludeId ?? null}::uuid is null or id <> ${excludeId ?? null}::uuid)`;
  return best(sql, rows, "person");
}

async function best(sql: Db, rows: { id: string; score: number; rule: string }[], entity: "organization" | "person"): Promise<Match[]> {
  const top = new Map<string, { score: number; rule: string }>();
  for (const r of rows) {
    const cur = top.get(r.id);
    if (!cur || r.score > cur.score) top.set(r.id, { score: r.score, rule: r.rule });
  }
  if (top.size === 0) return [];
  const ids = [...top.keys()];
  const names = entity === "organization"
    ? await sql<{ id: string; name: string }[]>`select id::text, name from os.organizations where id = any(${ids}::uuid[])`
    : await sql<{ id: string; name: string }[]>`select id::text, full_name as name from os.people where id = any(${ids}::uuid[])`;
  const nameOf = new Map(names.map((n) => [n.id, n.name]));
  return ids
    .map((id) => ({ id, ...top.get(id)!, name: nameOf.get(id) ?? "" }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

/** Records pairs in the review band. A pair already decided (merged or dismissed) is not reopened. */
export async function recordCandidates(
  sql: Db, ventureId: string, entity: "organization" | "person", id: string, matches: Match[],
): Promise<number> {
  let n = 0;
  for (const m of matches) {
    if (m.score < REVIEW_FROM || m.score >= 100) continue;
    const [a, b] = id < m.id ? [id, m.id] : [m.id, id];
    const r = await sql`
      insert into os.duplicate_candidates (venture_id, entity, a_id, b_id, score, rule)
      values (${ventureId}, ${entity}, ${a}, ${b}, ${m.score}, ${m.rule})
      on conflict (entity, a_id, b_id) do update set score = greatest(os.duplicate_candidates.score, excluded.score)
        where os.duplicate_candidates.status = 'open'`;
    n += r.count;
  }
  return n;
}

export type CandidateRow = {
  id: string; entity: "organization" | "person"; score: number; rule: string; created_at: Date;
  a_id: string; a_name: string; a_detail: string | null; b_id: string; b_name: string; b_detail: string | null;
};

export async function openCandidates(sql: Db, ctx: Ctx, limit = 100): Promise<CandidateRow[]> {
  need(ctx, "crm.view");
  return sql<CandidateRow[]>`
    select c.id::text, c.entity, c.score, c.rule, c.created_at, c.a_id::text, c.b_id::text,
      coalesce(oa.name, pa.full_name) as a_name, coalesce(oa.domain, oa.postcode, pa.role_title) as a_detail,
      coalesce(ob.name, pb.full_name) as b_name, coalesce(ob.domain, ob.postcode, pb.role_title) as b_detail
    from os.duplicate_candidates c
    left join os.organizations oa on c.entity = 'organization' and oa.id = c.a_id
    left join os.organizations ob on c.entity = 'organization' and ob.id = c.b_id
    left join os.people pa on c.entity = 'person' and pa.id = c.a_id
    left join os.people pb on c.entity = 'person' and pb.id = c.b_id
    where c.venture_id = ${ctx.ventureId} and c.status = 'open'
      and coalesce(oa.id, pa.id) is not null and coalesce(ob.id, pb.id) is not null
    order by c.score desc, c.created_at
    limit ${limit}`;
}

export async function dismissCandidate(sql: Db, ctx: Ctx, id: string): Promise<void> {
  need(ctx, "crm.merge");
  const r = await sql`
    update os.duplicate_candidates set status = 'dismissed', decided_by = ${actorLabel(ctx.actor)}, decided_at = now()
    where id = ${id} and venture_id = ${ctx.ventureId} and status = 'open'`;
  if (r.count === 0) throw new NotFound("Duplicate pair");
  await recordAudit(sql, { actorType: ctx.actor.type, actorId: ctx.actor.id, ventureId: ctx.ventureId,
    action: "crm.duplicate_dismissed", entityType: "duplicate_candidate", entityId: id });
}

/**
 * The nightly sweep: re-checks records changed in the last `sinceHours` against everything, so pairs that only became
 * similar after an edit (or arrived through different routes) still reach the review queue.
 */
export async function scanRecentForDuplicates(sql: Db, ventureId: string, sinceHours = 26): Promise<number> {
  let found = 0;
  const orgs = await sql<{ id: string; name: string; company_number: string | null; domain: string | null;
    phone_e164: string | null; postcode: string | null; town: string | null }[]>`
    select id::text, name, company_number, domain, phone_e164, postcode, town from os.organizations
    where venture_id = ${ventureId} and updated_at > now() - make_interval(hours => ${sinceHours})`;
  for (const o of orgs) {
    const matches = await findOrganizationMatches(sql, ventureId, {
      name: o.name, companyNumber: o.company_number, domain: o.domain, phone: o.phone_e164, postcode: o.postcode, town: o.town,
    }, o.id);
    found += await recordCandidates(sql, ventureId, "organization", o.id, matches.filter((m) => m.score < 100));
  }
  const people = await sql<{ id: string; full_name: string; organization_id: string | null; emails: string[]; phones: string[] }[]>`
    select p.id::text, p.full_name, p.organization_id::text,
      coalesce(array_agg(cp.value_norm) filter (where cp.kind = 'email'), '{}') as emails,
      coalesce(array_agg(cp.value_norm) filter (where cp.kind = 'phone'), '{}') as phones
    from os.people p left join os.contact_points cp on cp.person_id = p.id
    where p.venture_id = ${ventureId} and p.updated_at > now() - make_interval(hours => ${sinceHours})
    group by p.id`;
  for (const p of people) {
    const matches = await findPersonMatches(sql, ventureId, {
      name: p.full_name, organizationId: p.organization_id, emails: p.emails, phones: p.phones,
    }, p.id);
    found += await recordCandidates(sql, ventureId, "person", p.id, matches);
  }
  return found;
}
