import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkHealth, deleteSecret, enqueue, getSecret, hitRateLimit, listSecrets, recordAudit, recentAudit, setSecret, claim, fail,
} from "@/modules/platform";
import { createTestDb, TEST_KEY, type TestDb } from "../support/db";

let t: TestDb;
beforeAll(async () => { t = await createTestDb(); });
afterAll(async () => { await t.drop(); });

describe("audit log", () => {
  it("records entries and redacts sensitive detail", async () => {
    await recordAudit(t.pool, { actorType: "system", action: "test.done", entityType: "thing", entityId: "1", detail: { password: "x", note: "ok" } });
    const [row] = await recentAudit(t.pool, 1);
    expect(row.action).toBe("test.done");
    expect(row.detail).toEqual({ password: "[redacted]", note: "ok" });
  });

  it("refuses UPDATE, DELETE and TRUNCATE, even for the table owner", async () => {
    await expect(t.pool`update os.audit_log set action = 'tampered'`).rejects.toThrow(/append-only/);
    await expect(t.pool`delete from os.audit_log`).rejects.toThrow(/append-only/);
    await expect(t.pool`truncate os.audit_log`).rejects.toThrow(/append-only/);
  });
});

describe("secrets", () => {
  it("are stored encrypted, read back on the server, and listed without values", async () => {
    await setSecret(t.pool, { name: "anthropic.api_key", value: "sk-ant-secret-value", key: TEST_KEY, actorId: "u1" });
    const [raw] = await t.pool<{ value_enc: Buffer }[]>`select value_enc from os.secrets where name = 'anthropic.api_key'`;
    expect(raw.value_enc.toString("latin1")).not.toContain("secret-value");
    expect(await getSecret(t.pool, { name: "anthropic.api_key", key: TEST_KEY })).toBe("sk-ant-secret-value");
    const list = await listSecrets(t.pool);
    expect(JSON.stringify(list)).not.toContain("secret-value");
    expect(list.map((s) => s.name)).toContain("anthropic.api_key");
  });

  it("rotate in place, prefer a venture value over the global one, and audit every change", async () => {
    const [v] = await t.pool<{ id: string }[]>`select id from os.ventures limit 1`;
    await setSecret(t.pool, { name: "smtp.password", value: "global", key: TEST_KEY, actorId: "u1" });
    await setSecret(t.pool, { name: "smtp.password", value: "venture", ventureId: v.id, key: TEST_KEY, actorId: "u1" });
    await setSecret(t.pool, { name: "smtp.password", value: "venture-2", ventureId: v.id, key: TEST_KEY, actorId: "u1" });
    expect(await getSecret(t.pool, { name: "smtp.password", ventureId: v.id, key: TEST_KEY })).toBe("venture-2");
    expect(await getSecret(t.pool, { name: "smtp.password", key: TEST_KEY })).toBe("global");
    expect(await deleteSecret(t.pool, { name: "smtp.password", ventureId: v.id, actorId: "u1" })).toBe(true);
    expect(await getSecret(t.pool, { name: "smtp.password", ventureId: v.id, key: TEST_KEY })).toBe("global");
    const actions = await t.pool`select action from os.audit_log where entity_id = 'smtp.password' order by id`;
    expect(actions.map((a) => a.action)).toEqual(["secret.created", "secret.created", "secret.rotated", "secret.deleted"]);
    expect(JSON.stringify(await t.pool`select detail from os.audit_log`)).not.toContain("venture-2");
  });

  it("refuse bad names and empty values", async () => {
    await expect(setSecret(t.pool, { name: "Bad Name", value: "x", key: TEST_KEY, actorId: "u" })).rejects.toThrow();
    await expect(setSecret(t.pool, { name: "ok", value: "", key: TEST_KEY, actorId: "u" })).rejects.toThrow();
  });
});

describe("rate limit", () => {
  it("allows up to the limit within a window", async () => {
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await hitRateLimit(t.pool, "test:key", 3, 60));
    expect(results).toEqual([true, true, true, false]);
  });
});

describe("health", () => {
  it("is degraded when the worker has never run, then ok, then degraded on dead jobs", async () => {
    let h = await checkHealth(t.pool);
    expect(h.status).toBe("degraded");
    expect(h.problems).toContain("The worker has never run");
    await t.pool`insert into os.worker_ticks (driver, started_at, finished_at) values ('test', now(), now())`;
    h = await checkHealth(t.pool);
    expect(h.status).toBe("ok");
    expect(h.database.ok).toBe(true);
    await enqueue(t.pool, { queue: "test.x", maxAttempts: 1 });
    const [job] = await claim(t.pool, 1);
    await fail(t.pool, job, new Error("nope"));
    h = await checkHealth(t.pool);
    expect(h.status).toBe("degraded");
    expect(h.problems.join(" ")).toMatch(/failed permanently/);
  });
});
