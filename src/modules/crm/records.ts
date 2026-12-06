import type { Db } from "@/lib/db";
import { recordAudit } from "@/modules/platform";
import { actorLabel, InvalidInput, need, NotFound, type Ctx } from "./context";
import { applyCustom, customFieldDefs, validateCustom } from "./custom-fields";
import {
  isRoleAddress, normaliseCompanyNumber, normaliseDomain, normaliseEmail, normalisePhone, normalisePostcode, websiteUrl,
} from "./domain/normalise";
import { BLOCK_AT, findOrganizationMatches, findPersonMatches, recordCandidates, type Match } from "./duplicates";
import { addActivity } from "./timeline";

export const ORG_LIFECYCLES = ["prospect", "lead", "qualified", "opportunity", "customer", "former_customer", "disqualified"] as const;
export const PERSON_LIFECYCLES = ["prospect", "lead", "qualified", "customer", "former_customer", "disqualified"] as const;
export const LEGAL_FORMS = ["ltd", "plc", "llp", "lp", "scottish_partnership", "partnership", "sole_trader", "charity",
  "public_body", "other", "unknown"] as const;
export type OrgLifecycle = (typeof ORG_LIFECYCLES)[number];
export type PersonLifecycle = (typeof PERSON_LIFECYCLES)[number];
export type LegalForm = (typeof LEGAL_FORMS)[number];

export type OrgInput = {
  name: string;
  legalName?: string | null;
  companyNumber?: string | null;
  legalForm?: LegalForm | null;
  website?: string | null;
  phone?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  town?: string | null;
  postcode?: string | null;
  category?: string | null;
  lifecycle?: OrgLifecycle;
  ownerUserId?: string | null;
  custom?: Record<string, unknown>;
  source: string;
  sourceRef?: string | null;
};

type OrgValues = {
  name: string; legal_name: string | null; company_number: string | null; legal_form: LegalForm; website: string | null;
  domain: string | null; phone_e164: string | null; address_line1: string | null; address_line2: string | null;
  town: string | null; postcode: string | null; category: string | null;
};

const clean = (v: string | null | undefined, max = 300) => {
  const s = (v ?? "").trim().replace(/\s+/g, " ");
  return s ? s.slice(0, max) : null;
};

/**
 * Normalises organisation fields. In strict mode (a person typing) anything unreadable is an error; otherwise (imports,
 * ingest) the unreadable value is dropped and reported in `problems`.
 */
export function prepareOrganization(input: Partial<OrgInput>, strict: boolean): { values: Partial<OrgValues>; problems: string[] } {
  const problems: string[] = [];
  const values: Partial<OrgValues> = {};
  const bad = (field: string, message: string) => {
    if (strict) throw new InvalidInput(message, field);
    problems.push(message);
  };
  if (input.name !== undefined) {
    const name = clean(input.name, 200);
    if (!name) throw new InvalidInput("An organisation needs a name.", "name");
    values.name = name;
  }
  if (input.legalName !== undefined) values.legal_name = clean(input.legalName, 200);
  if (input.companyNumber !== undefined) {
    values.company_number = null;
    if (clean(input.companyNumber)) {
      const n = normaliseCompanyNumber(input.companyNumber);
      if (n) values.company_number = n;
      else bad("companyNumber", `"${input.companyNumber}" is not a Companies House number.`);
    }
  }
  if (input.legalForm !== undefined) {
    if (input.legalForm && !(LEGAL_FORMS as readonly string[]).includes(input.legalForm)) bad("legalForm", "Unknown legal form.");
    else values.legal_form = input.legalForm ?? "unknown";
  }
  if (input.website !== undefined) {
    values.website = null;
    values.domain = null;
    if (clean(input.website)) {
      const d = normaliseDomain(input.website);
      if (d) { values.domain = d; values.website = websiteUrl(input.website); }
      else bad("website", `"${input.website}" is not a web address.`);
    }
  }
  if (input.phone !== undefined) {
    values.phone_e164 = null;
    if (clean(input.phone)) {
      const p = normalisePhone(input.phone);
      if (p) values.phone_e164 = p;
      else bad("phone", `"${input.phone}" is not a phone number (UK numbers, or + and the country code).`);
    }
  }
  if (input.addressLine1 !== undefined) values.address_line1 = clean(input.addressLine1);
  if (input.addressLine2 !== undefined) values.address_line2 = clean(input.addressLine2);
  if (input.town !== undefined) values.town = clean(input.town, 100);
  if (input.postcode !== undefined) {
    values.postcode = null;
    if (clean(input.postcode)) {
      const pc = normalisePostcode(input.postcode);
      if (pc) values.postcode = pc;
      else bad("postcode", `"${input.postcode}" is not a UK postcode.`);
    }
  }
  if (input.category !== undefined) values.category = clean(input.category, 100);
  return { values, problems };
}

export type CreateResult =
  | { status: "created"; id: string; possibleDuplicates: Match[]; problems: string[] }
  | { status: "existing"; id: string; match: Match; problems: string[] };

async function assertMember(sql: Db, ventureId: string, userId: string | null | undefined): Promise<void> {
  if (!userId) return;
  const [m] = await sql`select 1 from os.memberships where venture_id = ${ventureId} and user_id = ${userId}`;
  if (!m) throw new InvalidInput("That person is not a member of this venture.", "owner");
}

export async function createOrganization(
  sql: Db, ctx: Ctx, input: OrgInput, opts: { strict?: boolean; emails?: string[] } = {},
): Promise<CreateResult> {
  need(ctx, "crm.edit");
  const { values: v, problems } = prepareOrganization(input, opts.strict ?? true);
  const lifecycle = input.lifecycle ?? "prospect";
  if (!(ORG_LIFECYCLES as readonly string[]).includes(lifecycle)) throw new InvalidInput("Unknown lifecycle stage.", "lifecycle");
  await assertMember(sql, ctx.ventureId, input.ownerUserId);
  const custom = input.custom && Object.keys(input.custom).length
    ? applyCustom({}, validateCustom(await customFieldDefs(sql, ctx.ventureId, "organization"), input.custom)) : {};

  const probe = {
    name: v.name, companyNumber: v.company_number, domain: v.domain, phone: v.phone_e164, postcode: v.postcode,
    town: v.town, emails: opts.emails ?? [],
  };
  const matches = await findOrganizationMatches(sql, ctx.ventureId, probe);
  if (matches[0] && matches[0].score >= BLOCK_AT) return { status: "existing", id: matches[0].id, match: matches[0], problems };

  let id: string;
  try {
    [{ id }] = await sql<{ id: string }[]>`
      insert into os.organizations (venture_id, name, legal_name, company_number, legal_form, website, domain, phone_e164,
        address_line1, address_line2, town, postcode, category, lifecycle, owner_user_id, source, source_ref, custom)
      values (${ctx.ventureId}, ${v.name!}, ${v.legal_name ?? null}, ${v.company_number ?? null}, ${v.legal_form ?? "unknown"},
        ${v.website ?? null}, ${v.domain ?? null}, ${v.phone_e164 ?? null}, ${v.address_line1 ?? null},
        ${v.address_line2 ?? null}, ${v.town ?? null}, ${v.postcode ?? null}, ${v.category ?? null}, ${lifecycle},
        ${input.ownerUserId ?? null}, ${input.source}, ${input.sourceRef ?? null}, ${sql.json(custom as never)})
      returning id::text`;
  } catch (err) {
    // Another request created the same company number or domain a moment ago: return that one.
    if ((err as { code?: string }).code === "23505") {
      const again = await findOrganizationMatches(sql, ctx.ventureId, probe);
      if (again[0] && again[0].score >= BLOCK_AT) return { status: "existing", id: again[0].id, match: again[0], problems };
    }
    throw err;
  }
  await addActivity(sql, ctx.ventureId, ctx.actor, {
    type: "record_created", organizationId: id, summary: `Organisation added (${input.source.replace(/_/g, " ")})`,
    data: { source: input.source, source_ref: input.sourceRef ?? null },
  });
  await recordCandidates(sql, ctx.ventureId, "organization", id, matches);
  return { status: "created", id, possibleDuplicates: matches, problems };
}

export async function updateOrganization(
  sql: Db, ctx: Ctx, id: string, patch: Partial<Omit<OrgInput, "source" | "sourceRef">>,
): Promise<{ possibleDuplicates: Match[] }> {
  need(ctx, "crm.edit");
  const [current] = await sql<{ id: string; lifecycle: string; custom: Record<string, unknown> }[]>`
    select id::text, lifecycle, custom from os.organizations where id = ${id} and venture_id = ${ctx.ventureId} for update`;
  if (!current) throw new NotFound("Organisation");
  const { values: v } = prepareOrganization(patch, true);
  const sets: Record<string, unknown> = { ...v };
  if (patch.lifecycle !== undefined) {
    if (!(ORG_LIFECYCLES as readonly string[]).includes(patch.lifecycle)) throw new InvalidInput("Unknown lifecycle stage.", "lifecycle");
    sets.lifecycle = patch.lifecycle;
  }
  if (patch.ownerUserId !== undefined) {
    await assertMember(sql, ctx.ventureId, patch.ownerUserId);
    sets.owner_user_id = patch.ownerUserId;
  }
  if (patch.custom) {
    sets.custom = sql.json(applyCustom(current.custom,
      validateCustom(await customFieldDefs(sql, ctx.ventureId, "organization"), patch.custom)) as never);
  }
  if (Object.keys(sets).length === 0) return { possibleDuplicates: [] };

  if (v.company_number || v.domain) {
    const clash = await findOrganizationMatches(sql, ctx.ventureId, { companyNumber: v.company_number, domain: v.domain }, id);
    const hard = clash.find((m) => m.rule === "company_number" || m.rule === "domain");
    if (hard) throw new InvalidInput(`${hard.name} already has this ${hard.rule === "domain" ? "website" : "company number"}. Merge the two instead.`,
      hard.rule === "domain" ? "website" : "companyNumber");
  }
  await sql`update os.organizations set ${sql(sets as Record<string, never>)} where id = ${id}`;

  if (sets.lifecycle && sets.lifecycle !== current.lifecycle) {
    await addActivity(sql, ctx.ventureId, ctx.actor, { type: "lifecycle_changed", organizationId: id,
      summary: `Lifecycle: ${current.lifecycle.replace(/_/g, " ")} → ${String(sets.lifecycle).replace(/_/g, " ")}`,
      data: { from: current.lifecycle, to: sets.lifecycle } });
  }
  if (patch.ownerUserId !== undefined) {
    await addActivity(sql, ctx.ventureId, ctx.actor, { type: "owner_changed", organizationId: id,
      summary: patch.ownerUserId ? "Owner changed" : "Owner removed", data: { owner_user_id: patch.ownerUserId } });
  }
  const [o] = await sql<{ name: string; company_number: string | null; domain: string | null; phone_e164: string | null;
    postcode: string | null; town: string | null }[]>`
    select name, company_number, domain, phone_e164, postcode, town from os.organizations where id = ${id}`;
  const matches = await findOrganizationMatches(sql, ctx.ventureId, {
    name: o.name, companyNumber: o.company_number, domain: o.domain, phone: o.phone_e164, postcode: o.postcode, town: o.town,
  }, id);
  await recordCandidates(sql, ctx.ventureId, "organization", id, matches);
  return { possibleDuplicates: matches };
}

// ───────────────────────────── People and contact points ─────────────────────────────

export type PersonInput = {
  fullName: string;
  roleTitle?: string | null;
  organizationId?: string | null;
  emails?: string[];
  phones?: string[];
  lifecycle?: PersonLifecycle;
  ownerUserId?: string | null;
  custom?: Record<string, unknown>;
  source: string;
  sourceRef?: string | null;
};

function prepareContacts(emails: string[] = [], phones: string[] = [], strict: boolean) {
  const problems: string[] = [];
  const e: { value: string; norm: string }[] = [];
  const p: { value: string; norm: string }[] = [];
  for (const raw of emails.map((x) => x.trim()).filter(Boolean)) {
    const norm = normaliseEmail(raw);
    if (!norm) {
      if (strict) throw new InvalidInput(`"${raw}" is not an email address.`, "email");
      problems.push(`"${raw}" is not an email address.`);
    } else if (!e.some((x) => x.norm === norm)) e.push({ value: raw, norm });
  }
  for (const raw of phones.map((x) => x.trim()).filter(Boolean)) {
    const norm = normalisePhone(raw);
    if (!norm) {
      if (strict) throw new InvalidInput(`"${raw}" is not a phone number (UK numbers, or + and the country code).`, "phone");
      problems.push(`"${raw}" is not a phone number.`);
    } else if (!p.some((x) => x.norm === norm)) p.push({ value: raw, norm });
  }
  return { emails: e, phones: p, problems };
}

export async function createPerson(sql: Db, ctx: Ctx, input: PersonInput, opts: { strict?: boolean } = {}): Promise<CreateResult> {
  need(ctx, "crm.edit");
  const strict = opts.strict ?? true;
  const fullName = clean(input.fullName, 200);
  if (!fullName) throw new InvalidInput("A person needs a name.", "fullName");
  const lifecycle = input.lifecycle ?? "lead";
  if (!(PERSON_LIFECYCLES as readonly string[]).includes(lifecycle)) throw new InvalidInput("Unknown lifecycle stage.", "lifecycle");
  const contacts = prepareContacts(input.emails, input.phones, strict);
  if (input.organizationId) {
    const [o] = await sql`select 1 from os.organizations where id = ${input.organizationId} and venture_id = ${ctx.ventureId}`;
    if (!o) throw new NotFound("Organisation");
  }
  await assertMember(sql, ctx.ventureId, input.ownerUserId);
  const custom = input.custom && Object.keys(input.custom).length
    ? applyCustom({}, validateCustom(await customFieldDefs(sql, ctx.ventureId, "person"), input.custom)) : {};

  const matches = await findPersonMatches(sql, ctx.ventureId, {
    name: fullName, emails: contacts.emails.map((x) => x.norm), phones: contacts.phones.map((x) => x.norm),
    organizationId: input.organizationId,
  });
  if (matches[0] && matches[0].score >= BLOCK_AT) {
    return { status: "existing", id: matches[0].id, match: matches[0], problems: contacts.problems };
  }

  const [{ id }] = await sql<{ id: string }[]>`
    insert into os.people (venture_id, organization_id, full_name, role_title, lifecycle, owner_user_id, source, source_ref, custom)
    values (${ctx.ventureId}, ${input.organizationId ?? null}, ${fullName}, ${clean(input.roleTitle, 120)}, ${lifecycle},
      ${input.ownerUserId ?? null}, ${input.source}, ${input.sourceRef ?? null}, ${sql.json(custom as never)})
    returning id::text`;
  const problems = [...contacts.problems];
  let first = true;
  for (const [kind, list] of [["email", contacts.emails], ["phone", contacts.phones]] as const) {
    for (const c of list) {
      const r = await sql`
        insert into os.contact_points (venture_id, person_id, kind, value, value_norm, is_role_address, is_primary, source, source_ref)
        values (${ctx.ventureId}, ${id}, ${kind}, ${c.value}, ${c.norm}, ${kind === "email" && isRoleAddress(c.norm)},
          ${first}, ${input.source}, ${input.sourceRef ?? null})
        on conflict (venture_id, kind, value_norm) do nothing`;
      if (r.count === 0) problems.push(`${c.value} already belongs to someone else, so it was not added.`);
      first = false;
    }
  }
  await addActivity(sql, ctx.ventureId, ctx.actor, {
    type: "record_created", personId: id, organizationId: input.organizationId ?? null,
    summary: `${fullName} added (${input.source.replace(/_/g, " ")})`, data: { source: input.source, source_ref: input.sourceRef ?? null },
  });
  await recordCandidates(sql, ctx.ventureId, "person", id, matches);
  return { status: "created", id, possibleDuplicates: matches, problems };
}

export async function updatePerson(
  sql: Db, ctx: Ctx, id: string,
  patch: { fullName?: string; roleTitle?: string | null; organizationId?: string | null; lifecycle?: PersonLifecycle;
    ownerUserId?: string | null; custom?: Record<string, unknown> },
): Promise<void> {
  need(ctx, "crm.edit");
  const [current] = await sql<{ lifecycle: string; organization_id: string | null; custom: Record<string, unknown> }[]>`
    select lifecycle, organization_id::text, custom from os.people where id = ${id} and venture_id = ${ctx.ventureId} for update`;
  if (!current) throw new NotFound("Person");
  const sets: Record<string, unknown> = {};
  if (patch.fullName !== undefined) {
    const n = clean(patch.fullName, 200);
    if (!n) throw new InvalidInput("A person needs a name.", "fullName");
    sets.full_name = n;
  }
  if (patch.roleTitle !== undefined) sets.role_title = clean(patch.roleTitle, 120);
  if (patch.organizationId !== undefined) {
    if (patch.organizationId) {
      const [o] = await sql`select 1 from os.organizations where id = ${patch.organizationId} and venture_id = ${ctx.ventureId}`;
      if (!o) throw new NotFound("Organisation");
    }
    sets.organization_id = patch.organizationId;
  }
  if (patch.lifecycle !== undefined) {
    if (!(PERSON_LIFECYCLES as readonly string[]).includes(patch.lifecycle)) throw new InvalidInput("Unknown lifecycle stage.", "lifecycle");
    sets.lifecycle = patch.lifecycle;
  }
  if (patch.ownerUserId !== undefined) {
    await assertMember(sql, ctx.ventureId, patch.ownerUserId);
    sets.owner_user_id = patch.ownerUserId;
  }
  if (patch.custom) {
    sets.custom = sql.json(applyCustom(current.custom,
      validateCustom(await customFieldDefs(sql, ctx.ventureId, "person"), patch.custom)) as never);
  }
  if (Object.keys(sets).length === 0) return;
  await sql`update os.people set ${sql(sets as Record<string, never>)} where id = ${id}`;
  if (sets.lifecycle && sets.lifecycle !== current.lifecycle) {
    await addActivity(sql, ctx.ventureId, ctx.actor, { type: "lifecycle_changed", personId: id,
      summary: `Lifecycle: ${current.lifecycle.replace(/_/g, " ")} → ${String(sets.lifecycle).replace(/_/g, " ")}`,
      data: { from: current.lifecycle, to: sets.lifecycle } });
  }
  if (sets.organization_id !== undefined && sets.organization_id !== current.organization_id) {
    await addActivity(sql, ctx.ventureId, ctx.actor, { type: "organization_changed", personId: id,
      organizationId: (sets.organization_id as string | null) ?? current.organization_id,
      summary: sets.organization_id ? "Linked to an organisation" : "Unlinked from the organisation",
      data: { from: current.organization_id, to: sets.organization_id } });
  }
}

export async function addContactPoint(
  sql: Db, ctx: Ctx, owner: { personId?: string; organizationId?: string }, kind: "email" | "phone", value: string,
): Promise<string> {
  need(ctx, "crm.edit");
  const norm = kind === "email" ? normaliseEmail(value) : normalisePhone(value);
  if (!norm) throw new InvalidInput(kind === "email" ? `"${value}" is not an email address.` : `"${value}" is not a phone number.`, kind);
  const table = owner.personId ? sql`os.people` : sql`os.organizations`;
  const [exists] = await sql`select 1 from ${table} where id = ${owner.personId ?? owner.organizationId!} and venture_id = ${ctx.ventureId}`;
  if (!exists) throw new NotFound(owner.personId ? "Person" : "Organisation");
  const [taken] = await sql<{ name: string }[]>`
    select coalesce(p.full_name, o.name) as name from os.contact_points cp
    left join os.people p on p.id = cp.person_id left join os.organizations o on o.id = cp.organization_id
    where cp.venture_id = ${ctx.ventureId} and cp.kind = ${kind} and cp.value_norm = ${norm}`;
  if (taken) throw new InvalidInput(`${value.trim()} already belongs to ${taken.name}. If they are the same, merge them.`, kind);
  const [{ id }] = await sql<{ id: string }[]>`
    insert into os.contact_points (venture_id, person_id, organization_id, kind, value, value_norm, is_role_address, source)
    values (${ctx.ventureId}, ${owner.personId ?? null}, ${owner.organizationId ?? null}, ${kind}, ${value.trim()}, ${norm},
      ${kind === "email" && isRoleAddress(norm)}, 'manual')
    returning id::text`;
  await addActivity(sql, ctx.ventureId, ctx.actor, { type: "contact_added", personId: owner.personId ?? null,
    organizationId: owner.organizationId ?? null, summary: `${kind === "email" ? "Email" : "Phone"} added: ${value.trim()}` });
  return id;
}

export async function removeContactPoint(sql: Db, ctx: Ctx, id: string): Promise<void> {
  need(ctx, "crm.edit");
  const [cp] = await sql<{ person_id: string | null; organization_id: string | null; kind: string; value: string }[]>`
    delete from os.contact_points where id = ${id} and venture_id = ${ctx.ventureId}
    returning person_id::text, organization_id::text, kind, value`;
  if (!cp) throw new NotFound("Contact detail");
  await addActivity(sql, ctx.ventureId, ctx.actor, { type: "contact_removed", personId: cp.person_id,
    organizationId: cp.organization_id, summary: `${cp.kind === "email" ? "Email" : "Phone"} removed: ${cp.value}` });
  await recordAudit(sql, { actorType: ctx.actor.type, actorId: ctx.actor.id, ventureId: ctx.ventureId,
    action: "crm.contact_removed", entityType: "contact_point", entityId: id, detail: { by: actorLabel(ctx.actor) } });
}

// ───────────────────────────── Reading ─────────────────────────────

export type OrgRow = {
  id: string; name: string; legal_name: string | null; company_number: string | null; legal_form: string;
  subscriber_type: string; website: string | null; domain: string | null; phone_e164: string | null;
  address_line1: string | null; address_line2: string | null; town: string | null; postcode: string | null;
  category: string | null; lifecycle: string; owner_user_id: string | null; owner_name: string | null; source: string;
  source_ref: string | null; custom: Record<string, unknown>; created_at: Date; updated_at: Date;
};

export type ContactPointRow = { id: string; kind: "email" | "phone"; value: string; value_norm: string; is_role_address: boolean;
  is_primary: boolean; status: string; person_id: string | null; organization_id: string | null };

export type PersonRow = {
  id: string; full_name: string; role_title: string | null; organization_id: string | null; organization_name: string | null;
  lifecycle: string; owner_user_id: string | null; owner_name: string | null; source: string; source_ref: string | null;
  custom: Record<string, unknown>; created_at: Date; updated_at: Date;
};

export async function getOrganization(sql: Db, ctx: Ctx, id: string): Promise<OrgRow> {
  need(ctx, "crm.view");
  const [o] = await sql<OrgRow[]>`
    select o.id::text, o.name, o.legal_name, o.company_number, o.legal_form, o.subscriber_type, o.website, o.domain,
      o.phone_e164, o.address_line1, o.address_line2, o.town, o.postcode, o.category, o.lifecycle,
      o.owner_user_id::text, u.display_name as owner_name, o.source, o.source_ref, o.custom, o.created_at, o.updated_at
    from os.organizations o left join os.users u on u.id = o.owner_user_id
    where o.id = ${id} and o.venture_id = ${ctx.ventureId}`;
  if (!o) throw new NotFound("Organisation");
  return o;
}

export async function getPerson(sql: Db, ctx: Ctx, id: string): Promise<PersonRow> {
  need(ctx, "crm.view");
  const [p] = await sql<PersonRow[]>`
    select p.id::text, p.full_name, p.role_title, p.organization_id::text, o.name as organization_name, p.lifecycle,
      p.owner_user_id::text, u.display_name as owner_name, p.source, p.source_ref, p.custom, p.created_at, p.updated_at
    from os.people p left join os.organizations o on o.id = p.organization_id left join os.users u on u.id = p.owner_user_id
    where p.id = ${id} and p.venture_id = ${ctx.ventureId}`;
  if (!p) throw new NotFound("Person");
  return p;
}

export async function peopleOf(sql: Db, ctx: Ctx, organizationId: string): Promise<PersonRow[]> {
  need(ctx, "crm.view");
  return sql<PersonRow[]>`
    select p.id::text, p.full_name, p.role_title, p.organization_id::text, null::text as organization_name, p.lifecycle,
      p.owner_user_id::text, null::text as owner_name, p.source, p.source_ref, p.custom, p.created_at, p.updated_at
    from os.people p where p.organization_id = ${organizationId} and p.venture_id = ${ctx.ventureId}
    order by p.full_name`;
}

export async function contactPoints(sql: Db, ctx: Ctx, owner: { personIds?: string[]; organizationId?: string }): Promise<ContactPointRow[]> {
  need(ctx, "crm.view");
  return sql<ContactPointRow[]>`
    select id::text, kind, value, value_norm, is_role_address, is_primary, status, person_id::text, organization_id::text
    from os.contact_points
    where venture_id = ${ctx.ventureId}
      and (person_id = any(${owner.personIds ?? []}::uuid[]) or organization_id = ${owner.organizationId ?? null}::uuid)
    order by kind, is_primary desc, created_at`;
}

export type OrgListRow = {
  id: string; name: string; domain: string | null; postcode: string | null; town: string | null; lifecycle: string;
  owner_name: string | null; people: number; open_deals: number; updated_at: Date;
};

export async function listOrganizations(
  sql: Db, ctx: Ctx, f: { lifecycle?: string; ownerUserId?: string | "none"; page?: number; pageSize?: number } = {},
): Promise<{ rows: OrgListRow[]; total: number }> {
  need(ctx, "crm.view");
  const size = Math.min(f.pageSize ?? 50, 200);
  const offset = Math.max((f.page ?? 1) - 1, 0) * size;
  const where = sql`o.venture_id = ${ctx.ventureId}
    and (${f.lifecycle ?? null}::text is null or o.lifecycle = ${f.lifecycle ?? null})
    and (${f.ownerUserId ?? null}::text is null
         or (${f.ownerUserId ?? null} = 'none' and o.owner_user_id is null)
         or o.owner_user_id::text = ${f.ownerUserId ?? null})`;
  const [{ total }] = await sql<{ total: number }[]>`select count(*)::int as total from os.organizations o where ${where}`;
  const rows = await sql<OrgListRow[]>`
    select o.id::text, o.name, o.domain, o.postcode, o.town, o.lifecycle, u.display_name as owner_name,
      (select count(*)::int from os.people p where p.organization_id = o.id) as people,
      (select count(*)::int from os.deals d where d.organization_id = o.id and d.status = 'open') as open_deals,
      o.updated_at
    from os.organizations o left join os.users u on u.id = o.owner_user_id
    where ${where}
    order by o.updated_at desc, o.id
    limit ${size} offset ${offset}`;
  return { rows, total };
}

export async function ventureMembers(sql: Db, ventureId: string): Promise<{ id: string; display_name: string; role: string }[]> {
  return sql`
    select u.id::text, u.display_name, m.role from os.memberships m join os.users u on u.id = m.user_id
    where m.venture_id = ${ventureId} and u.status = 'active' order by u.display_name`;
}
