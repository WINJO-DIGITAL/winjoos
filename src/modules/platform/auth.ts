import { randomBytes } from "node:crypto";
import type { Db, Pool } from "@/lib/db";
import { decrypt, encrypt, randomToken, sha256 } from "@/lib/crypto";
import { recordAudit } from "./audit";
import {
  deviceClass, ipPrefix, lockMinutesAfter, passwordProblems, sessionExpiry, sessionIsLive, shouldTouch,
  type SessionStage,
} from "./domain/auth-rules";
import { isRole, type Role } from "./domain/permissions";
import { dummyHash, hashPassword, verifyPassword } from "./password";
import { hitRateLimit } from "./rate-limit";
import { newTotpSecret, totpUri, verifyTotp } from "./totp";

/**
 * Staff sign-in. Password first (argon2id), then a second factor that every account must have: an authenticator app
 * (TOTP) or a one-time recovery code. A session token is issued after the password, but it can only reach the
 * second-factor screens until it is upgraded; upgrading issues a fresh token so a pre-auth token is never promoted.
 */
export type RequestMeta = { ip?: string | null; userAgent?: string | null };

export type SessionInfo = {
  sessionId: string;
  stage: SessionStage;
  user: { id: string; email: string; displayName: string };
  ventureId: string | null;
  role: Role | null;
};

export const SIGN_IN_IP_LIMIT = 30; // per 15 minutes per network prefix
const RECOVERY_CODES = 10;

// ───────────────────────────── users ─────────────────────────────

export async function createUser(
  pool: Pool,
  args: { email: string; displayName: string; password: string; ventureSlug: string; role: Role; actor: { type: "user" | "system"; id?: string } },
): Promise<string> {
  const email = args.email.trim().toLowerCase();
  const problems = passwordProblems(args.password, email);
  if (problems.length) throw new Error(problems.join(" "));
  const passwordHash = await hashPassword(args.password);
  return pool.begin(async (tx) => {
    const [venture] = await tx<{ id: string }[]>`select id from os.ventures where slug = ${args.ventureSlug}`;
    if (!venture) throw new Error(`No venture called ${args.ventureSlug}`);
    const [user] = await tx<{ id: string }[]>`
      insert into os.users (email, display_name, password_hash) values (${email}, ${args.displayName.trim()}, ${passwordHash})
      returning id`;
    await tx`insert into os.memberships (user_id, venture_id, role) values (${user.id}, ${venture.id}, ${args.role})`;
    await recordAudit(tx, {
      actorType: args.actor.type, actorId: args.actor.id ?? null, ventureId: venture.id, action: "user.created",
      entityType: "user", entityId: user.id, detail: { role: args.role },
    });
    return user.id;
  });
}

// ───────────────────────────── sessions ─────────────────────────────

async function issueSession(sql: Db, userId: string, stage: SessionStage, meta: RequestMeta): Promise<string> {
  const token = randomToken();
  const [membership] = await sql<{ venture_id: string }[]>`
    select venture_id from os.memberships where user_id = ${userId} order by created_at limit 1`;
  await sql`
    insert into os.sessions (user_id, token_hash, stage, venture_id, expires_at, ip_prefix, device_class)
    values (${userId}, ${sha256(token)}, ${stage}, ${membership?.venture_id ?? null},
            ${sessionExpiry(stage, new Date())}::timestamptz, ${ipPrefix(meta.ip)}, ${deviceClass(meta.userAgent)})`;
  return token;
}

type SessionRow = {
  id: string; stage: SessionStage; expires_at: Date; last_seen_at: Date; revoked_at: Date | null; venture_id: string | null;
  user_id: string; email: string; display_name: string; status: string; role: string | null;
};

async function loadSession(sql: Db, token: string): Promise<SessionRow | null> {
  if (!token || token.length > 100) return null;
  const rows = await sql<SessionRow[]>`
    select s.id, s.stage, s.expires_at, s.last_seen_at, s.revoked_at, s.venture_id,
           u.id as user_id, u.email, u.display_name, u.status, m.role
    from os.sessions s
    join os.users u on u.id = s.user_id
    left join os.memberships m on m.user_id = u.id and m.venture_id = s.venture_id
    where s.token_hash = ${sha256(token)}`;
  return rows[0] ?? null;
}

/** Resolves a cookie token to a live session, or null. Slides `last_seen_at` at most every 5 minutes. */
export async function getSession(pool: Pool, token: string | null | undefined, now = new Date()): Promise<SessionInfo | null> {
  if (!token) return null;
  const s = await loadSession(pool, token);
  if (!s || s.status !== "active") return null;
  if (!sessionIsLive({ stage: s.stage, expiresAt: s.expires_at, lastSeenAt: s.last_seen_at, revokedAt: s.revoked_at }, now)) return null;
  if (shouldTouch(s.last_seen_at, now)) await pool`update os.sessions set last_seen_at = now() where id = ${s.id}`;
  return {
    sessionId: s.id,
    stage: s.stage,
    user: { id: s.user_id, email: s.email, displayName: s.display_name },
    ventureId: s.venture_id,
    role: isRole(s.role) ? s.role : null,
  };
}

export async function signOut(pool: Pool, token: string): Promise<void> {
  await pool.begin(async (tx) => {
    const rows = await tx<{ id: string; user_id: string }[]>`
      update os.sessions set revoked_at = now() where token_hash = ${sha256(token)} and revoked_at is null returning id, user_id`;
    if (rows.length) {
      await recordAudit(tx, { actorType: "user", actorId: rows[0].user_id, action: "auth.signed_out", entityType: "session", entityId: rows[0].id });
    }
  });
}

/** Signs a user out everywhere, for example after a password change or a suspected leak. */
export async function revokeAllSessions(pool: Pool, userId: string, actorId: string): Promise<number> {
  return pool.begin(async (tx) => {
    const res = await tx`update os.sessions set revoked_at = now() where user_id = ${userId} and revoked_at is null`;
    await recordAudit(tx, { actorType: "user", actorId, action: "auth.sessions_revoked", entityType: "user", entityId: userId, detail: { count: res.count } });
    return res.count;
  });
}

// ───────────────────────────── password step ─────────────────────────────

export type SignInResult =
  | { ok: true; token: string; stage: Exclude<SessionStage, "active"> }
  | { ok: false; reason: "invalid" | "locked" | "rate_limited" };

type UserRow = {
  id: string; email: string; password_hash: string; status: string; failed_attempts: number;
  locked_until: Date | null; totp_enabled_at: Date | null;
};

async function registerFailure(sql: Db, user: Pick<UserRow, "id">, meta: RequestMeta, reason: string): Promise<void> {
  const [row] = await sql<{ failed_attempts: number }[]>`
    update os.users set failed_attempts = failed_attempts + 1 where id = ${user.id} returning failed_attempts`;
  const minutes = lockMinutesAfter(row.failed_attempts);
  if (minutes) {
    await sql`update os.users set locked_until = now() + make_interval(mins => ${minutes}) where id = ${user.id}`;
    await sql`update os.sessions set revoked_at = now() where user_id = ${user.id} and stage <> 'active' and revoked_at is null`;
  }
  await recordAudit(sql, {
    actorType: "user", actorId: user.id, action: minutes ? "auth.locked" : "auth.failed", entityType: "user", entityId: user.id,
    detail: { reason, failedAttempts: row.failed_attempts, lockedMinutes: minutes }, ipPrefix: ipPrefix(meta.ip),
  });
}

export async function signIn(pool: Pool, args: { email: string; password: string } & RequestMeta): Promise<SignInResult> {
  const prefix = ipPrefix(args.ip) ?? "unknown";
  if (!(await hitRateLimit(pool, `signin:${prefix}`, SIGN_IN_IP_LIMIT, 900))) return { ok: false, reason: "rate_limited" };

  const email = args.email.trim().toLowerCase();
  const [user] = await pool<UserRow[]>`
    select id, email, password_hash, status, failed_attempts, locked_until, totp_enabled_at from os.users where email = ${email}`;

  if (!user) {
    await verifyPassword(await dummyHash(), args.password);
    return { ok: false, reason: "invalid" };
  }
  if (user.locked_until && user.locked_until.getTime() > Date.now()) return { ok: false, reason: "locked" };

  const passwordOk = await verifyPassword(user.password_hash, args.password);
  if (!passwordOk || user.status !== "active") {
    await pool.begin((tx) => registerFailure(tx, user, args, passwordOk ? "disabled" : "password"));
    return { ok: false, reason: "invalid" };
  }

  const stage = user.totp_enabled_at ? "mfa_verify" : "mfa_setup";
  const token = await pool.begin((tx) => issueSession(tx, user.id, stage, args));
  return { ok: true, token, stage };
}

// ───────────────────────────── second factor ─────────────────────────────

/** Starts (or restarts) authenticator enrolment for a session that has passed the password step. */
export async function beginTotpSetup(pool: Pool, key: Buffer, token: string): Promise<{ secret: string; uri: string } | null> {
  const session = await getSession(pool, token);
  if (!session || session.stage !== "mfa_setup") return null;
  const secret = newTotpSecret();
  await pool`update os.users set totp_secret_enc = ${encrypt(secret, key)} where id = ${session.user.id} and totp_enabled_at is null`;
  return { secret, uri: totpUri(secret, session.user.email) };
}

function newRecoveryCodes(): string[] {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from({ length: RECOVERY_CODES }, () => {
    const bytes = randomBytes(12);
    const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
    return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
  });
}

function normaliseRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

async function upgrade(sql: Db, sessionId: string, userId: string, meta: RequestMeta): Promise<string> {
  await sql`update os.sessions set revoked_at = now() where id = ${sessionId}`;
  await sql`update os.users set failed_attempts = 0, locked_until = null where id = ${userId}`;
  return issueSession(sql, userId, "active", meta);
}

export type SecondFactorResult = { ok: true; token: string } | { ok: false; reason: "invalid" | "locked" | "expired" };

/** Confirms enrolment with a first code. Returns the new active token and recovery codes, shown once. */
export async function confirmTotpSetup(
  pool: Pool, key: Buffer, token: string, code: string, meta: RequestMeta = {},
): Promise<(SecondFactorResult & { ok: true; recoveryCodes: string[] }) | (SecondFactorResult & { ok: false })> {
  const session = await getSession(pool, token);
  if (!session || session.stage !== "mfa_setup") return { ok: false, reason: "expired" };
  return pool.begin(async (tx) => {
    const [user] = await tx<{ totp_secret_enc: Buffer | null; totp_enabled_at: Date | null }[]>`
      select totp_secret_enc, totp_enabled_at from os.users where id = ${session.user.id} for update`;
    if (!user?.totp_secret_enc || user.totp_enabled_at) return { ok: false as const, reason: "expired" as const };
    const step = verifyTotp(decrypt(user.totp_secret_enc, key), code);
    if (step === null) {
      await registerFailure(tx, { id: session.user.id }, meta, "totp_setup");
      return { ok: false as const, reason: "invalid" as const };
    }
    const codes = newRecoveryCodes();
    await tx`delete from os.recovery_codes where user_id = ${session.user.id}`;
    for (const c of codes) {
      await tx`insert into os.recovery_codes (user_id, code_hash) values (${session.user.id}, ${sha256(normaliseRecoveryCode(c))})`;
    }
    await tx`update os.users set totp_enabled_at = now(), totp_last_step = ${step} where id = ${session.user.id}`;
    await recordAudit(tx, { actorType: "user", actorId: session.user.id, action: "auth.totp_enabled", entityType: "user", entityId: session.user.id, ipPrefix: ipPrefix(meta.ip) });
    const next = await upgrade(tx, session.sessionId, session.user.id, meta);
    return { ok: true as const, token: next, recoveryCodes: codes };
  });
}

/** The second step of every later sign-in: an authenticator code, or a recovery code (each works once). */
export async function verifySecondFactor(pool: Pool, key: Buffer, token: string, code: string, meta: RequestMeta = {}): Promise<SecondFactorResult> {
  const session = await getSession(pool, token);
  if (!session || session.stage !== "mfa_verify") return { ok: false, reason: "expired" };
  return pool.begin(async (tx) => {
    const [user] = await tx<{ totp_secret_enc: Buffer | null; totp_last_step: string | null; locked_until: Date | null }[]>`
      select totp_secret_enc, totp_last_step::text, locked_until from os.users where id = ${session.user.id} for update`;
    if (!user?.totp_secret_enc) return { ok: false as const, reason: "expired" as const };
    if (user.locked_until && user.locked_until.getTime() > Date.now()) return { ok: false as const, reason: "locked" as const };

    const trimmed = code.trim();
    if (/^\d[\d\s]{5,7}$/.test(trimmed)) {
      const step = verifyTotp(decrypt(user.totp_secret_enc, key), trimmed);
      const replay = step !== null && user.totp_last_step !== null && step <= Number(user.totp_last_step);
      if (step !== null && !replay) {
        await tx`update os.users set totp_last_step = ${step} where id = ${session.user.id}`;
        await recordAudit(tx, { actorType: "user", actorId: session.user.id, action: "auth.signed_in", entityType: "user", entityId: session.user.id, detail: { factor: "totp" }, ipPrefix: ipPrefix(meta.ip) });
        return { ok: true as const, token: await upgrade(tx, session.sessionId, session.user.id, meta) };
      }
      await registerFailure(tx, { id: session.user.id }, meta, replay ? "totp_replay" : "totp");
      return { ok: false as const, reason: "invalid" as const };
    }

    const used = await tx`
      update os.recovery_codes set used_at = now()
      where user_id = ${session.user.id} and code_hash = ${sha256(normaliseRecoveryCode(trimmed))} and used_at is null`;
    if (used.count === 1) {
      await recordAudit(tx, { actorType: "user", actorId: session.user.id, action: "auth.recovery_code_used", entityType: "user", entityId: session.user.id, ipPrefix: ipPrefix(meta.ip) });
      return { ok: true as const, token: await upgrade(tx, session.sessionId, session.user.id, meta) };
    }
    await registerFailure(tx, { id: session.user.id }, meta, "recovery_code");
    return { ok: false as const, reason: "invalid" as const };
  });
}

export async function remainingRecoveryCodes(pool: Pool, userId: string): Promise<number> {
  const [row] = await pool<{ n: number }[]>`select count(*)::int as n from os.recovery_codes where user_id = ${userId} and used_at is null`;
  return row.n;
}
