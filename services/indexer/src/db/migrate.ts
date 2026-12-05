/** Applies pending forward-only migrations, then exits. Run before the service starts. */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { z } from "zod";
import { MIGRATIONS_FOLDER } from "./migrations.js";

const { DATABASE_URL } = z.object({ DATABASE_URL: z.string().min(1) }).parse(process.env);
const pool = new pg.Pool({ connectionString: DATABASE_URL });
// The container runs this before starting the API, so with two replicas both would
// migrate at once. The advisory lock serializes them: the second waits, then finds
// the schema already migrated instead of racing the first.
const MIGRATION_LOCK = "kinlock-indexer-migrations";
try {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [MIGRATION_LOCK]);
    try {
      await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
      console.log("migrations applied");
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [MIGRATION_LOCK]);
    }
  } finally {
    client.release();
  }
} finally {
  await pool.end();
}
