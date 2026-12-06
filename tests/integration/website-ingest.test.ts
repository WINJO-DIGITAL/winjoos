import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ingestWebsite, moveDealToKey, type Ctx } from "@/modules/crm";
import { createTestDb, type TestDb } from "../support/db";
import { ventureId } from "../support/crm";
import { WNJO_TENANT, addEnquiry, createWebsiteTables, type FixtureEnquiry } from "../support/website-fixture";

/**
 * Acceptance (08, Phase 1): "every enquiry in the website fixture appears exactly once with person, organisation, deal
 * and activity after ingest runs twice; quote moves and payments are linked without double counting".
 */
let t: TestDb;
let vid: string;
const ids: Record<string, string> = {};

const OLD = new Date(Date.now() - 60 * 86_400_000);
const FIXTURE: FixtureEnquiry[] = [
  { reference: "ENQ-001", name: "Alice Archer", email: "alice@archerjoinery.co.uk", company: "Archer Joinery Ltd", topic: "New website", phone: "07700 900101" },
  { reference: "ENQ-002", name: "Ben Bell", email: "ben.bell@gmail.com", company: null, topic: "SEO" },
  { reference: "ENQ-003", name: "Cara Cole", email: "cara@coledental.co.uk", company: null, kind: "brief" },
  { reference: "ENQ-004", name: "Dev Dhillon", email: "dev@dhillonbakery.co.uk", company: "Dhillon Bakery", handled: true },
  { reference: "ENQ-005", name: "Alice Archer", email: "ALICE@archerjoinery.co.uk", company: "Archer Joinery", topic: "Hosting" },
  { reference: "ENQ-006", name: "Old Enquirer", email: "old@oldfirm.co.uk", company: "Old Firm", createdAt: OLD },
  { reference: "ENQ-007", name: "Ema Ellis", email: "ema@ellisflorists.co.uk", company: "Ellis Florists" },
  { reference: "ENQ-008", name: "Finn Ford", email: "finn@fordroofing.co.uk", company: "Ford Roofing" },
  { reference: "CLIENT-1", name: "Someone Else", email: "x@client.test", company: "Client's Customer", tenant: "00000000-0000-4000-8000-000000000002" },
];

beforeAll(async () => {
  t = await createTestDb({ beforeMigrate: createWebsiteTables });
  vid = await ventureId(t.pool);
  for (const e of FIXTURE) ids[e.reference] = await addEnquiry(t.pool, e);
});
afterAll(async () => { await t.drop(); });

const count = async (q: PromiseLike<readonly { n: number }[]>) => (await q)[0].n;

describe("website ingest", () => {
  it("takes in every agency enquiry exactly once, even when run twice", async () => {
    const first = await ingestWebsite(t.pool, vid);
    expect(first).toMatchObject({ connected: true, enquiries: 8, failed: 0 });
    const second = await ingestWebsite(t.pool, vid);
    expect(second).toMatchObject({ connected: true, enquiries: 0, enquiriesSynced: 0, quoteMoves: 0, payments: 0, failed: 0 });

    for (const e of FIXTURE.filter((x) => !x.tenant)) {
      const id = ids[e.reference];
      const [row] = await t.pool`select result from os.ingested where source = 'website_enquiry' and source_ref = ${id}`;
      expect(row, e.reference).toBeDefined();
      const deals = await t.pool`select id, person_id, organization_id from os.deals where source = 'website_enquiry' and source_ref = ${id}`;
      expect(deals, e.reference).toHaveLength(1);
      expect(deals[0].person_id && deals[0].organization_id).toBeTruthy();
      const acts = await t.pool`select 1 from os.activities where dedupe_key = ${`website_enquiry:${id}`} and deal_id = ${deals[0].id}`;
      expect(acts, e.reference).toHaveLength(1);
    }
    expect(await count(t.pool`select count(*)::int as n from os.deals where source = 'website_enquiry'`)).toBe(8);
    // The client site's enquiry is not the agency's lead.
    expect(await count(t.pool`select count(*)::int as n from os.ingested where source_ref = ${ids["CLIENT-1"]}`)).toBe(0);
  });

  it("recognises a returning enquirer: one person, one organisation, two deals", async () => {
    const people = await t.pool`select p.id, p.organization_id from os.people p join os.contact_points c on c.person_id = p.id
      where c.value_norm = 'alice@archerjoinery.co.uk'`;
    expect(people).toHaveLength(1);
    const deals = await t.pool`select title from os.deals where person_id = ${people[0].id} order by title`;
    expect(deals.map((d) => d.title)).toEqual(["Archer Joinery Ltd: New website", "Archer Joinery: Hosting"]);
    const orgs = await t.pool`select name, domain, lifecycle from os.organizations where id = ${people[0].organization_id}`;
    expect(orgs[0]).toMatchObject({ name: "Archer Joinery Ltd", domain: "archerjoinery.co.uk", lifecycle: "lead" });
    const [phone] = await t.pool`select value_norm from os.contact_points where person_id = ${people[0].id} and kind = 'phone'`;
    expect(phone.value_norm).toBe("+447700900101");
  });

  it("names the organisation sensibly when no company is given", async () => {
    const byRef = async (ref: string) => (await t.pool`select o.name, o.domain from os.deals d join os.organizations o on o.id = d.organization_id
      where d.source_ref = ${ids[ref]}`)[0];
    expect(await byRef("ENQ-002")).toMatchObject({ name: "Ben Bell", domain: null }); // free mail: no business domain
    expect(await byRef("ENQ-003")).toMatchObject({ name: "coledental.co.uk", domain: "coledental.co.uk" });
  });

  it("opens new deals at the right stage with a reply task only where one is still useful", async () => {
    const stage = async (ref: string) => (await t.pool`select s.key from os.deals d join os.pipeline_stages s on s.id = d.stage_id
      where d.source_ref = ${ids[ref]}`)[0].key;
    expect(await stage("ENQ-001")).toBe("new");
    expect(await stage("ENQ-004")).toBe("contacted");
    const tasks = await t.pool`select t.title, t.priority, t.due_at, d.source_ref from os.tasks t join os.deals d on d.id = t.deal_id where t.status = 'open'`;
    const refs = tasks.map((x) => Object.entries(ids).find(([, v]) => v === x.source_ref)![0]).sort();
    expect(refs).toEqual(["ENQ-001", "ENQ-002", "ENQ-003", "ENQ-005", "ENQ-007", "ENQ-008"]); // not handled 004, not old 006
    expect(tasks.every((x) => x.priority === 1)).toBe(true);
    expect(await count(t.pool`select count(*)::int as n from os.outbox where type = 'crm.enquiry_received'`)).toBe(8);
  });

  it("moves a deal on and closes its reply task when the enquiry is marked handled on the website", async () => {
    await t.pool`update public.enquiries set handled_at = now() where id = ${ids["ENQ-007"]}`;
    const r = await ingestWebsite(t.pool, vid);
    expect(r.enquiriesSynced).toBe(1);
    const [d] = await t.pool`select s.key, d.id from os.deals d join os.pipeline_stages s on s.id = d.stage_id where d.source_ref = ${ids["ENQ-007"]}`;
    expect(d.key).toBe("contacted");
    const [task] = await t.pool`select status from os.tasks where deal_id = ${d.id}`;
    expect(task.status).toBe("done");
    expect((await ingestWebsite(t.pool, vid)).enquiriesSynced).toBe(0);
  });

  it("applies quote progress once and records payments once, linked to the deal", async () => {
    const [q1] = await t.pool`insert into public.quotes (tenant_id, reference, enquiry_id, status)
      values (${WNJO_TENANT}, 'Q-001', ${ids["ENQ-001"]}, 'sent') returning id`;
    const [q8] = await t.pool`insert into public.quotes (tenant_id, reference, enquiry_id, status)
      values (${WNJO_TENANT}, 'Q-008', ${ids["ENQ-008"]}, 'sent') returning id`;
    let r = await ingestWebsite(t.pool, vid);
    expect(r.quoteMoves).toBe(2);
    const stage = async (ref: string) => (await t.pool`select s.key, d.status, d.id from os.deals d join os.pipeline_stages s on s.id = d.stage_id
      where d.source_ref = ${ids[ref]}`)[0];
    expect((await stage("ENQ-001")).key).toBe("proposal");

    // Someone moves Q-008's deal back by hand; the same "sent" status must not move it again.
    const ctx: Ctx = { ventureId: vid, actor: { type: "system", id: "test" } };
    await moveDealToKey(t.pool, ctx, (await stage("ENQ-008")).id, "qualified");
    expect((await ingestWebsite(t.pool, vid)).quoteMoves).toBe(0);
    expect((await stage("ENQ-008")).key).toBe("qualified");

    // Accepted, then a deposit and a balance are paid.
    await t.pool`update public.quotes set status = 'accepted' where id = ${q1.id}`;
    const [acc] = await t.pool`insert into public.quote_acceptances (quote_id) values (${q1.id}) returning id`;
    await t.pool`insert into public.deposits (tenant_id, quote_acceptance_id, amount_pence, status, paid_at, kind)
      values (${WNJO_TENANT}, ${acc.id}, 75000, 'paid', now(), 'deposit'),
             (${WNJO_TENANT}, ${acc.id}, 75000, 'paid', now(), 'balance'),
             (${WNJO_TENANT}, ${acc.id}, 99999, 'pending', null, 'balance')`;
    r = await ingestWebsite(t.pool, vid);
    expect(r).toMatchObject({ quoteMoves: 1, payments: 2, failed: 0 });
    const won = await stage("ENQ-001");
    expect(won).toMatchObject({ key: "won", status: "won" });
    const rev = await t.pool`select amount_pence::int, kind, link_basis, deal_id::text from os.revenue_entries order by kind`;
    expect(rev.map((x) => [x.kind, x.amount_pence, x.link_basis, x.deal_id])).toEqual([
      ["balance", 75000, "quote_enquiry", won.id], ["deposit", 75000, "quote_enquiry", won.id]]);
    // Running again adds nothing.
    expect(await ingestWebsite(t.pool, vid)).toMatchObject({ quoteMoves: 0, payments: 0 });
    expect(await count(t.pool`select count(*)::int as n from os.revenue_entries`)).toBe(2);
    expect(await count(t.pool`select count(*)::int as n from os.activities where type = 'revenue_received'`)).toBe(2);
    // The quote's acceptance was recorded once even though the deal was then also won by a payment.
    expect(await count(t.pool`select count(*)::int as n from os.activities where type = 'quote_accepted'`)).toBe(1);
    expect(q8).toBeDefined();
  });

  it("links subscription payments by enquiry reference, then by email, and says when it could not", async () => {
    const subs = await t.pool`insert into public.website_subscriptions (tenant_id, reference, kind, email, name, enquiry_reference) values
      (${WNJO_TENANT}, 'SUB-1', 'subscription', 'finn@fordroofing.co.uk', 'Finn Ford', 'ENQ-008'),
      (${WNJO_TENANT}, 'SUB-2', 'one_off', 'cara@coledental.co.uk', 'Cara Cole', null),
      (${WNJO_TENANT}, 'SUB-3', 'subscription', 'nobody@unknown.test', 'Nobody', null) returning id, reference`;
    const by = Object.fromEntries(subs.map((s) => [s.reference, s.id]));
    await t.pool`insert into public.website_subscription_payments (tenant_id, subscription_id, stripe_reference, amount_pence) values
      (${WNJO_TENANT}, ${by["SUB-1"]}, 'in_1', 4900), (${WNJO_TENANT}, ${by["SUB-2"]}, 'in_2', 30000),
      (${WNJO_TENANT}, ${by["SUB-3"]}, 'in_3', 4900)`;
    const r = await ingestWebsite(t.pool, vid);
    expect(r.payments).toBe(3);
    const rows = await t.pool`select r.link_basis, r.kind, r.amount_pence::int, r.deal_id is not null as has_deal, r.person_id is not null as has_person
      from os.revenue_entries r where r.source = 'website_subscription_payment' order by r.amount_pence desc, r.link_basis`;
    expect(rows.map((x) => [x.link_basis, x.kind, x.amount_pence, x.has_deal, x.has_person])).toEqual([
      ["email", "one_off", 30000, false, true],
      ["none", "subscription", 4900, false, false],
      ["subscription_enquiry", "subscription", 4900, true, true],
    ]);
    // The subscription won Finn's open deal.
    const [d] = await t.pool`select status from os.deals where source_ref = ${ids["ENQ-008"]}`;
    expect(d.status).toBe("won");
    expect((await ingestWebsite(t.pool, vid)).payments).toBe(0);
    // Total revenue equals the sum of the website's paid rows: no double counting.
    const [{ ours }] = await t.pool`select sum(amount_pence)::int as ours from os.revenue_entries`;
    const [{ theirs }] = await t.pool`select (select coalesce(sum(amount_pence), 0) from public.deposits where status = 'paid')
      + (select coalesce(sum(amount_pence), 0) from public.website_subscription_payments) as theirs`;
    expect(ours).toBe(Number(theirs));
  });

  it("does nothing, and says so, for a venture that is not linked to the website", async () => {
    const [v] = await t.pool`insert into os.ventures (slug, name) values ('other', 'Other') returning id::text`;
    expect(await ingestWebsite(t.pool, v.id)).toMatchObject({ connected: false, enquiries: 0 });
  });
});
