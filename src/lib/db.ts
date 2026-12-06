import postgres, { type ISql, type Sql } from "postgres";
import { env } from "./env";

/** Anything that can run a query: the pool, a transaction or a reserved connection. */
export type Db = ISql;
export type Pool = Sql;

export type PoolOptions = { max?: number; prepare?: boolean };

/** Every WINJO OS connection uses UTC and identifies itself, so server logs show which app made a query. */
export function createPool(url: string, options: PoolOptions = {}): Sql {
  return postgres(url, {
    max: options.max ?? 5,
    prepare: options.prepare ?? false,
    idle_timeout: 20,
    connect_timeout: 15,
    onnotice: () => {},
    connection: { application_name: "winjo-os", TimeZone: "UTC" },
  });
}

let shared: Sql | undefined;

/** The application's pool, created on first use from DATABASE_URL. */
export function db(): Sql {
  if (!shared) {
    const e = env();
    shared = createPool(e.DATABASE_URL, { max: e.DATABASE_POOL_MAX, prepare: e.DATABASE_PREPARE === "true" });
  }
  return shared;
}
