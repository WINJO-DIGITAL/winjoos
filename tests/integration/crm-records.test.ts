import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addContactPoint, addNote, board, bookAppointment, createDeal, createOrganization, createPerson, createTask,
  dealsFor, defineCustomField, getDeal, getOrganization, getPerson, InvalidInput, listTasks, moveDealToKey, search,
  setAppointmentStatus, setTaskStatus, stageHistory, timeline, updateDeal, updateOrganization, updatePerson, type Ctx,
} from "@/modules/crm";
import { PermissionDenied } from "@/modules/platform";
import { createTestDb, type TestDb } from "../support/db";
import { userCtx } from "../support/crm";

let t: TestDb;
let owner: Ctx & { userId: string };
let viewer: Ctx;

beforeAll(async () => {
  t = await createTestDb();
  owner = await userCtx(t.pool, "owner", "Olivia Owner");
  viewer = await userCtx(t.pool, "viewer");
});
afterAll(async () => { await t.drop(); });

describe("organisations", () => {
  it("normalise what is typed and record where the record came from", async () => {
    const r = await createOrganization(t.pool, owner, {
      name: "  Acme   Widgets Ltd ", website: "HTTPS://www.Acme-Widgets.co.uk/about", phone: "020 7946 0018",
      postcode: "sw1a1aa", companyNumber: "1234567", legalForm: "ltd", source: "manual",
    });
    expect(r.status).toBe("created");
    const o = await getOrganization(t.pool, owner, r.id);
    expect(o).toMatchObject({
      name: "Acme Widgets Ltd", domain: "acme-widgets.co.uk", phone_e164: "+442079460018", postcode: "SW1A 1AA",
      company_number: "01234567", subscriber_type: "corporate", lifecycle: "prospect", source: "manual",
    });
    const tl = await timeline(t.pool, owner.ventureId, { organizationId: r.id });
    expect(tl.map((a) => a.type)).toEqual(["record_created"]);
  });

  it("refuse unreadable values when a person types them", async () => {
    await expect(createOrganization(t.pool, owner, { name: "Bad Phone Co", phone: "12", source: "manual" })).rejects.toThrow(InvalidInput);
    await expect(createOrganization(t.pool, owner, { name: "Bad Postcode", postcode: "NOPE", source: "manual" })).rejects.toThrow(/postcode/);
    await expect(createOrganization(t.pool, owner, { name: "  ", source: "manual" })).rejects.toThrow(/needs a name/);
  });

  it("return the existing record for the same company number or website instead of a second copy", async () => {
    const first = await createOrganization(t.pool, owner, { name: "Beta Bakery", website: "betabakery.co.uk", source: "manual" });
    const again = await createOrganization(t.pool, owner, { name: "Beta Bakery Limited", website: "http://www.betabakery.co.uk", source: "manual" });
    expect(again).toMatchObject({ status: "existing", id: first.id, match: { rule: "domain", score: 90 } });
    const byNumber = await createOrganization(t.pool, owner, { name: "Something Else", companyNumber: "01234567", source: "manual" });
    expect(byNumber).toMatchObject({ status: "existing", match: { rule: "company_number", score: 100 } });
  });

  it("refuse an edit that would give two organisations the same website", async () => {
    const a = await createOrganization(t.pool, owner, { name: "Gamma One", website: "gamma-one.test", source: "manual" });
    const b = await createOrganization(t.pool, owner, { name: "Gamma Two", source: "manual" });
    await expect(updateOrganization(t.pool, owner, b.id, { website: "gamma-one.test" })).rejects.toThrow(/Merge the two/);
    await updateOrganization(t.pool, owner, a.id, { lifecycle: "qualified", ownerUserId: owner.userId });
    const o = await getOrganization(t.pool, owner, a.id);
    expect(o).toMatchObject({ lifecycle: "qualified", owner_name: "Olivia Owner" });
    const tl = await timeline(t.pool, owner.ventureId, { organizationId: a.id });
    expect(tl.map((x) => x.type)).toEqual(expect.arrayContaining(["lifecycle_changed", "owner_changed"]));
  });

  it("are read-only for viewers", async () => {
    await expect(createOrganization(t.pool, viewer, { name: "Viewer Co", source: "manual" })).rejects.toThrow(PermissionDenied);
    const r = await createOrganization(t.pool, owner, { name: "Visible Co", source: "manual" });
    await expect(getOrganization(t.pool, viewer, r.id)).resolves.toMatchObject({ name: "Visible Co" });
    await expect(updateOrganization(t.pool, viewer, r.id, { name: "Changed" })).rejects.toThrow(PermissionDenied);
  });
});

describe("people and contact details", () => {
  it("treat the same email as the same person, and keep each email or phone on one record only", async () => {
    const org = await createOrganization(t.pool, owner, { name: "Delta Dental", source: "manual" });
    const p = await createPerson(t.pool, owner, { fullName: "Dana Smith", emails: ["Dana@DeltaDental.test"], phones: ["07700 900123"],
      organizationId: org.id, source: "manual" });
    expect(p.status).toBe("created");
    const again = await createPerson(t.pool, owner, { fullName: "D. Smith", emails: ["dana@deltadental.test"], source: "manual" });
    expect(again).toMatchObject({ status: "existing", id: p.id, match: { rule: "email", score: 95 } });
    const other = await createPerson(t.pool, owner, { fullName: "Eve Jones", source: "manual" });
    await expect(addContactPoint(t.pool, owner, { personId: other.id }, "phone", "+44 7700 900123")).rejects.toThrow(/already belongs to Dana Smith/);
    await addContactPoint(t.pool, owner, { personId: other.id }, "email", "info@eve.test");
    const [cp] = await t.pool`select is_role_address from os.contact_points where value_norm = 'info@eve.test'`;
    expect(cp.is_role_address).toBe(true);
  });

  it("flag the same phone number as a possible duplicate for review, not a block", async () => {
    await createPerson(t.pool, owner, { fullName: "Frank Lee", phones: ["01632 960001"], source: "manual" });
    const twin = await createPerson(t.pool, owner, { fullName: "Francis Lee", phones: ["+441632960001"], source: "manual" });
    // The phone now belongs to Frank, so Francis is created without it and the pair is queued for review.
    expect(twin.status).toBe("created");
    if (twin.status === "created") {
      expect(twin.possibleDuplicates[0]).toMatchObject({ rule: "phone", score: 85 });
      expect(twin.problems.join(" ")).toMatch(/already belongs/);
    }
    const [c] = await t.pool`select count(*)::int as n from os.duplicate_candidates where entity = 'person' and rule = 'phone'`;
    expect(c.n).toBe(1);
  });

  it("validate custom fields against their definitions", async () => {
    await defineCustomField(t.pool, owner, { entity: "person", label: "Preferred contact time", type: "select", options: ["Morning", "Afternoon"] });
    await defineCustomField(t.pool, owner, { entity: "person", label: "Employees", type: "number" });
    const p = await createPerson(t.pool, owner, { fullName: "Grace Hall", custom: { preferred_contact_time: "Morning", employees: "1,200" }, source: "manual" });
    expect((await getPerson(t.pool, owner, p.id)).custom).toEqual({ preferred_contact_time: "Morning", employees: 1200 });
    await expect(updatePerson(t.pool, owner, p.id, { custom: { preferred_contact_time: "Midnight" } })).rejects.toThrow(/one of/);
    await expect(updatePerson(t.pool, owner, p.id, { custom: { shoe_size: "9" } })).rejects.toThrow(/Unknown field/);
    await updatePerson(t.pool, owner, p.id, { custom: { employees: "" } });
    expect((await getPerson(t.pool, owner, p.id)).custom).toEqual({ preferred_contact_time: "Morning" });
  });
});

describe("deals", () => {
  it("move through stages with full history, and closing needs a reason when lost", async () => {
    const org = await createOrganization(t.pool, owner, { name: "Epsilon Electrics", source: "manual" });
    const person = await createPerson(t.pool, owner, { fullName: "Ed Evans", organizationId: org.id, source: "manual" });
    const d = await createDeal(t.pool, owner, { title: "New website", organizationId: org.id, personId: person.id, value: "£2,400", source: "manual" });
    expect((await getDeal(t.pool, owner, d.id))).toMatchObject({ stage_name: "New enquiry", value_pence: "240000", status: "open" });

    await moveDealToKey(t.pool, owner, d.id, "qualified");
    await expect(moveDealToKey(t.pool, owner, d.id, "lost")).rejects.toThrow(/why/);
    await moveDealToKey(t.pool, owner, d.id, "lost", { lostReasonCode: "price", lostReason: "Went with a cheaper quote" });
    expect(await getDeal(t.pool, owner, d.id)).toMatchObject({ status: "lost", lost_reason_code: "price" });
    await moveDealToKey(t.pool, owner, d.id, "proposal");
    expect(await getDeal(t.pool, owner, d.id)).toMatchObject({ status: "open", lost_reason_code: null, closed_at: null });
    await moveDealToKey(t.pool, owner, d.id, "won");

    const history = await stageHistory(t.pool, owner, d.id);
    expect(history.map((h) => h.to_name)).toEqual(["New enquiry", "Qualified", "Lost", "Proposal sent", "Won"]);
    expect((await getOrganization(t.pool, owner, org.id)).lifecycle).toBe("customer");
    expect((await getPerson(t.pool, owner, person.id)).lifecycle).toBe("customer");
    const types = (await timeline(t.pool, owner.ventureId, { dealId: d.id })).map((a) => a.type);
    expect(types).toEqual(["deal_won", "stage_changed", "deal_lost", "stage_changed", "deal_opened"]);
    const events = await t.pool`select type from os.outbox where subject_id = ${d.id} order by id`;
    expect(events.map((e) => e.type)).toEqual(["crm.deal_opened", "crm.deal_stage_changed", "crm.deal_lost", "crm.deal_stage_changed", "crm.deal_won"]);
  });

  it("show on the board, flag stages that have overrun their time limit, and record value changes", async () => {
    const org = await createOrganization(t.pool, owner, { name: "Zeta Zoo", source: "manual" });
    const d = await createDeal(t.pool, owner, { title: "Zoo app", organizationId: org.id, source: "manual",
      openedAt: new Date(Date.now() - 3 * 86_400_000) });
    const b = await board(t.pool, owner);
    const row = b.deals.find((x) => x.id === d.id)!;
    expect(row.overdue).toBe(true); // "New enquiry" has a 24-hour limit
    await updateDeal(t.pool, owner, d.id, { value: 150000 });
    expect((await dealsFor(t.pool, owner, { organizationId: org.id }))[0].value_pence).toBe("150000");
    expect((await timeline(t.pool, owner.ventureId, { dealId: d.id }))[0].summary).toMatch(/£1,500/);
    await expect(updateDeal(t.pool, owner, d.id, { value: "lots" })).rejects.toThrow(/amount/);
  });

  it("return the same deal for the same source reference", async () => {
    const org = await createOrganization(t.pool, owner, { name: "Eta Estates", source: "manual" });
    const a = await createDeal(t.pool, owner, { title: "Lettings site", organizationId: org.id, source: "website_enquiry", sourceRef: "abc" });
    const b = await createDeal(t.pool, owner, { title: "Lettings site", organizationId: org.id, source: "website_enquiry", sourceRef: "abc" });
    expect(b).toEqual({ id: a.id, created: false });
  });
});

describe("the timeline", () => {
  it("is append-only: entries cannot be edited or deleted", async () => {
    const org = await createOrganization(t.pool, owner, { name: "Theta Tiles", source: "manual" });
    const noteId = await addNote(t.pool, owner, { organizationId: org.id }, "Called, left a message.\nTry again Friday.");
    const [a] = await t.pool`select summary, body from os.activities where id = ${noteId}`;
    expect(a).toMatchObject({ summary: "Called, left a message.", body: "Called, left a message.\nTry again Friday." });
    await expect(t.pool`update os.activities set summary = 'edited' where id = ${noteId}`).rejects.toThrow(/append-only/);
    await expect(t.pool`delete from os.activities where id = ${noteId}`).rejects.toThrow(/append-only/);
    await expect(t.pool`truncate os.activities`).rejects.toThrow(/append-only/);
    await expect(addNote(t.pool, owner, { organizationId: org.id }, "   ")).rejects.toThrow(/empty/);
  });

  it("for an organisation includes its people's and deals' entries", async () => {
    const org = await createOrganization(t.pool, owner, { name: "Iota Inns", source: "manual" });
    const p = await createPerson(t.pool, owner, { fullName: "Ian Ivy", organizationId: org.id, source: "manual" });
    await addNote(t.pool, owner, { personId: p.id }, "Prefers email.");
    const types = (await timeline(t.pool, owner.ventureId, { organizationId: org.id })).map((a) => a.type);
    expect(types).toEqual(expect.arrayContaining(["note", "record_created"]));
    expect(types.filter((x) => x === "record_created")).toHaveLength(2);
  });
});

describe("tasks and appointments", () => {
  it("track follow-ups, overdue work and appointment outcomes on the timeline", async () => {
    const org = await createOrganization(t.pool, owner, { name: "Kappa Kitchens", source: "manual" });
    const late = await createTask(t.pool, owner, { title: "Send case studies", organizationId: org.id, dueAt: new Date(Date.now() - 3_600_000),
      assignedTo: owner.userId, priority: 1 });
    await createTask(t.pool, owner, { title: "Check in next month", organizationId: org.id, dueAt: new Date(Date.now() + 30 * 86_400_000) });
    const open = await listTasks(t.pool, owner, { organizationId: org.id });
    expect(open.map((x) => [x.title, x.overdue])).toEqual([["Send case studies", true], ["Check in next month", false]]);
    await setTaskStatus(t.pool, owner, late, "done");
    expect((await listTasks(t.pool, owner, { organizationId: org.id, status: "done" })).map((x) => x.id)).toEqual([late]);

    const start = new Date(Date.now() + 86_400_000);
    await expect(bookAppointment(t.pool, owner, { title: "Discovery call", organizationId: org.id, startsAt: start, endsAt: start }))
      .rejects.toThrow(/end after/);
    const appt = await bookAppointment(t.pool, owner, { title: "Discovery call", organizationId: org.id, startsAt: start,
      endsAt: new Date(start.getTime() + 1_800_000) });
    await setAppointmentStatus(t.pool, owner, appt, "no_show");
    const types = (await timeline(t.pool, owner.ventureId, { organizationId: org.id })).map((a) => a.type);
    expect(types).toEqual(expect.arrayContaining(["task_created", "task_completed", "appointment_booked", "appointment_no_show"]));
  });
});

describe("search", () => {
  it("finds records by partial name, domain, email, postcode or phone", async () => {
    const org = await createOrganization(t.pool, owner, { name: "Lambda Landscaping Ltd", website: "lambda-landscapes.test",
      postcode: "M1 1AE", phone: "0161 496 0000", source: "manual" });
    const p = await createPerson(t.pool, owner, { fullName: "Lucy Lamb", emails: ["lucy@lambda-landscapes.test"], phones: ["07700 900555"],
      organizationId: org.id, source: "manual" });
    const ids = async (q: string) => (await search(t.pool, owner, q)).map((h) => `${h.kind}:${h.id}`);
    expect(await ids("landscap")).toContain(`organization:${org.id}`);
    expect(await ids("lambda-landscapes.test")).toContain(`organization:${org.id}`);
    expect(await ids("www.lambda-landscapes.test")).toContain(`organization:${org.id}`);
    expect(await ids("lucy@lambda")).toContain(`person:${p.id}`);
    expect(await ids("M1 1AE")).toContain(`organization:${org.id}`);
    expect(await ids("m11ae")).toContain(`organization:${org.id}`);
    expect(await ids("M1")).toContain(`organization:${org.id}`);
    expect(await ids("07700900555")).toContain(`person:${p.id}`);
    expect(await ids("+44 161 496 0000")).toContain(`organization:${org.id}`);
    expect(await ids("lucy lamb")).toContain(`person:${p.id}`);
    expect(await ids("x")).toEqual([]);
    expect(await ids("100%_")).toEqual([]);
  });
});
