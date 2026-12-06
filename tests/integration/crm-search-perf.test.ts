import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { search, type Ctx } from "@/modules/crm";
import { createTestDb, type TestDb } from "../support/db";
import { userCtx } from "../support/crm";

/**
 * Acceptance (08, Phase 1): "search returns a record by partial name, domain, postcode or phone in under 300 ms at 50k
 * records". 50,000 organisations, 50,000 people with an email and a phone each, and 5,000 deals, loaded in bulk.
 */
const N = 50_000;
let t: TestDb;
let ctx: Ctx;

beforeAll(async () => {
  t = await createTestDb();
  ctx = await userCtx(t.pool, "sales");
  const v = ctx.ventureId;
  const areas = "{AB,AL,BA,BB,BD,BH,BL,BN,BR,BS,CA,CB,CF,CH,CM,CO,CR,CT,CV,CW}";
  await t.pool`
    insert into os.organizations (venture_id, name, domain, website, phone_e164, postcode, town, source)
    select ${v}::uuid,
      (array['Acme','Bright','Castle','Delta','Elm','Forge','Grove','Hill','Iron','Jet'])[1 + g % 10] || ' ' ||
        (array['Plumbing','Joinery','Dental','Roofing','Bakery','Florists','Opticians','Kitchens','Garage','Studio'])[1 + (g / 10) % 10] ||
        ' ' || g || ' Ltd',
      'org' || g || '.example', 'https://org' || g || '.example',
      '+44113' || lpad(g::text, 7, '0'),
      (${areas}::text[])[1 + g % 20] || (1 + (g / 20) % 30) || ' ' || ((g / 600) % 10) || 'A' || chr(65 + (g / 6000) % 26),
      'Town ' || (g % 400), 'csv_import'
    from generate_series(1, ${N}) g`;
  await t.pool`
    insert into os.people (venture_id, organization_id, full_name, source)
    select ${v}::uuid, o.id, 'Person' || chr((65 + n % 26)::int) || ' Surname' || n, 'csv_import'
    from (select id, row_number() over (order by created_at, id) as n from os.organizations) o`;
  await t.pool`
    insert into os.contact_points (venture_id, person_id, kind, value, value_norm, source)
    select ${v}::uuid, p.id, 'email', 'contact' || p.n || '@org' || p.n || '.example', 'contact' || p.n || '@org' || p.n || '.example', 'csv_import'
    from (select id, row_number() over (order by created_at, id) as n from os.people) p
    union all
    select ${v}::uuid, p.id, 'phone', '07700 ' || lpad(p.n::text, 6, '0'), '+447700' || lpad(p.n::text, 6, '0'), 'csv_import'
    from (select id, row_number() over (order by created_at, id) as n from os.people) p`;
  await t.pool`
    insert into os.deals (venture_id, pipeline_id, stage_id, title, organization_id, source)
    select ${v}::uuid, s.pipeline_id, s.id, 'Deal ' || o.n || ': website', o.id, 'manual'
    from (select id, row_number() over (order by id) as n from os.organizations limit 5000) o,
      (select s.id, s.pipeline_id from os.pipeline_stages s join os.pipelines p on p.id = s.pipeline_id
       where p.venture_id = ${v}::uuid and s.key = 'new') s`;
  await t.pool`analyze os.organizations, os.people, os.contact_points, os.deals`;
}, 300_000);
afterAll(async () => { await t.drop(); });

async function timed(q: string) {
  await search(t.pool, ctx, q); // warm the plan and the cache, as a real search box would be
  const runs: number[] = [];
  let hits: Awaited<ReturnType<typeof search>> = [];
  for (let i = 0; i < 5; i++) {
    const s = performance.now();
    hits = await search(t.pool, ctx, q);
    runs.push(performance.now() - s);
  }
  runs.sort((a, b) => a - b);
  return { hits, median: runs[2], worst: runs[4] };
}

describe(`search at ${N.toLocaleString()} records`, () => {
  it("has loaded the records", async () => {
    const [c] = await t.pool`select (select count(*) from os.organizations)::int as o, (select count(*) from os.people)::int as p,
      (select count(*) from os.contact_points)::int as cp`;
    expect(c).toEqual({ o: N, p: N, cp: 2 * N });
  });

  const cases: [string, string, (h: Awaited<ReturnType<typeof search>>) => boolean][] = [
    ["partial organisation name", "Castle Bakery 4242", (h) => h.some((x) => x.kind === "organization" && x.title === "Castle Bakery 4242 Ltd")],
    ["partial name inside a word", "akery 4242", (h) => h.some((x) => x.title === "Castle Bakery 4242 Ltd")],
    ["person name", "Surname31337", (h) => h.some((x) => x.kind === "person" && x.title.endsWith("Surname31337"))],
    ["domain", "org777.example", (h) => h[0]?.kind === "organization" && h[0].title.includes(" 777 ")],
    ["website address", "https://www.org778.example/", (h) => h[0]?.title.includes(" 778 ") ?? false],
    ["email", "contact999@org999.example", (h) => h[0]?.kind === "person" && h[0].matched === "contact999@org999.example"],
    ["email prefix", "contact4567@", (h) => h.some((x) => x.matched.startsWith("contact4567@"))],
    ["organisation phone", "0113 004 2424", (h) => h.some((x) => x.kind === "organization" && x.title.includes(" 42424 "))],
    ["mobile", "07700 012345", (h) => h[0]?.kind === "person"],
    ["full postcode", "bd11 0aa", (h) => h.length > 0 && h.every((x) => x.kind !== "organization" || x.matched === "BD11 0AA")],
    ["postcode district", "CF5", (h) => h.length > 0 && h.filter((x) => x.kind === "organization").every((x) => x.matched.startsWith("CF5 "))],
    ["deal title", "Deal 1234:", (h) => h.some((x) => x.kind === "deal")],
  ];

  for (const [label, q, ok] of cases) {
    it(`finds by ${label} in under 300 ms`, async () => {
      const r = await timed(q);
      expect(ok(r.hits), `${label}: ${JSON.stringify(r.hits.slice(0, 3))}`).toBe(true);
      expect(r.median, `${label} took ${r.median.toFixed(1)} ms (worst ${r.worst.toFixed(1)} ms)`).toBeLessThan(300);
      console.info(`search ${label}: median ${r.median.toFixed(1)} ms, worst ${r.worst.toFixed(1)} ms`);
    });
  }
});
