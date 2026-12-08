/**
 * Creates the first company and Administrator on an empty environment (staging), so
 * someone can sign in before there is a screen for managing users.
 *
 * Runs on every Render start. Does nothing unless BOOTSTRAP_ADMIN_LOGIN and
 * BOOTSTRAP_ADMIN_PASSWORD_HASH are set. Takes an argon2id hash, never a password, so no
 * password is stored in Render or in the repo. Never changes a user that already exists.
 */
import "dotenv/config";
import { pathToFileURL } from "node:url";
import pg from "pg";

const DEFAULT_COMPANY = "Staging Company";

export interface BootstrapAdminInput {
  login: string;
  passwordHash: string;
  companyName: string;
}

/** Reads the bootstrap settings; returns null when bootstrapping is not configured. */
export function readBootstrapInput(env: NodeJS.ProcessEnv): BootstrapAdminInput | null {
  const login = env["BOOTSTRAP_ADMIN_LOGIN"]?.trim();
  const passwordHash = env["BOOTSTRAP_ADMIN_PASSWORD_HASH"]?.trim();
  if (!login && !passwordHash) return null;
  if (!login || !passwordHash) {
    throw new Error("Set both BOOTSTRAP_ADMIN_LOGIN and BOOTSTRAP_ADMIN_PASSWORD_HASH, or neither");
  }
  if (!passwordHash.startsWith("$argon2id$")) {
    throw new Error("BOOTSTRAP_ADMIN_PASSWORD_HASH must be an argon2id hash, not a password");
  }
  return { login, passwordHash, companyName: env["BOOTSTRAP_COMPANY_NAME"]?.trim() || DEFAULT_COMPANY };
}

/** Creates the company and admin if the login does not exist yet. Returns what happened. */
export async function bootstrapAdmin(
  client: pg.ClientBase,
  input: BootstrapAdminInput,
): Promise<"created" | "exists"> {
  await client.query("BEGIN");
  try {
    // Serialise concurrent starts so two instances cannot both create the user.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('stockroom.bootstrap_admin'))");
    const existing = await client.query("SELECT 1 FROM app_user WHERE login = $1", [input.login]);
    if (existing.rowCount) {
      await client.query("COMMIT");
      return "exists";
    }
    const company = await client.query<{ id: string }>(
      `INSERT INTO "Company" (id, name) VALUES (gen_random_uuid()::text, $1) RETURNING id`,
      [input.companyName],
    );
    await client.query(
      `INSERT INTO app_user (id, company_id, name, login, password_hash, role)
       VALUES (gen_random_uuid()::text, $1, 'Staging Administrator', $2, $3, 'ADMINISTRATOR')`,
      [company.rows[0]?.id, input.login, input.passwordHash],
    );
    await client.query("COMMIT");
    return "created";
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

async function main(): Promise<void> {
  const input = readBootstrapInput(process.env);
  if (!input) {
    console.log("Bootstrap admin not configured; skipping");
    return;
  }
  const databaseUrl = process.env["DATABASE_URL"]?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const result = await bootstrapAdmin(client, input);
    console.log(`Bootstrap admin ${input.login}: ${result}`);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(`Bootstrap admin failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
