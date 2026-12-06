import type { Db } from "@/lib/db";

/**
 * Fixed-window counter in Postgres. Returns whether this hit is within the limit. Works across serverless instances
 * because the count lives in the database.
 */
export async function hitRateLimit(sql: Db, key: string, limit: number, windowSeconds: number): Promise<boolean> {
  const [row] = await sql<{ hits: number }[]>`
    insert into os.rate_limits (key, window_start, hits)
    values (${key}, to_timestamp(floor(extract(epoch from now()) / ${windowSeconds}) * ${windowSeconds}), 1)
    on conflict (key, window_start) do update set hits = os.rate_limits.hits + 1
    returning hits`;
  return row.hits <= limit;
}
