import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BLOCK_AT, createOrganization, createPerson, dismissCandidate, findOrganizationMatches, openCandidates,
  scanRecentForDuplicates, updateOrganization, type Ctx,
} from "@/modules/crm";
import { createTestDb, type TestDb } from "../support/db";
import { userCtx } from "../support/crm";

/**
 * Acceptance (08, Phase 1): "the duplicate rules hit their expected scores on a 200-row labelled fixture (no false
 * auto-merges)". 40 known organisations; for each, five probes labelled with the score the rules must give.
 */
const WORDS = ["Harbour", "Meadow", "Granite", "Willow", "Copper", "Falcon", "Juniper", "Lantern", "Orchard", "Pebble",
  "Quarry", "Raven", "Saffron", "Thistle", "Umber", "Velvet", "Walnut", "Yarrow", "Zephyr", "Amber", "Bramble", "Cobalt",
  "Driftwood", "Ember", "Foxglove", "Garnet", "Heather", "Indigo", "Jasper", "Kestrel", "Linden", "Marigold", "Nettle",
  "Oakmoss", "Primrose", "Quill", "Rosehip", "Sorrel", "Tamarind", "Upland"];
const TRADES = ["Plumbing", "Joinery", "Dental", "Roofing", "Bakery", "Florists", "Opticians", "Kitchens"];

type Base = { id: string; name: string; number: string; domain: string; phone: string; postcode: string; town: string; email: string };
type Probe = { label: string; base: number; expected: { score: number; rule: string } | null;
  input: Parameters<typeof findOrganizationMatches>[2] };

let t: TestDb;
let ctx: Ctx;
const bases: Base[] = [];

beforeAll(async () => {
  t = await createTestDb();
  ctx = await userCtx(t.pool, "owner");
  for (let i = 0; i < WORDS.length; i++) {
    const n = String(i + 1).padStart(2, "0");
    const b = {
      name: `${WORDS[i]} ${TRADES[i % TRADES.length]} Ltd`, number: `SC1000${n}`, domain: `${WORDS[i].toLowerCase()}-${i}.test`,
      phone: `+4416329600${n}`, postcode: `AB${i + 1} ${(i % 9) + 1}XY`, town: `Town${n}`, email: `owner@${WORDS[i].toLowerCase()}-mail${i}.test`,
    };
    const org = await createOrganization(t.pool, ctx, { name: b.name, companyNumber: b.number, website: b.domain, phone: b.phone,
      postcode: b.postcode, town: b.town, source: "manual" });
    await createPerson(t.pool, ctx, { fullName: `Owner ${WORDS[i]}`, emails: [b.email], organizationId: org.id, source: "manual" });
    bases.push({ id: org.id, ...b });
  }
});
afterAll(async () => { await t.drop(); });

function probes(): Probe[] {
  const out: Probe[] = [];
  bases.forEach((b, i) => {
    const word = WORDS[i];
    out.push({ label: "same company number, other name", base: i, expected: { score: 100, rule: "company_number" },
      input: { name: "Completely Different Trading", companyNumber: b.number } });
    out.push({ label: "same email", base: i, expected: { score: 95, rule: "email" },
      input: { name: "Unrelated Name", emails: [b.email] } });
    out.push({ label: "same domain", base: i, expected: { score: 90, rule: "domain" },
      input: { name: "Another Name Entirely", domain: b.domain } });
    out.push({ label: "same phone", base: i, expected: { score: 85, rule: "phone" },
      input: { name: "Nothing Alike", phone: b.phone } });
    switch (i % 4) {
      case 0: out.push({ label: "same postcode, same name with a different suffix", base: i, expected: { score: 70, rule: "postcode_and_name" },
        input: { name: `The ${word} ${TRADES[i % TRADES.length]} Limited`, postcode: b.postcode } }); break;
      case 1: out.push({ label: "same town, same name, no postcode", base: i, expected: { score: 50, rule: "town_and_name" },
        input: { name: `${word} ${TRADES[i % TRADES.length]} Limited`, town: b.town } }); break;
      case 2: out.push({ label: "same postcode, different business", base: i, expected: null,
        input: { name: "Zebra Accountants", postcode: b.postcode } }); break;
      case 3: out.push({ label: "same name, different town and no postcode", base: i, expected: null,
        input: { name: b.name, town: "Elsewhere" } }); break;
    }
  });
  return out;
}

describe("duplicate rules on a 200-probe labelled fixture", () => {
  it("give every probe exactly its labelled score and rule, and never block below 90", async () => {
    const all = probes();
    expect(all).toHaveLength(200);
    const wrong: string[] = [];
    let falseBlocks = 0;
    for (const p of all) {
      const matches = await findOrganizationMatches(t.pool, ctx.ventureId, p.input);
      const top = matches[0];
      const got = top ? { score: top.score, rule: top.rule, id: top.id } : null;
      const ok = p.expected === null
        ? got === null
        : got !== null && got.score === p.expected.score && got.rule === p.expected.rule && got.id === bases[p.base].id;
      if (!ok) wrong.push(`${p.label} (base ${p.base}): expected ${JSON.stringify(p.expected)}, got ${JSON.stringify(got)}`);
      if ((p.expected?.score ?? 0) < BLOCK_AT && (got?.score ?? 0) >= BLOCK_AT) falseBlocks++;
      // A probe must never match a different organisation than the one it was built from.
      expect(matches.every((m) => m.id === bases[p.base].id)).toBe(true);
    }
    expect(wrong).toEqual([]);
    expect(falseBlocks).toBe(0);
  });

  it("queue the 50–89 band for review and let a person dismiss a pair", async () => {
    const created = await createOrganization(t.pool, ctx, { name: `The ${WORDS[0]} ${TRADES[0]} Limited`, postcode: bases[0].postcode, source: "manual" });
    expect(created.status).toBe("created");
    const open = await openCandidates(t.pool, ctx);
    const pair = open.find((c) => [c.a_id, c.b_id].includes(created.id))!;
    expect(pair).toMatchObject({ score: 70, rule: "postcode_and_name", entity: "organization" });
    await dismissCandidate(t.pool, ctx, pair.id);
    expect((await openCandidates(t.pool, ctx)).some((c) => c.id === pair.id)).toBe(false);
    // Dismissed pairs stay dismissed when the nightly scan runs again.
    await scanRecentForDuplicates(t.pool, ctx.ventureId);
    expect((await openCandidates(t.pool, ctx)).some((c) => [c.a_id, c.b_id].includes(created.id))).toBe(false);
  });

  it("the nightly scan finds pairs that only became similar after an edit", async () => {
    const a = await createOrganization(t.pool, ctx, { name: "Nightly Scan Joinery", source: "manual" });
    const b = await createOrganization(t.pool, ctx, { name: "Nightly Scan Joinery", town: "Scanford", source: "manual" });
    expect((await openCandidates(t.pool, ctx)).some((c) => [c.a_id, c.b_id].includes(a.id))).toBe(false);
    await t.pool`update os.organizations set town = 'Scanford' where id = ${a.id}`; // e.g. edited in bulk
    await scanRecentForDuplicates(t.pool, ctx.ventureId);
    const pair = (await openCandidates(t.pool, ctx)).find((c) => [c.a_id, c.b_id].includes(a.id) && [c.a_id, c.b_id].includes(b.id));
    expect(pair).toMatchObject({ score: 50, rule: "town_and_name" });
    await updateOrganization(t.pool, ctx, b.id, { category: "Joinery" });
  });
});
