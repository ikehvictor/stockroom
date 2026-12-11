/**
 * Gives the restricted runtime role `stockroom_app` a login and password, so the API can
 * connect as it (APP_DATABASE_URL) instead of as the database owner.
 *
 * Runs on every Render start, after `prisma migrate deploy` (which creates the role NOLOGIN).
 * Connects with DATABASE_URL (the owner) and sets the password from APP_DB_PASSWORD.
 * The password is never printed. Safe to run repeatedly.
 */
import "dotenv/config";
import pg from "pg";

const APP_ROLE = "stockroom_app";

async function main(): Promise<void> {
  const databaseUrl = process.env["DATABASE_URL"]?.trim();
  const password = process.env["APP_DB_PASSWORD"];
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (!password || password.length < 24) {
    throw new Error("APP_DB_PASSWORD is required and must be at least 24 characters");
  }

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    // ALTER ROLE cannot take bind parameters, so quote the password with format(%L) server-side.
    const { rows } = await client.query<{ sql: string }>(
      "SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', $1::text, $2::text) AS sql",
      [APP_ROLE, password],
    );
    const sql = rows[0]?.sql;
    if (!sql) throw new Error("Could not build ALTER ROLE statement");
    await client.query(sql);
    console.log(`Provisioned login for ${APP_ROLE}`);
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  // Print only the message: a pg error never contains the password, but the SQL text would.
  console.error(`Failed to provision ${APP_ROLE}: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
