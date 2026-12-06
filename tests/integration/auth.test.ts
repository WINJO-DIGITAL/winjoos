import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  beginTotpSetup, confirmTotpSetup, createUser, getSession, remainingRecoveryCodes, revokeAllSessions, signIn, signOut,
  totpCode, verifySecondFactor, SIGN_IN_IP_LIMIT,
} from "@/modules/platform";
import { createTestDb, TEST_KEY, type TestDb } from "../support/db";

let t: TestDb;
const PASSWORD = "correct horse battery staple";
let ipCounter = 0;
/** A different network for each sign-in, so the per-IP limit only bites in the test about it. */
const ip = () => `10.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}.1`;

beforeAll(async () => { t = await createTestDb(); });
afterAll(async () => { await t.drop(); });

async function newUser(email: string, role: "owner" | "viewer" = "owner") {
  return createUser(t.pool, { email, displayName: "Test Person", password: PASSWORD, ventureSlug: "winjo-digital", role, actor: { type: "system" } });
}

/** Signs in and completes TOTP enrolment; returns the active token and the secret. */
async function enrol(email: string) {
  const r = await signIn(t.pool, { email, password: PASSWORD, ip: ip() });
  if (!r.ok) throw new Error(r.reason);
  const setup = await beginTotpSetup(t.pool, TEST_KEY, r.token);
  const confirmed = await confirmTotpSetup(t.pool, TEST_KEY, r.token, totpCode(setup!.secret));
  if (!confirmed.ok) throw new Error(confirmed.reason);
  return { token: confirmed.token, secret: setup!.secret, recoveryCodes: confirmed.recoveryCodes };
}

describe("user creation", () => {
  it("refuses weak passwords and duplicate emails", async () => {
    await expect(createUser(t.pool, { email: "weak@winjo.test", displayName: "W", password: "short", ventureSlug: "winjo-digital", role: "owner", actor: { type: "system" } }))
      .rejects.toThrow(/12 characters/);
    await newUser("dup@winjo.test");
    await expect(newUser("DUP@winjo.test")).rejects.toThrow();
  });

  it("stores an argon2id hash, never the password", async () => {
    await newUser("hash@winjo.test");
    const [u] = await t.pool`select password_hash from os.users where email = 'hash@winjo.test'`;
    expect(u.password_hash).toMatch(/^\$argon2id\$/);
    expect(u.password_hash).not.toContain(PASSWORD);
  });
});

describe("sign-in requires a second factor", () => {
  it("first sign-in must enrol an authenticator before anything else", async () => {
    await newUser("first@winjo.test");
    const r = await signIn(t.pool, { email: "first@winjo.test", password: PASSWORD, ip: ip() });
    expect(r).toMatchObject({ ok: true, stage: "mfa_setup" });
    const pending = await getSession(t.pool, r.ok ? r.token : "");
    expect(pending?.stage).toBe("mfa_setup");
    // A pending session cannot be used as a verify session either.
    expect(await verifySecondFactor(t.pool, TEST_KEY, r.ok ? r.token : "", "000000")).toEqual({ ok: false, reason: "expired" });
  });

  it("enrolment gives an active session, 10 recovery codes, and retires the pre-auth token", async () => {
    await newUser("enrol@winjo.test");
    const r = await signIn(t.pool, { email: "enrol@winjo.test", password: PASSWORD, ip: ip() });
    const preToken = r.ok ? r.token : "";
    const setup = await beginTotpSetup(t.pool, TEST_KEY, preToken);
    expect(setup?.uri).toMatch(/^otpauth:\/\/totp\/WINJO%20OS:enrol%40winjo\.test\?/);
    expect((await confirmTotpSetup(t.pool, TEST_KEY, preToken, "000000")).ok).toBe(false);
    const ok = await confirmTotpSetup(t.pool, TEST_KEY, preToken, totpCode(setup!.secret));
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.recoveryCodes).toHaveLength(10);
    expect(new Set(ok.recoveryCodes).size).toBe(10);
    expect(ok.token).not.toBe(preToken);
    expect(await getSession(t.pool, preToken)).toBeNull();
    const active = await getSession(t.pool, ok.token);
    expect(active).toMatchObject({ stage: "active", role: "owner", user: { email: "enrol@winjo.test" } });
    const [enc] = await t.pool<{ totp_secret_enc: Buffer }[]>`select totp_secret_enc from os.users where email = 'enrol@winjo.test'`;
    expect(enc.totp_secret_enc.toString("latin1")).not.toContain(setup!.secret);
  });

  it("later sign-ins need a current code, and the same code cannot be used twice", async () => {
    await newUser("later@winjo.test");
    const { secret } = await enrol("later@winjo.test");
    const r1 = await signIn(t.pool, { email: "later@winjo.test", password: PASSWORD, ip: ip() });
    expect(r1).toMatchObject({ ok: true, stage: "mfa_verify" });
    // The enrolment code's step is already used; wait for a fresh step if needed by using the next window's code.
    const code = totpCode(secret, Date.now() + 30_000);
    const v1 = await verifySecondFactor(t.pool, TEST_KEY, r1.ok ? r1.token : "", code);
    expect(v1.ok).toBe(true);
    const r2 = await signIn(t.pool, { email: "later@winjo.test", password: PASSWORD, ip: ip() });
    const replay = await verifySecondFactor(t.pool, TEST_KEY, r2.ok ? r2.token : "", code);
    expect(replay).toEqual({ ok: false, reason: "invalid" });
    const [audit] = await t.pool`select detail from os.audit_log where action = 'auth.failed' order by id desc limit 1`;
    expect(audit.detail.reason).toBe("totp_replay");
  });

  it("each recovery code works once", async () => {
    await newUser("recover@winjo.test");
    const { recoveryCodes } = await enrol("recover@winjo.test");
    const r1 = await signIn(t.pool, { email: "recover@winjo.test", password: PASSWORD, ip: ip() });
    expect((await verifySecondFactor(t.pool, TEST_KEY, r1.ok ? r1.token : "", recoveryCodes[0].toLowerCase())).ok).toBe(true);
    const r2 = await signIn(t.pool, { email: "recover@winjo.test", password: PASSWORD, ip: ip() });
    expect(await verifySecondFactor(t.pool, TEST_KEY, r2.ok ? r2.token : "", recoveryCodes[0])).toEqual({ ok: false, reason: "invalid" });
    const [u] = await t.pool`select id from os.users where email = 'recover@winjo.test'`;
    expect(await remainingRecoveryCodes(t.pool, u.id)).toBe(9);
  });
});

describe("brute-force protection", () => {
  it("gives the same answer for an unknown email and a wrong password", async () => {
    await newUser("known@winjo.test");
    expect(await signIn(t.pool, { email: "nobody@winjo.test", password: PASSWORD, ip: ip() })).toEqual({ ok: false, reason: "invalid" });
    expect(await signIn(t.pool, { email: "known@winjo.test", password: "wrong password here", ip: ip() })).toEqual({ ok: false, reason: "invalid" });
  });

  it("locks the account after 5 failures, even with the right password", async () => {
    await newUser("lock@winjo.test");
    for (let i = 0; i < 5; i++) await signIn(t.pool, { email: "lock@winjo.test", password: "wrong password here", ip: ip() });
    expect(await signIn(t.pool, { email: "lock@winjo.test", password: PASSWORD, ip: ip() })).toEqual({ ok: false, reason: "locked" });
    const actions = await t.pool`select action from os.audit_log where actor_id = (select id::text from os.users where email = 'lock@winjo.test') order by id`;
    expect(actions.map((a) => a.action).slice(-2)).toEqual(["auth.failed", "auth.locked"]);
  });

  it("wrong second-factor codes count towards the lockout and end the pending session", async () => {
    await newUser("lock2@winjo.test");
    await enrol("lock2@winjo.test");
    const r = await signIn(t.pool, { email: "lock2@winjo.test", password: PASSWORD, ip: ip() });
    const token = r.ok ? r.token : "";
    for (let i = 0; i < 4; i++) expect((await verifySecondFactor(t.pool, TEST_KEY, token, "000000")).ok).toBe(false);
    expect(await verifySecondFactor(t.pool, TEST_KEY, token, "000001")).toEqual({ ok: false, reason: "invalid" });
    expect(await getSession(t.pool, token)).toBeNull(); // locked: pending session revoked
  });

  it("limits sign-in attempts per network", async () => {
    const fixed = "192.0.2.77";
    const results = [];
    for (let i = 0; i < SIGN_IN_IP_LIMIT + 1; i++) results.push(await signIn(t.pool, { email: "x@winjo.test", password: "nope nope nope", ip: fixed }));
    expect(results.at(-1)).toEqual({ ok: false, reason: "rate_limited" });
    expect(results.at(-2)).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("sessions", () => {
  it("sign-out and revoke-all end sessions", async () => {
    await newUser("out@winjo.test");
    const { token } = await enrol("out@winjo.test");
    await signOut(t.pool, token);
    expect(await getSession(t.pool, token)).toBeNull();
    const second = await enrol2("out@winjo.test");
    const [u] = await t.pool`select id from os.users where email = 'out@winjo.test'`;
    expect(await revokeAllSessions(t.pool, u.id, u.id)).toBeGreaterThan(0);
    expect(await getSession(t.pool, second)).toBeNull();
  });

  it("an idle session expires after 12 hours", async () => {
    await newUser("idle@winjo.test");
    const { token } = await enrol("idle@winjo.test");
    const later = new Date(Date.now() + 12 * 3_600_000 + 60_000);
    expect(await getSession(t.pool, token, later)).toBeNull();
    expect(await getSession(t.pool, token)).not.toBeNull();
  });

  it("a disabled user's sessions stop working at once", async () => {
    await newUser("disabled@winjo.test");
    const { token } = await enrol("disabled@winjo.test");
    await t.pool`update os.users set status = 'disabled' where email = 'disabled@winjo.test'`;
    expect(await getSession(t.pool, token)).toBeNull();
  });

  it("garbage tokens resolve to nothing", async () => {
    expect(await getSession(t.pool, "")).toBeNull();
    expect(await getSession(t.pool, "x".repeat(500))).toBeNull();
    expect(await getSession(t.pool, "not-a-real-token")).toBeNull();
  });
});

/** Signs in again with an already-enrolled authenticator, using a recovery-free path. */
async function enrol2(email: string): Promise<string> {
  const r = await signIn(t.pool, { email, password: PASSWORD, ip: ip() });
  const [u] = await t.pool<{ totp_secret_enc: Buffer }[]>`select totp_secret_enc from os.users where email = ${email}`;
  const { decrypt } = await import("@/lib/crypto");
  const secret = decrypt(u.totp_secret_enc, TEST_KEY);
  const v = await verifySecondFactor(t.pool, TEST_KEY, r.ok ? r.token : "", totpCode(secret, Date.now() + 30_000));
  if (!v.ok) throw new Error(v.reason);
  return v.token;
}
