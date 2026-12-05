/** Database handle shared by node-postgres (service) and PGlite (tests). */
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import * as schema from "./schema.js";

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export function createDb(url: string): { db: Db; close: () => Promise<void> } {
  // Remote databases need TLS explicitly (a tunneled connection can otherwise fail or
  // run without it); the timeouts turn a hung connection into an error instead of a
  // request that never finishes.
  const local = /(^|\/\/)(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/.test(url);
  const pool = new pg.Pool({
    connectionString: url,
    ssl: local ? undefined : { rejectUnauthorized: true },
    max: 10,
    connectionTimeoutMillis: 10_000,
  });
  return { db: drizzle(pool, { schema }), close: () => pool.end() };
}
