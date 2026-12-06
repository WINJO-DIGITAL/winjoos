import { describe, expect, it } from "vitest";
import {
  deviceClass, ipPrefix, lockMinutesAfter, passwordProblems, retryDelayMs, sessionExpiry, sessionIsLive, shouldTouch,
} from "@/modules/platform";

describe("retry backoff", () => {
  it("doubles from 30 s and caps at 6 h, within ±20% jitter", () => {
    expect(retryDelayMs(1, () => 0.5)).toBe(30_000);
    expect(retryDelayMs(2, () => 0.5)).toBe(60_000);
    expect(retryDelayMs(5, () => 0.5)).toBe(480_000);
    expect(retryDelayMs(40, () => 0.5)).toBe(6 * 3_600_000);
    expect(retryDelayMs(1, () => 0)).toBe(24_000);
    expect(retryDelayMs(1, () => 0.999999)).toBeLessThanOrEqual(36_000);
    expect(retryDelayMs(40, () => 0.999)).toBe(6 * 3_600_000);
  });
});

describe("lockout", () => {
  it("locks from the 5th failure, doubling, capped at a day", () => {
    expect(lockMinutesAfter(4)).toBeNull();
    expect(lockMinutesAfter(5)).toBe(15);
    expect(lockMinutesAfter(6)).toBe(30);
    expect(lockMinutesAfter(30)).toBe(1440);
  });
});

describe("sessions", () => {
  const now = new Date("2026-12-06T12:00:00Z");
  it("pending sessions last 10 minutes, active ones 7 days", () => {
    expect(sessionExpiry("mfa_verify", now).getTime() - now.getTime()).toBe(10 * 60_000);
    expect(sessionExpiry("active", now).getTime() - now.getTime()).toBe(7 * 86_400_000);
  });
  it("expires on revocation, absolute expiry and 12 h idle", () => {
    const base = { stage: "active" as const, expiresAt: new Date(now.getTime() + 1000), lastSeenAt: now, revokedAt: null };
    expect(sessionIsLive(base, now)).toBe(true);
    expect(sessionIsLive({ ...base, revokedAt: now }, now)).toBe(false);
    expect(sessionIsLive({ ...base, expiresAt: now }, now)).toBe(false);
    expect(sessionIsLive({ ...base, lastSeenAt: new Date(now.getTime() - 12 * 3_600_000 - 1) }, now)).toBe(false);
    expect(sessionIsLive({ ...base, lastSeenAt: new Date(now.getTime() - 12 * 3_600_000 + 1000) }, now)).toBe(true);
  });
  it("touches last_seen at most every 5 minutes", () => {
    expect(shouldTouch(new Date(now.getTime() - 4 * 60_000), now)).toBe(false);
    expect(shouldTouch(new Date(now.getTime() - 6 * 60_000), now)).toBe(true);
  });
});

describe("password policy", () => {
  it("accepts a long, varied password", () => {
    expect(passwordProblems("correct horse battery staple", "owner@winjodigital.co.uk")).toEqual([]);
  });
  it("refuses short, common, repetitive or email-based passwords", () => {
    expect(passwordProblems("short", "a@b.co")).toContain("Use at least 12 characters.");
    expect(passwordProblems("password1234", "a@b.co")).toContain("This password is too common.");
    expect(passwordProblems("aaaaaaaaaaaaaaaa", "a@b.co")).toContain("Use a less repetitive password.");
    expect(passwordProblems("johnsmith-is-great", "johnsmith@x.co")).toContain("Do not include your email name.");
  });
});

describe("personal data minimisation", () => {
  it("keeps only a network prefix of IP addresses", () => {
    expect(ipPrefix("81.2.69.160")).toBe("81.2.69.0/24");
    expect(ipPrefix("81.2.69.160, 10.0.0.1")).toBe("81.2.69.0/24");
    expect(ipPrefix("2a00:23c7:1234:5678::1")).toBe("2a00:23c7:1234::/48");
    expect(ipPrefix(null)).toBeNull();
    expect(ipPrefix("garbage")).toBeNull();
  });
  it("reduces user agents to a device class", () => {
    expect(deviceClass("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")).toBe("mobile");
    expect(deviceClass("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("desktop");
    expect(deviceClass(undefined)).toBe("unknown");
  });
});
