import { Secret, TOTP } from "otpauth";

/**
 * Time-based one-time passwords (RFC 6238): 6 digits, 30-second steps, SHA-1, as every authenticator app expects.
 * One step either side is accepted for clock drift. The step that was used is returned so the caller can refuse
 * the same code twice (replay).
 */
const PERIOD = 30;

export function newTotpSecret(): string {
  return new Secret({ size: 20 }).base32;
}

function totpFor(secretBase32: string, label: string): TOTP {
  return new TOTP({ issuer: "WINJO OS", label, algorithm: "SHA1", digits: 6, period: PERIOD, secret: Secret.fromBase32(secretBase32) });
}

export function totpUri(secretBase32: string, label: string): string {
  return totpFor(secretBase32, label).toString();
}

/** Returns the time step the code belongs to, or null if it is not valid now. */
export function verifyTotp(secretBase32: string, code: string, now = Date.now()): number | null {
  const clean = code.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(clean)) return null;
  const delta = totpFor(secretBase32, "x").validate({ token: clean, timestamp: now, window: 1 });
  if (delta === null) return null;
  return Math.floor(now / 1000 / PERIOD) + delta;
}

export function totpCode(secretBase32: string, now = Date.now()): string {
  return totpFor(secretBase32, "x").generate({ timestamp: now });
}
