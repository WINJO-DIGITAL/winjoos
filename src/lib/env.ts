import { z } from "zod";

/**
 * Server configuration. Read lazily so that importing a module never fails; the first use of a missing value
 * fails with a message that names it. Nothing here is ever sent to the browser.
 */
const schema = z.object({
  DATABASE_URL: z.string().url("DATABASE_URL must be a postgres:// connection string"),
  /** 32 random bytes, base64. Encrypts secrets and TOTP seeds. Losing it makes stored secrets unreadable. */
  WINJO_OS_DATA_KEY: z
    .string()
    .refine((v) => Buffer.from(v, "base64").length === 32, "WINJO_OS_DATA_KEY must be 32 bytes, base64-encoded"),
  /** Bearer token that Vercel Cron (or any scheduler) must send to /api/worker/tick. */
  CRON_SECRET: z.string().min(32, "CRON_SECRET must be at least 32 characters"),
  /** Prepared statements break behind transaction poolers (Supabase port 6543). Off unless set to "true". */
  DATABASE_PREPARE: z.enum(["true", "false"]).default("false"),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
});

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

export function env(): Env {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`WINJO OS is not configured: ${problems}`);
  }
  cached = parsed.data;
  return cached;
}

/** For tests that change process.env between cases. */
export function resetEnvCache(): void {
  cached = undefined;
}

export function dataKey(): Buffer {
  return Buffer.from(env().WINJO_OS_DATA_KEY, "base64");
}
