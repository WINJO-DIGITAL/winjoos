/** Pure rules for sign-in: lockout, session lifetimes, password policy. No I/O, so every edge is unit-tested. */

export const MAX_FAILED_ATTEMPTS = 5;
export const BASE_LOCK_MINUTES = 15;
export const MAX_LOCK_MINUTES = 24 * 60;

/** After the 5th failure the account locks for 15 min, doubling with each further failure, up to a day. */
export function lockMinutesAfter(failedAttempts: number): number | null {
  if (failedAttempts < MAX_FAILED_ATTEMPTS) return null;
  return Math.min(MAX_LOCK_MINUTES, BASE_LOCK_MINUTES * 2 ** (failedAttempts - MAX_FAILED_ATTEMPTS));
}

export const PENDING_SESSION_MINUTES = 10; // between password and second factor
export const IDLE_TIMEOUT_HOURS = 12;
export const ABSOLUTE_TIMEOUT_DAYS = 7;
export const TOUCH_AFTER_MINUTES = 5; // do not write last_seen_at on every request

export type SessionStage = "mfa_setup" | "mfa_verify" | "active";

export function sessionExpiry(stage: SessionStage, now: Date): Date {
  const ms = stage === "active" ? ABSOLUTE_TIMEOUT_DAYS * 86_400_000 : PENDING_SESSION_MINUTES * 60_000;
  return new Date(now.getTime() + ms);
}

export function sessionIsLive(
  s: { stage: SessionStage; expiresAt: Date; lastSeenAt: Date; revokedAt: Date | null },
  now: Date,
): boolean {
  if (s.revokedAt) return false;
  if (s.expiresAt.getTime() <= now.getTime()) return false;
  if (s.stage === "active" && now.getTime() - s.lastSeenAt.getTime() > IDLE_TIMEOUT_HOURS * 3_600_000) return false;
  return true;
}

export function shouldTouch(lastSeenAt: Date, now: Date): boolean {
  return now.getTime() - lastSeenAt.getTime() > TOUCH_AFTER_MINUTES * 60_000;
}

export const MIN_PASSWORD_LENGTH = 12;
const COMMON = new Set([
  "password1234", "passwordpassword", "123456789012", "qwertyuiopas", "letmein12345", "welcome12345",
  "iloveyou1234", "adminadmin12", "winjodigital", "winjodigital1", "winjo1234567",
]);

/** Returns the reasons a password is refused; empty means acceptable. */
export function passwordProblems(password: string, email: string): string[] {
  const problems: string[] = [];
  if (password.length < MIN_PASSWORD_LENGTH) problems.push(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
  if (password.length > 256) problems.push("Use at most 256 characters.");
  if (COMMON.has(password.toLowerCase())) problems.push("This password is too common.");
  const local = email.split("@")[0]?.toLowerCase() ?? "";
  if (local.length >= 4 && password.toLowerCase().includes(local)) problems.push("Do not include your email name.");
  if (new Set(password).size < 5) problems.push("Use a less repetitive password.");
  return problems;
}

/** Keep only a coarse network prefix of an IP address: enough for rate limits and alerts, less personal data. */
export function ipPrefix(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const first = ip.split(",")[0].trim();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(first)) return first.split(".").slice(0, 3).join(".") + ".0/24";
  if (first.includes(":")) return first.split(":").slice(0, 3).join(":") + "::/48";
  return null;
}

/** Reduce a user agent to a device class; the full string is not stored. */
export function deviceClass(userAgent: string | null | undefined): string {
  if (!userAgent) return "unknown";
  if (/mobile|iphone|android.+mobile/i.test(userAgent)) return "mobile";
  if (/ipad|tablet|android/i.test(userAgent)) return "tablet";
  return "desktop";
}
