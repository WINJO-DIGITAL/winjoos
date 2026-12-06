import { describe, expect, it } from "vitest";
import { decrypt, encrypt, randomToken, safeEqual, sha256 } from "@/lib/crypto";
import { log, REDACTED, redact, setLogSink } from "@/lib/log";
import { totpCode } from "@/modules/platform";
import { newTotpSecret, verifyTotp } from "@/modules/platform/totp";

const key = Buffer.alloc(32, 1);

describe("field encryption", () => {
  it("round-trips and never contains the plaintext", () => {
    const enc = encrypt("sk-live-very-secret", key);
    expect(enc.toString("utf8")).not.toContain("very-secret");
    expect(decrypt(enc, key)).toBe("sk-live-very-secret");
  });
  it("uses a fresh IV each time", () => {
    expect(encrypt("same", key).equals(encrypt("same", key))).toBe(false);
  });
  it("detects tampering and the wrong key", () => {
    const enc = encrypt("value", key);
    enc[enc.length - 1] ^= 1;
    expect(() => decrypt(enc, key)).toThrow();
    expect(() => decrypt(encrypt("value", key), Buffer.alloc(32, 2))).toThrow();
  });
  it("refuses a key of the wrong length", () => {
    expect(() => encrypt("x", Buffer.alloc(16))).toThrow();
  });
  it("makes 256-bit tokens and stable hashes", () => {
    expect(Buffer.from(randomToken(), "base64url")).toHaveLength(32);
    expect(sha256("a").equals(sha256("a"))).toBe(true);
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
  });
});

describe("log redaction", () => {
  it("removes values under sensitive keys at any depth", () => {
    const out = redact({ user: "a", password: "p", nested: { apiKey: "k", list: [{ token: "t", ok: 1 }] }, CRON_SECRET: "c" }) as never;
    expect(out).toEqual({ user: "a", password: REDACTED, nested: { apiKey: REDACTED, list: [{ token: REDACTED, ok: 1 }] }, CRON_SECRET: REDACTED });
  });
  it("never writes a secret to the log stream", () => {
    const lines: string[] = [];
    const prev = setLogSink((l) => lines.push(l));
    try {
      log.info("test", { password: "hunter2-hunter2", authorization: "Bearer abc123", value_enc: Buffer.from("x") });
    } finally {
      setLogSink(prev);
    }
    expect(lines.join("\n")).not.toMatch(/hunter2|abc123/);
  });
});

describe("TOTP", () => {
  it("accepts the current code and one step of drift, not two", () => {
    const secret = newTotpSecret();
    const now = Date.UTC(2026, 11, 6, 12, 0, 15);
    const step = Math.floor(now / 30_000);
    expect(verifyTotp(secret, totpCode(secret, now), now)).toBe(step);
    expect(verifyTotp(secret, totpCode(secret, now - 30_000), now)).toBe(step - 1);
    expect(verifyTotp(secret, totpCode(secret, now - 90_000), now)).toBeNull();
    expect(verifyTotp(secret, "12345", now)).toBeNull();
    expect(verifyTotp(secret, "abcdef", now)).toBeNull();
  });
});
