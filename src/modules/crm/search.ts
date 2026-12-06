import type { Db } from "@/lib/db";
import { need, type Ctx } from "./context";
import { normaliseDomain, normalisePhone } from "./domain/normalise";

export type SearchHit = {
  kind: "organization" | "person" | "deal"; id: string; title: string; subtitle: string | null; matched: string; rank: number;
};

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * One search box for everything: a partial name, a website or domain, an email, a postcode (or its first half) or a
 * phone number. Each kind of query uses an index, so results stay fast at tens of thousands of records.
 */
export async function search(sql: Db, ctx: Ctx, raw: string, limit = 25): Promise<SearchHit[]> {
  need(ctx, "crm.view");
  const q = raw.trim().replace(/\s+/g, " ").slice(0, 100);
  if (q.length < 2) return [];
  const v = ctx.ventureId;
  const parts: Promise<SearchHit[]>[] = [];
  const like = `%${escapeLike(q.toLowerCase())}%`;

  const phone = /^[+0-9][0-9 ()-]{5,}$/.test(q) ? normalisePhone(q) : null;
  if (phone) {
    parts.push(sql<SearchHit[]>`
      select 'person' as kind, p.id::text, p.full_name as title, o.name as subtitle, cp.value as matched, 0 as rank
      from os.contact_points cp join os.people p on p.id = cp.person_id left join os.organizations o on o.id = p.organization_id
      where cp.venture_id = ${v} and cp.kind = 'phone' and cp.value_norm = ${phone}
      union all
      select 'organization', o.id::text, o.name, o.town, o.phone_e164, 0 from os.organizations o
      where o.venture_id = ${v} and o.phone_e164 = ${phone}
      union all
      select 'organization', o.id::text, o.name, o.town, cp.value, 0
      from os.contact_points cp join os.organizations o on o.id = cp.organization_id
      where cp.venture_id = ${v} and cp.kind = 'phone' and cp.value_norm = ${phone}`);
  }

  if (q.includes("@")) {
    parts.push(sql<SearchHit[]>`
      select 'person' as kind, p.id::text, p.full_name as title, o.name as subtitle, cp.value as matched,
        case when cp.value_norm = ${q.toLowerCase()} then 0 else 1 end as rank
      from os.contact_points cp join os.people p on p.id = cp.person_id left join os.organizations o on o.id = p.organization_id
      where cp.venture_id = ${v} and cp.kind = 'email' and cp.value_norm like ${`${escapeLike(q.toLowerCase())}%`}
      limit ${limit}`);
  }

  const domain = !q.includes(" ") && q.includes(".") && !q.includes("@") ? normaliseDomain(q) : null;
  if (domain) {
    parts.push(sql<SearchHit[]>`
      select 'organization' as kind, id::text, name as title, town as subtitle, domain as matched,
        case when domain = ${domain} then 0 else 1 end as rank
      from os.organizations where venture_id = ${v} and domain like ${`${escapeLike(domain)}%`}
      limit ${limit}`);
  }

  const pc = q.toUpperCase().replace(/\s+/g, "");
  if (/^[A-Z]{1,2}[0-9][A-Z0-9]?([0-9][A-Z]{0,2})?$/.test(pc)) {
    const prefix = pc.length > 4 ? `${pc.slice(0, -3)} ${pc.slice(-3)}` : pc;
    parts.push(sql<SearchHit[]>`
      select 'organization' as kind, id::text, name as title, town as subtitle, postcode as matched,
        case when postcode = ${prefix} then 0 else 2 end as rank
      from os.organizations
      where venture_id = ${v} and (postcode = ${prefix} or postcode like ${`${prefix}${prefix.includes(" ") ? "" : " "}%`})
      limit ${limit}`);
  }

  // Names, compared in the same normalised form the indexes hold. The trigram indexes serve "contains" searches.
  const [{ on, pn }] = await sql<{ on: string | null; pn: string | null }[]>`
    select os.norm_org_name(${q}) as on, os.norm_person_name(${q}) as pn`;
  if (on) {
    parts.push(sql<SearchHit[]>`
      select 'organization' as kind, id::text, name as title, coalesce(domain, town) as subtitle, name as matched,
        case when name_norm = ${on} then 1 when name_norm like ${`${escapeLike(on)}%`} then 2 else 3 end as rank
      from os.organizations
      where venture_id = ${v} and name_norm like ${`%${escapeLike(on)}%`}
      order by rank, name limit ${limit}`);
  }
  if (pn) {
    parts.push(sql<SearchHit[]>`
      select 'person' as kind, p.id::text, p.full_name as title, o.name as subtitle, p.full_name as matched,
        case when p.name_norm = ${pn} then 1 when p.name_norm like ${`${escapeLike(pn)}%`} then 2 else 3 end as rank
      from os.people p left join os.organizations o on o.id = p.organization_id
      where p.venture_id = ${v} and p.name_norm like ${`%${escapeLike(pn)}%`}
      order by rank, p.full_name limit ${limit}`);
  }
  parts.push(sql<SearchHit[]>`
    select 'deal' as kind, d.id::text, d.title, s.name as subtitle, d.title as matched, 4 as rank
    from os.deals d join os.pipeline_stages s on s.id = d.stage_id
    where d.venture_id = ${v} and lower(d.title) like ${like}
    order by d.opened_at desc limit 10`);

  const seen = new Set<string>();
  return (await Promise.all(parts)).flat()
    .sort((a, b) => a.rank - b.rank || a.title.localeCompare(b.title))
    .filter((h) => {
      const key = `${h.kind}:${h.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
}
