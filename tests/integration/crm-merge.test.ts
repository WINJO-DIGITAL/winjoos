import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addNote, bookAppointment, createDeal, createOrganization, createPerson, createTask, getOrganization, getPerson,
  mergeOrganizations, mergePeople, openCandidates, timeline, type Ctx,
} from "@/modules/crm";
import { PermissionDenied } from "@/modules/platform";
import { createTestDb, type TestDb } from "../support/db";
import { userCtx } from "../support/crm";

let t: TestDb;
let ctx: Ctx;
let marketing: Ctx;

beforeAll(async () => {
  t = await createTestDb();
  ctx = await userCtx(t.pool, "sales");
  marketing = await userCtx(t.pool, "marketing");
});
afterAll(async () => { await t.drop(); });

async function populated(name: string, extra: { website?: string; postcode?: string; phone?: string } = {}) {
  const org = await createOrganization(t.pool, ctx, { name, source: "manual", ...extra });
  const person = await createPerson(t.pool, ctx, { fullName: `${name} Contact`, organizationId: org.id,
    emails: [`contact@${name.toLowerCase().replace(/\W+/g, "")}.test`], source: "manual" });
  const deal = await createDeal(t.pool, ctx, { title: `${name} website`, organizationId: org.id, personId: person.id, source: "manual" });
  await addNote(t.pool, ctx, { organizationId: org.id }, `Note on ${name}`);
  await addNote(t.pool, ctx, { personId: person.id }, `Note on ${name}'s contact`);
  await createTask(t.pool, ctx, { title: `Call ${name}`, organizationId: org.id });
  const start = new Date(Date.now() + 86_400_000);
  await bookAppointment(t.pool, ctx, { title: `Meet ${name}`, organizationId: org.id, startsAt: start, endsAt: new Date(start.getTime() + 3_600_000) });
  await t.pool`insert into os.revenue_entries (venture_id, deal_id, organization_id, amount_pence, kind, received_at, link_basis, source, source_ref)
    values (${ctx.ventureId}, ${deal.id}, ${org.id}, 50000, 'manual', now(), 'manual', 'manual', ${`rev-${name}`})`;
  return { org: org.id, person: person.id, deal: deal.id };
}

describe("merging organisations", () => {
  it("keeps every activity, moves everything across and records what was removed", async () => {
    const a = await populated("Mu Media", { postcode: "LS1 4AP" });
    const b = await populated("Mu Media Limited", { website: "mumedia.test", postcode: "LS1 4AP", phone: "0113 496 0000" });
    const before = await t.pool<{ n: number }[]>`select count(*)::int as n from os.activities where organization_id in (${a.org}, ${b.org})`;
    const allIds = await t.pool<{ id: string }[]>`select id::text from os.activities`;
    // They were flagged as a likely pair when the second was created.
    expect((await openCandidates(t.pool, ctx)).some((c) => [c.a_id, c.b_id].sort().join() === [a.org, b.org].sort().join())).toBe(true);

    const result = await t.pool.begin((tx) => mergeOrganizations(tx, ctx, a.org, b.org));
    expect(result.moved).toMatchObject({ people: 1, deals: 1, tasks: 1, appointments: 1, revenue: 1 });

    const [{ n: after }] = await t.pool<{ n: number }[]>`select count(*)::int as n from os.activities where organization_id = ${a.org}`;
    expect(after).toBe(before[0].n + 1); // every entry kept, plus "Merged with …"
    const stillThere = await t.pool<{ n: number }[]>`select count(*)::int as n from os.activities where id = any(${allIds.map((x) => x.id)}::uuid[])`;
    expect(stillThere[0].n).toBe(allIds.length); // nothing deleted anywhere

    const survivor = await getOrganization(t.pool, ctx, a.org);
    expect(survivor).toMatchObject({ name: "Mu Media", domain: "mumedia.test", phone_e164: "+441134960000" });
    const [gone] = await t.pool`select 1 from os.organizations where id = ${b.org}`;
    expect(gone).toBeUndefined();
    const [m] = await t.pool`select merged_snapshot, moved from os.merges where merged_id = ${b.org}`;
    expect(m.merged_snapshot.name).toBe("Mu Media Limited");
    const [pair] = await t.pool`select status from os.duplicate_candidates where (a_id, b_id) in ((${a.org}::uuid, ${b.org}::uuid), (${b.org}::uuid, ${a.org}::uuid))`;
    expect(pair.status).toBe("merged");
    const [{ total }] = await t.pool`select sum(amount_pence)::int as total from os.revenue_entries where organization_id = ${a.org}`;
    expect(total).toBe(100000);
    expect((await timeline(t.pool, ctx.ventureId, { organizationId: a.org }))[0].summary).toBe("Merged with Mu Media Limited");
    const audit = await t.pool`select action from os.audit_log where action = 'crm.organization_merged'`;
    expect(audit).toHaveLength(1);
  });

  it("is not something marketing can do, and refuses merging a record into itself", async () => {
    const a = await createOrganization(t.pool, ctx, { name: "Nu Nurseries", source: "manual" });
    const b = await createOrganization(t.pool, ctx, { name: "Nu Nurseries Two", source: "manual" });
    await expect(t.pool.begin((tx) => mergeOrganizations(tx, marketing, a.id, b.id))).rejects.toThrow(PermissionDenied);
    await expect(t.pool.begin((tx) => mergeOrganizations(tx, ctx, a.id, a.id))).rejects.toThrow(/two different/);
  });
});

describe("merging people", () => {
  it("moves contact details, deals and the timeline, and keeps the further lifecycle stage", async () => {
    const org = await createOrganization(t.pool, ctx, { name: "Xi Xylophones", source: "manual" });
    const a = await createPerson(t.pool, ctx, { fullName: "Pat Quinn", emails: ["pat@xi.test"], organizationId: org.id, source: "manual" });
    const b = await createPerson(t.pool, ctx, { fullName: "Patricia Quinn", emails: ["patricia.quinn@gmail.com"], phones: ["07700 900777"],
      lifecycle: "customer", source: "manual" });
    await addNote(t.pool, ctx, { personId: b.id }, "Personal email preferred");
    const d = await createDeal(t.pool, ctx, { title: "Old deal", personId: b.id, source: "manual" });
    await t.pool.begin((tx) => mergePeople(tx, ctx, a.id, b.id));
    const p = await getPerson(t.pool, ctx, a.id);
    expect(p).toMatchObject({ full_name: "Pat Quinn", organization_id: org.id, lifecycle: "customer" });
    const cps = await t.pool`select value_norm from os.contact_points where person_id = ${a.id} order by value_norm`;
    expect(cps.map((c) => c.value_norm)).toEqual(["+447700900777", "pat@xi.test", "patricia.quinn@gmail.com"]);
    const [deal] = await t.pool`select person_id::text from os.deals where id = ${d.id}`;
    expect(deal.person_id).toBe(a.id);
    const types = (await timeline(t.pool, ctx.ventureId, { personId: a.id })).map((x) => x.type);
    expect(types).toEqual(expect.arrayContaining(["merged", "note", "deal_opened"]));
  });
});
