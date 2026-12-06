import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addNote, createDeal, createOrganization, createPerson, exportContactsCsv, getImport, importReport, parseCsv,
  previewImport, processImport, rollbackImport, runImport, setImportMapping, toCsv, uploadImport, type Ctx,
} from "@/modules/crm";
import { PermissionDenied } from "@/modules/platform";
import { createTestDb, type TestDb } from "../support/db";
import { userCtx } from "../support/crm";

/**
 * Acceptance (08, Phase 1): "a 5,000-row CSV import completes, reports duplicates, and can be rolled back, keeping
 * records changed since the import". The file is built so every row's outcome is known in advance.
 */
const ROWS = 5000;
const EXISTING = 50;
const FIRST = ["Alice", "Bilal", "Chloe", "Dmitri", "Esme", "Farah", "Gareth", "Hana", "Isaac", "Jade", "Kofi", "Lena",
  "Marek", "Nia", "Oscar", "Priya", "Quentin", "Rosa", "Sami", "Tilly", "Umar", "Vera", "Wes", "Xena", "Yusuf", "Zara",
  "Aled", "Bryony", "Cian", "Delyth", "Emrys", "Ffion", "Gwen", "Huw", "Ianto", "Jac", "Keira", "Llyr", "Mali", "Nesta"];
const LAST = Array.from({ length: 130 }, (_, i) => `Surname${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}x`);
const AREAS = ["AB", "AL", "BA", "BB", "BD", "BH", "BL", "BN", "BR", "BS", "CA"];
const existingPostcode = (k: number) => `ZE${k + 1} 1ZZ`;
const firmPostcode = (k: number) => `${AREAS[k % 11]}${(Math.floor(k / 11) % 25) + 1} ${Math.floor(k / 275) % 10}AA`;

type Kind = "normal" | "duplicate" | "possible" | "error";
function kindOf(i: number): Kind {
  if (i % 50 === 0) return "duplicate";
  if (i % 100 === 25) return "possible";
  if (i % 97 === 0) return "error";
  return "normal";
}

function buildCsv(): { text: string; expected: Record<Kind, number> } {
  const expected: Record<Kind, number> = { normal: 0, duplicate: 0, possible: 0, error: 0 };
  const rows: string[][] = [];
  for (let i = 1; i <= ROWS; i++) {
    const kind = kindOf(i);
    expected[kind]++;
    const person = `${FIRST[i % 40]} ${LAST[Math.floor(i / 40) % 130]}`;
    if (kind === "duplicate") {
      const k = (i / 50) % EXISTING;
      rows.push([`Existing Co ${k} Trading`, "", `Boss ${k}`, `boss@existing${k}.test`, "", "", "", "Imported again"]);
    } else if (kind === "possible") {
      const k = (i - 25) / 100;
      rows.push([`The Existing Co ${k} Limited`, "", person, `${person.toLowerCase().replace(/ /g, ".")}.${i}@gmail.com`, "", existingPostcode(k), "", ""]);
    } else if (kind === "error") {
      rows.push(["", "", "", `nobody${i}@nowhere.test`, "", "", "", ""]);
    } else {
      const k = Math.floor(i / 2);
      rows.push([`Firm ${k} Ltd`, `firm${k}.test`, person, `${person.toLowerCase().replace(/ /g, ".")}.${i}@firm${k}.test`,
        `0113 496 ${String(i).padStart(4, "0")}`, firmPostcode(k), `Town ${k}`, i % 10 === 1 ? "Met at a trade fair" : ""]);
    }
  }
  const text = toCsv(["Company", "Website", "Contact name", "Email address", "Phone", "Postcode", "Town", "Notes"], rows);
  return { text, expected };
}

let t: TestDb;
let owner: Ctx;
let sales: Ctx;
let importId: string;
let expected: Record<Kind, number>;

beforeAll(async () => {
  t = await createTestDb();
  owner = await userCtx(t.pool, "owner");
  sales = await userCtx(t.pool, "sales");
  for (let k = 0; k < EXISTING; k++) {
    const org = await createOrganization(t.pool, owner, { name: `Existing Co ${k}`, postcode: existingPostcode(k), source: "manual" });
    await createPerson(t.pool, owner, { fullName: `Boss ${k}`, emails: [`boss@existing${k}.test`], organizationId: org.id, source: "manual" });
  }
});
afterAll(async () => { await t.drop(); });

describe("CSV import of 5,000 rows", () => {
  it("is only for owners and admins", async () => {
    await expect(uploadImport(t.pool, sales, "x.csv", "Company\nA")).rejects.toThrow(PermissionDenied);
  });

  it("uploads, guesses the column mapping and previews problems", async () => {
    const built = buildCsv();
    expected = built.expected;
    expect(parseCsv(built.text).rows).toHaveLength(ROWS);
    importId = await uploadImport(t.pool, owner, "prospects.csv", built.text);
    const imp = await getImport(t.pool, owner, importId);
    expect(imp).toMatchObject({ status: "previewed", row_count: ROWS });
    expect(imp.mapping).toEqual({ 0: "organization_name", 1: "website", 2: "person_name", 3: "email", 4: "phone",
      5: "postcode", 6: "town", 7: "note" });
    await setImportMapping(t.pool, owner, importId, imp.mapping);
    const preview = await previewImport(t.pool, owner, importId, 100);
    expect(preview.find((p) => p.rowNo === 97)?.problems.join(" ")).toMatch(/name/i);
  });

  it("runs to completion in chunks and reports every row's outcome", async () => {
    const started = Date.now();
    await runImport(t.pool, owner, importId);
    await expect(runImport(t.pool, owner, importId)).rejects.toThrow(/already run/);
    let done = false;
    let passes = 0;
    while (!done) { done = await processImport(t.pool, importId, 5_000); passes++; }
    const took = Date.now() - started;
    const imp = await getImport(t.pool, owner, importId);
    expect(imp.status).toBe("committed");
    expect({ duplicate: imp.duplicate_count, possible: imp.possible_duplicate_count, error: imp.error_count,
      created: imp.created_count }).toEqual({ duplicate: expected.duplicate, possible: expected.possible, error: expected.error,
      created: expected.normal + expected.possible });
    const [{ pending }] = await t.pool`select count(*)::int as pending from os.import_rows where import_id = ${importId} and outcome is null`;
    expect(pending).toBe(0);
    // Two people per firm share one organisation; the 50 "possible" rows each made a new organisation.
    const [{ orgs }] = await t.pool`select count(*)::int as orgs from os.organizations where source = 'csv_import'`;
    const firms = new Set<number>();
    for (let i = 1; i <= ROWS; i++) if (kindOf(i) === "normal") firms.add(Math.floor(i / 2));
    expect(orgs).toBe(firms.size + expected.possible);
    const dupes = await importReport(t.pool, owner, importId, "duplicate", 500);
    expect(dupes).toHaveLength(expected.duplicate);
    expect(dupes[0].message).toMatch(/^Already known: Existing Co \d+ \(email\)/);
    const possibles = await t.pool`select count(*)::int as n from os.duplicate_candidates where status = 'open' and rule = 'postcode_and_name'`;
    expect(possibles[0].n).toBe(expected.possible);
    // Existing records were not changed or given a second copy.
    const [{ bosses }] = await t.pool`select count(*)::int as bosses from os.people where full_name like 'Boss %'`;
    expect(bosses).toBe(EXISTING);
    console.info(`5,000-row import: ${took} ms over ${passes} pass(es)`);
  }, 300_000);

  it("exports everything as CSV, with the export audited", async () => {
    const { csv, rows } = await exportContactsCsv(t.pool, owner);
    expect(rows).toBeGreaterThanOrEqual(ROWS - expected.error - expected.duplicate + EXISTING);
    expect(parseCsv(csv).headers.slice(0, 3)).toEqual(["organization_name", "company_number", "legal_form"]);
    const [a] = await t.pool`select detail from os.audit_log where action = 'crm.exported'`;
    expect(a.detail.rows).toBe(rows);
  });

  it("rolls back, keeping the records someone has worked on since", async () => {
    const [noted] = await t.pool<{ id: string; organization_id: string }[]>`
      select p.id::text, p.organization_id::text from os.people p where p.source = 'csv_import' order by p.created_at limit 1`;
    await addNote(t.pool, sales, { personId: noted.id }, "Called: interested in a quote");
    const [dealOrg] = await t.pool<{ id: string }[]>`
      select o.id::text from os.organizations o where o.source = 'csv_import' and o.id <> ${noted.organization_id}
      order by o.created_at desc limit 1`;
    await createDeal(t.pool, sales, { title: "Website rebuild", organizationId: dealOrg.id, source: "manual" });

    const report = await t.pool.begin((tx) => rollbackImport(tx, owner, importId));
    expect(report).toMatchObject({ people_kept: 1, organizations_kept: 2 });
    const [{ orgs }] = await t.pool`select count(*)::int as orgs from os.organizations`;
    const [{ people }] = await t.pool`select count(*)::int as people from os.people`;
    expect(orgs).toBe(EXISTING + 2);
    expect(people).toBe(EXISTING + 1);
    expect((await getImport(t.pool, owner, importId)).status).toBe("rolled_back");
    // Nothing the import wrote is left on the timeline except on the kept records (so the "Imported again" notes on
    // the existing records are gone), and the open review pairs went too.
    const [{ stray }] = await t.pool`select count(*)::int as stray from os.activities where actor_id = ${`import:${importId}`}
      and not (person_id is not distinct from ${noted.id}::uuid or organization_id in (${noted.organization_id}::uuid, ${dealOrg.id}::uuid))`;
    expect(stray).toBe(0);
    const [{ again }] = await t.pool`select count(*)::int as again from os.activities where summary = 'Imported again'`;
    expect(again).toBe(0);
    const [{ open }] = await t.pool`select count(*)::int as open from os.duplicate_candidates where status = 'open'`;
    expect(open).toBe(0);
    // The note someone added is still there.
    const [{ notes }] = await t.pool`select count(*)::int as notes from os.activities where person_id = ${noted.id} and type = 'note' and actor_type = 'user'`;
    expect(notes).toBe(1);
    await expect(t.pool.begin((tx) => rollbackImport(tx, owner, importId))).rejects.toThrow(/finished import/);
  }, 120_000);
});
