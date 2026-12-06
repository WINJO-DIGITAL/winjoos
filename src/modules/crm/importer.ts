import type { Db, Pool } from "@/lib/db";
import { enqueue, recordAudit } from "@/modules/platform";
import { actorLabel, InvalidInput, need, NotFound, type Actor, type Ctx } from "./context";
import { customFieldDefs } from "./custom-fields";
import { parseCsv, toCsv, CsvError } from "./domain/csv";
import { guessMapping, IMPORT_FIELD_KEYS, mapRow, type ImportMapping } from "./domain/import-mapping";
import { normaliseEmail } from "./domain/normalise";
import { REVIEW_FROM } from "./duplicates";
import {
  createOrganization, createPerson, ORG_LIFECYCLES, PERSON_LIFECYCLES, prepareOrganization, type CreateResult,
  type OrgLifecycle, type PersonLifecycle, type LegalForm, LEGAL_FORMS,
} from "./records";
import { addActivity } from "./timeline";

/**
 * CSV import in three steps: upload (the file is parsed and stored, nothing is created), map (columns to fields, with
 * a preview of the first rows), and run (a background job creates records in chunks, so a big file survives restarts
 * and time limits). Duplicates at 90 or above are not created again; the report lists them. A finished import can be
 * rolled back: everything it created is removed, except records someone has worked on since.
 */
export const MAX_IMPORT_ROWS = 20_000;
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const CHUNK = 250;

export type ImportRow = {
  id: string; filename: string; status: string; headers: string[]; mapping: ImportMapping; row_count: number;
  created_count: number; duplicate_count: number; possible_duplicate_count: number; error_count: number;
  error: string | null; rollback_report: Record<string, number> | null; created_by: string; created_at: Date;
  committed_at: Date | null; rolled_back_at: Date | null; processed: number;
};

export async function uploadImport(sql: Db, ctx: Ctx, filename: string, text: string): Promise<string> {
  need(ctx, "crm.import");
  if (Buffer.byteLength(text) > MAX_IMPORT_BYTES) throw new InvalidInput("The file is larger than 10 MB. Split it into smaller files.");
  let table;
  try {
    table = parseCsv(text, MAX_IMPORT_ROWS);
  } catch (err) {
    if (err instanceof CsvError) throw new InvalidInput(err.message);
    throw err;
  }
  if (table.rows.length === 0) throw new InvalidInput("The file has column names but no rows.");
  const [{ id }] = await sql<{ id: string }[]>`
    insert into os.imports (venture_id, filename, headers, mapping, row_count, created_by)
    values (${ctx.ventureId}, ${filename.slice(0, 200) || "upload.csv"}, ${table.headers}::text[],
      ${sql.json(guessMapping(table.headers) as never)}, ${table.rows.length}, ${actorLabel(ctx.actor)})
    returning id::text`;
  for (let i = 0; i < table.rows.length; i += 1000) {
    const batch = table.rows.slice(i, i + 1000).map((r, j) => ({ import_id: id, row_no: i + j + 1, data: sql.json(r as never) }));
    await sql`insert into os.import_rows ${sql(batch as never[], "import_id", "row_no", "data")}`;
  }
  await recordAudit(sql, { actorType: ctx.actor.type, actorId: ctx.actor.id, ventureId: ctx.ventureId,
    action: "crm.import_uploaded", entityType: "import", entityId: id, detail: { rows: table.rows.length, filename } });
  return id;
}

export async function getImport(sql: Db, ctx: Ctx, id: string): Promise<ImportRow> {
  need(ctx, "crm.import");
  const [r] = await sql<ImportRow[]>`
    select i.id::text, i.filename, i.status, i.headers, i.mapping, i.row_count, i.created_count, i.duplicate_count,
      i.possible_duplicate_count, i.error_count, i.error, i.rollback_report, i.created_by, i.created_at, i.committed_at,
      i.rolled_back_at, (select count(*)::int from os.import_rows r where r.import_id = i.id and r.outcome is not null) as processed
    from os.imports i where i.id = ${id} and i.venture_id = ${ctx.ventureId}`;
  if (!r) throw new NotFound("Import");
  return r;
}

export async function listImports(sql: Db, ctx: Ctx): Promise<ImportRow[]> {
  need(ctx, "crm.import");
  return sql<ImportRow[]>`
    select i.id::text, i.filename, i.status, i.headers, i.mapping, i.row_count, i.created_count, i.duplicate_count,
      i.possible_duplicate_count, i.error_count, i.error, i.rollback_report, i.created_by, i.created_at, i.committed_at,
      i.rolled_back_at, 0 as processed
    from os.imports i where i.venture_id = ${ctx.ventureId} order by i.created_at desc limit 50`;
}

/** Allowed mapping targets: the built-in fields, plus "custom:organization:<key>" or "custom:person:<key>". */
export async function setImportMapping(sql: Db, ctx: Ctx, id: string, mapping: ImportMapping): Promise<void> {
  need(ctx, "crm.import");
  const imp = await getImport(sql, ctx, id);
  if (imp.status !== "previewed") throw new InvalidInput("This import has already run.");
  const defs = await customFieldDefs(sql, ctx.ventureId);
  const used = new Set<string>();
  const clean: ImportMapping = {};
  for (const [idx, field] of Object.entries(mapping)) {
    if (!field) continue;
    const i = Number(idx);
    if (!Number.isInteger(i) || i < 0 || i >= imp.headers.length) throw new InvalidInput("Unknown column.");
    const ok = (IMPORT_FIELD_KEYS as string[]).includes(field)
      || defs.some((d) => d.entity !== "deal" && field === `custom:${d.entity}:${d.key}`);
    if (!ok) throw new InvalidInput(`Unknown field "${field}".`);
    if (used.has(field)) throw new InvalidInput("Two columns are mapped to the same field.");
    used.add(field);
    clean[String(i)] = field;
  }
  await sql`update os.imports set mapping = ${sql.json(clean as never)} where id = ${id}`;
}

export type PreviewRow = { rowNo: number; fields: Record<string, string>; problems: string[] };

/** The first rows as they would be read with the current mapping, with any values that would be dropped. */
export async function previewImport(sql: Db, ctx: Ctx, id: string, limit = 20): Promise<PreviewRow[]> {
  const imp = await getImport(sql, ctx, id);
  const rows = await sql<{ row_no: number; data: string[] }[]>`
    select row_no, data from os.import_rows where import_id = ${id} order by row_no limit ${limit}`;
  return rows.map((r) => {
    const fields = mapRow(r.data, imp.mapping);
    return { rowNo: r.row_no, fields, problems: rowProblems(fields) };
  });
}

function rowProblems(f: Record<string, string>): string[] {
  const problems: string[] = [];
  if (!f.organization_name && !f.person_name) problems.push("No organisation or person name, so the row will be skipped.");
  if (f.organization_name) {
    problems.push(...prepareOrganization({ name: f.organization_name, companyNumber: f.company_number, website: f.website,
      phone: f.org_phone, postcode: f.postcode }, false).problems);
  }
  if (f.email && !normaliseEmail(f.email)) problems.push(`"${f.email}" is not an email address.`);
  return problems;
}

/** Starts the import. The worker does the work; the page shows progress. */
export async function runImport(sql: Db, ctx: Ctx, id: string): Promise<void> {
  need(ctx, "crm.import");
  const imp = await getImport(sql, ctx, id);
  if (imp.status !== "previewed") throw new InvalidInput("This import has already run.");
  const fields = new Set(Object.values(imp.mapping));
  if (!fields.has("organization_name") && !fields.has("person_name") && !(fields.has("first_name") || fields.has("last_name")))
    throw new InvalidInput("Map at least one column to the organisation name or the person's name.");
  await sql`update os.imports set status = 'committing' where id = ${id}`;
  await enqueue(sql, { queue: "crm.import_process", payload: { import_id: id, venture_id: ctx.ventureId, started_by: actorLabel(ctx.actor) },
    idempotencyKey: `import:${id}:0` });
  await recordAudit(sql, { actorType: ctx.actor.type, actorId: ctx.actor.id, ventureId: ctx.ventureId,
    action: "crm.import_started", entityType: "import", entityId: id, detail: { rows: imp.row_count } });
}

function importActor(importId: string): Actor {
  return { type: "system", id: `import:${importId}` };
}

/**
 * Processes pending rows in chunks until none are left or the time budget runs out. Each chunk is one transaction and
 * each row a savepoint inside it, so a crash loses at most the chunk in hand, and it is simply done again.
 * Returns true when the import is finished.
 */
export async function processImport(pool: Pool, importId: string, budgetMs = 40_000): Promise<boolean> {
  const started = Date.now();
  const [imp] = await pool<{ venture_id: string; mapping: ImportMapping; status: string }[]>`
    select venture_id::text, mapping, status from os.imports where id = ${importId}`;
  if (!imp || imp.status !== "committing") return true;
  const ctx: Ctx = { ventureId: imp.venture_id, actor: importActor(importId) };

  while (Date.now() - started < budgetMs) {
    const done = await pool.begin(async (tx) => {
      const rows = await tx<{ row_no: number; data: string[] }[]>`
        select row_no, data from os.import_rows where import_id = ${importId} and outcome is null
        order by row_no limit ${CHUNK} for update skip locked`;
      if (rows.length === 0) return true;
      for (const r of rows) {
        const mapped = mapRow(r.data, imp.mapping);
        let outcome: { outcome: string; message: string | null; orgId: string | null; personId: string | null; created: Record<string, string> };
        try {
          outcome = await tx.savepoint((sp) => importOne(sp, ctx, importId, r.row_no, mapped));
        } catch (err) {
          outcome = { outcome: "error", message: err instanceof Error ? err.message : String(err), orgId: null, personId: null, created: {} };
        }
        await tx`
          update os.import_rows set outcome = ${outcome.outcome}, message = ${outcome.message?.slice(0, 500) ?? null},
            organization_id = ${outcome.orgId}, person_id = ${outcome.personId}, created_ids = ${tx.json(outcome.created as never)},
            org_name_norm = os.norm_org_name(${mapped.organization_name ?? null})
          where import_id = ${importId} and row_no = ${r.row_no}`;
      }
      return false;
    });
    if (done) {
      await pool.begin(async (tx) => {
        const [c] = await tx<{ created: number; duplicate: number; possible: number; error: number }[]>`
          select count(*) filter (where outcome = 'created')::int as created,
                 count(*) filter (where outcome = 'duplicate')::int as duplicate,
                 count(*) filter (where outcome = 'possible_duplicate')::int as possible,
                 count(*) filter (where outcome = 'error')::int as error
          from os.import_rows where import_id = ${importId}`;
        const r = await tx`
          update os.imports set status = 'committed', committed_at = now(), created_count = ${c.created + c.possible},
            duplicate_count = ${c.duplicate}, possible_duplicate_count = ${c.possible}, error_count = ${c.error}
          where id = ${importId} and status = 'committing'`;
        if (r.count) {
          await recordAudit(tx, { actorType: "system", actorId: `import:${importId}`, ventureId: imp.venture_id,
            action: "crm.import_finished", entityType: "import", entityId: importId, detail: c });
        }
      });
      return true;
    }
  }
  return false;
}

async function importOne(
  sql: Db, ctx: Ctx, importId: string, rowNo: number, f: Record<string, string>,
): Promise<{ outcome: string; message: string | null; orgId: string | null; personId: string | null; created: Record<string, string> }> {
  if (!f.organization_name && !f.person_name) {
    return { outcome: "error", message: "No organisation or person name.", orgId: null, personId: null, created: {} };
  }
  const sourceRef = `${importId}:${rowNo}`;
  const custom = (entity: string) => Object.fromEntries(Object.entries(f)
    .filter(([k]) => k.startsWith(`custom:${entity}:`)).map(([k, v]) => [k.split(":")[2], v]));
  const email = f.email ? normaliseEmail(f.email) : null;
  const problems: string[] = [];
  if (f.email && !email) problems.push(`"${f.email}" is not an email address.`);
  const created: Record<string, string> = {};
  const results: CreateResult[] = [];

  let orgId: string | null = null;
  if (f.organization_name) {
    // Several people from one company usually sit on separate rows: the same name in the same file is one organisation.
    // Compared with the name as written in the earlier row, not the name of the record it matched: a row naming an
    // existing organisation exactly must still go through the duplicate rules, not be attached to it silently.
    const [same] = await sql<{ id: string }[]>`
      select r.organization_id::text as id from os.import_rows r
      where r.import_id = ${importId} and r.row_no < ${rowNo} and r.organization_id is not null
        and r.org_name_norm = os.norm_org_name(${f.organization_name})
      order by r.row_no limit 1`;
    if (same) orgId = same.id;
  }
  if (f.organization_name && !orgId) {
    const lifecycle = f.lifecycle && (ORG_LIFECYCLES as readonly string[]).includes(f.lifecycle.toLowerCase())
      ? (f.lifecycle.toLowerCase() as OrgLifecycle) : "prospect";
    const legalForm = f.legal_form && (LEGAL_FORMS as readonly string[]).includes(f.legal_form.toLowerCase().replace(/ /g, "_"))
      ? (f.legal_form.toLowerCase().replace(/ /g, "_") as LegalForm) : undefined;
    const r = await createOrganization(sql, ctx, {
      name: f.organization_name, companyNumber: f.company_number, legalForm, website: f.website, phone: f.org_phone,
      addressLine1: f.address_line1, town: f.town, postcode: f.postcode, category: f.category, lifecycle,
      custom: custom("organization"), source: "csv_import", sourceRef,
    }, { strict: false, emails: email ? [email] : [] });
    results.push(r);
    problems.push(...r.problems);
    orgId = r.id;
    if (r.status === "created") created.organization_id = r.id;
  }

  let personId: string | null = null;
  if (f.person_name) {
    const lifecycle = f.lifecycle && (PERSON_LIFECYCLES as readonly string[]).includes(f.lifecycle.toLowerCase())
      ? (f.lifecycle.toLowerCase() as PersonLifecycle) : "lead";
    const r = await createPerson(sql, ctx, {
      fullName: f.person_name, roleTitle: f.role_title, organizationId: orgId, emails: email ? [email] : [],
      phones: f.phone ? [f.phone] : [], lifecycle, custom: custom("person"), source: "csv_import", sourceRef,
    }, { strict: false });
    results.push(r);
    problems.push(...r.problems);
    personId = r.id;
    if (r.status === "created") created.person_id = r.id;
  } else if (email && orgId && created.organization_id) {
    // An email with no person: keep it on the organisation (usually info@ or similar).
    const [cp] = await sql<{ id: string }[]>`
      insert into os.contact_points (venture_id, organization_id, kind, value, value_norm, is_role_address, source, source_ref)
      values (${ctx.ventureId}, ${orgId}, 'email', ${f.email}, ${email}, true, 'csv_import', ${sourceRef})
      on conflict (venture_id, kind, value_norm) do nothing returning id::text`;
    if (!cp) problems.push(`${f.email} already belongs to someone else, so it was not added.`);
  }

  if (f.note && (personId || orgId)) {
    await addActivity(sql, ctx.ventureId, ctx.actor, { type: "note", personId, organizationId: orgId, summary: f.note.split("\n")[0].slice(0, 120),
      body: f.note, dedupeKey: `import:${importId}:${rowNo}:note` });
  }

  const anyCreated = Object.keys(created).length > 0;
  const possible = results.some((r) => r.status === "created" && r.possibleDuplicates.some((m) => m.score >= REVIEW_FROM));
  const dupes = results.filter((r) => r.status === "existing").map((r) => r.status === "existing" ? `${r.match.name} (${r.match.rule.replace(/_/g, " ")})` : "");
  const message = [dupes.length ? `Already known: ${dupes.join(", ")}.` : "", ...problems].filter(Boolean).join(" ") || null;
  return {
    outcome: !anyCreated ? "duplicate" : possible ? "possible_duplicate" : "created",
    message, orgId, personId, created,
  };
}

export type ImportReportRow = { row_no: number; outcome: string | null; message: string | null; organization_id: string | null;
  person_id: string | null; organization_name: string | null; person_name: string | null };

export async function importReport(sql: Db, ctx: Ctx, id: string, outcome?: string, limit = 200): Promise<ImportReportRow[]> {
  await getImport(sql, ctx, id);
  return sql<ImportReportRow[]>`
    select r.row_no, r.outcome, r.message, r.organization_id::text, r.person_id::text, o.name as organization_name, p.full_name as person_name
    from os.import_rows r left join os.organizations o on o.id = r.organization_id left join os.people p on p.id = r.person_id
    where r.import_id = ${id} and (${outcome ?? null}::text is null or r.outcome = ${outcome ?? null})
      and r.outcome <> 'created'
    order by r.row_no limit ${limit}`;
}

/**
 * Removes what the import created. A record someone has since worked on (a note, a deal, a task, an appointment,
 * revenue, a merge into it, or anything on its timeline not written by this import) is kept, and counted as kept.
 * Run inside a transaction.
 */
export async function rollbackImport(sql: Db, ctx: Ctx, id: string): Promise<Record<string, number>> {
  need(ctx, "crm.import");
  const [imp] = await sql<{ status: string }[]>`select status from os.imports where id = ${id} and venture_id = ${ctx.ventureId} for update`;
  if (!imp) throw new NotFound("Import");
  if (imp.status !== "committed") throw new InvalidInput("Only a finished import can be rolled back.");
  const actor = `import:${id}`;
  await sql`select set_config('os.timeline_delete', 'on', true)`;

  const people = await sql<{ id: string; keep: boolean }[]>`
    with created as (
      select (created_ids->>'person_id')::uuid as id from os.import_rows where import_id = ${id} and created_ids ? 'person_id'
    )
    select c.id::text, (
      exists (select 1 from os.activities a where a.person_id = c.id and a.actor_id is distinct from ${actor})
      or exists (select 1 from os.deals d where d.person_id = c.id)
      or exists (select 1 from os.tasks t where t.person_id = c.id)
      or exists (select 1 from os.appointments ap where ap.person_id = c.id)
      or exists (select 1 from os.revenue_entries r where r.person_id = c.id)
      or exists (select 1 from os.merges m where m.survivor_id = c.id)
    ) as keep
    from created c join os.people p on p.id = c.id`;
  const removePeople = people.filter((p) => !p.keep).map((p) => p.id);

  const orgs = await sql<{ id: string; keep: boolean }[]>`
    with created as (
      select (created_ids->>'organization_id')::uuid as id from os.import_rows where import_id = ${id} and created_ids ? 'organization_id'
    )
    select c.id::text, (
      exists (select 1 from os.activities a where a.organization_id = c.id and a.actor_id is distinct from ${actor})
      or exists (select 1 from os.people p where p.organization_id = c.id and not (p.id = any(${removePeople}::uuid[])))
      or exists (select 1 from os.deals d where d.organization_id = c.id)
      or exists (select 1 from os.tasks t where t.organization_id = c.id)
      or exists (select 1 from os.appointments ap where ap.organization_id = c.id)
      or exists (select 1 from os.revenue_entries r where r.organization_id = c.id)
      or exists (select 1 from os.merges m where m.survivor_id = c.id)
    ) as keep
    from created c join os.organizations o on o.id = c.id`;
  const removeOrgs = orgs.filter((o) => !o.keep).map((o) => o.id);

  // Everything the import wrote on the timeline goes (including notes it added to records that were already there),
  // except on records it created that are being kept because someone has worked on them since.
  const keptPeople = people.filter((p) => p.keep).map((p) => p.id);
  const keptOrgs = orgs.filter((o) => o.keep).map((o) => o.id);
  const activities = (await sql`
    delete from os.activities where actor_type = 'system' and actor_id = ${actor}
      and not (coalesce(person_id = any(${keptPeople}::uuid[]), false) or coalesce(organization_id = any(${keptOrgs}::uuid[]), false))`).count;
  await sql`delete from os.duplicate_candidates where status = 'open'
    and (a_id = any(${[...removePeople, ...removeOrgs]}::uuid[]) or b_id = any(${[...removePeople, ...removeOrgs]}::uuid[]))`;
  const removedPeople = (await sql`delete from os.people where id = any(${removePeople}::uuid[])`).count;
  const removedOrgs = (await sql`delete from os.organizations where id = any(${removeOrgs}::uuid[])`).count;
  // Contact details the import added to records that were already there are removed too.
  const contacts = (await sql`delete from os.contact_points where source = 'csv_import' and source_ref like ${`${id}:%`}`).count;

  const report = {
    people_removed: removedPeople, organizations_removed: removedOrgs, activities_removed: activities, contacts_removed: contacts,
    people_kept: people.length - removePeople.length, organizations_kept: orgs.length - removeOrgs.length,
  };
  await sql`update os.imports set status = 'rolled_back', rolled_back_at = now(), rollback_report = ${sql.json(report as never)} where id = ${id}`;
  await recordAudit(sql, { actorType: ctx.actor.type, actorId: ctx.actor.id, ventureId: ctx.ventureId,
    action: "crm.import_rolled_back", entityType: "import", entityId: id, detail: report });
  return report;
}

// ───────────────────────────── Export ─────────────────────────────

/**
 * Every organisation and person as one CSV: a row per person (with their organisation's details), plus a row for each
 * organisation that has nobody linked. The export is recorded in the audit log because it is bulk personal data.
 */
export async function exportContactsCsv(sql: Db, ctx: Ctx): Promise<{ csv: string; rows: number }> {
  need(ctx, "crm.export");
  const defs = await customFieldDefs(sql, ctx.ventureId);
  const orgDefs = defs.filter((d) => d.entity === "organization");
  const personDefs = defs.filter((d) => d.entity === "person");
  const rows = await sql<Record<string, unknown>[]>`
    select o.name as organization_name, o.company_number, o.legal_form, o.website, o.phone_e164 as org_phone,
      o.address_line1, o.town, o.postcode, o.category, o.lifecycle as organization_lifecycle, o.custom as org_custom,
      p.full_name as person_name, p.role_title, p.lifecycle as person_lifecycle, p.custom as person_custom,
      (select string_agg(value_norm, '; ' order by is_primary desc, created_at) from os.contact_points where person_id = p.id and kind = 'email') as email,
      (select string_agg(value_norm, '; ' order by is_primary desc, created_at) from os.contact_points where person_id = p.id and kind = 'phone') as phone,
      coalesce(p.source, o.source) as source, coalesce(p.created_at, o.created_at) as created_at
    from os.organizations o full join os.people p on p.organization_id = o.id
    where coalesce(o.venture_id, p.venture_id) = ${ctx.ventureId}
    order by o.name nulls last, p.full_name`;
  const headers = ["organization_name", "company_number", "legal_form", "website", "org_phone", "address_line1", "town",
    "postcode", "category", "organization_lifecycle", ...orgDefs.map((d) => `org:${d.key}`), "person_name", "role_title",
    "email", "phone", "person_lifecycle", ...personDefs.map((d) => `person:${d.key}`), "source", "created_at"];
  const body = rows.map((r) => [
    r.organization_name, r.company_number, r.legal_form, r.website, r.org_phone, r.address_line1, r.town, r.postcode,
    r.category, r.organization_lifecycle, ...orgDefs.map((d) => (r.org_custom as Record<string, unknown> | null)?.[d.key]),
    r.person_name, r.role_title, r.email, r.phone, r.person_lifecycle,
    ...personDefs.map((d) => (r.person_custom as Record<string, unknown> | null)?.[d.key]), r.source, r.created_at,
  ]);
  await recordAudit(sql, { actorType: ctx.actor.type, actorId: ctx.actor.id, ventureId: ctx.ventureId,
    action: "crm.exported", entityType: "venture", entityId: ctx.ventureId, detail: { rows: rows.length } });
  return { csv: toCsv(headers, body), rows: rows.length };
}
