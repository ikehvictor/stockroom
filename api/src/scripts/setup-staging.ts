/**
 * Gives an empty staging environment the client's sites and a test login for each role, so
 * the team can run the client's walkthrough and the release has "a test login per role"
 * (Annexure A.4). There is no screen for managing sites and users in Release 1.0.
 *
 * Runs on every Render start, after bootstrap-admin. Does nothing unless SETUP_STAGING is
 * "true" and BOOTSTRAP_ADMIN_LOGIN names an existing Administrator. It works inside that
 * Administrator's company only, never changes a site, location or user that already exists,
 * and gives the test users the Administrator's own password hash (no new secret is stored).
 */
import "dotenv/config";
import { pathToFileURL } from "node:url";
import pg from "pg";

type SiteKind = "YARD" | "SHOWROOM" | "TRANSIT";
type Role = "YARD_SUPERVISOR" | "PURCHASE" | "SHOWROOM_MANAGER" | "SHOWROOM_STAFF" | "VIEWER";

/** Kovai Build Mart's three showrooms and two yards (BRD section 2), and stock on trucks. */
export const CLIENT_SITES: ReadonlyArray<{ code: string; name: string; kind: SiteKind; hasWeighbridge: boolean }> = [
  { code: "GP", name: "Gandhipuram Showroom", kind: "SHOWROOM", hasWeighbridge: false },
  { code: "SC", name: "Saibaba Colony Showroom", kind: "SHOWROOM", hasWeighbridge: false },
  { code: "SN", name: "Singanallur Showroom", kind: "SHOWROOM", hasWeighbridge: false },
  { code: "UK", name: "Ukkadam Yard", kind: "YARD", hasWeighbridge: true },
  { code: "KP", name: "Kalapatti Yard", kind: "YARD", hasWeighbridge: true },
  { code: "TRANSIT", name: "In transit", kind: "TRANSIT", hasWeighbridge: false },
];

/** One test login per role besides the Administrator, with the sites each works at. */
export const TEST_USERS: ReadonlyArray<{ suffix: string; name: string; role: Role; sites: string[] }> = [
  { suffix: "yard", name: "Test Yard Supervisor", role: "YARD_SUPERVISOR", sites: ["UK", "KP"] },
  { suffix: "purchase", name: "Test Purchase", role: "PURCHASE", sites: ["UK", "KP"] },
  { suffix: "manager", name: "Test Showroom Manager", role: "SHOWROOM_MANAGER", sites: ["GP"] },
  { suffix: "staff", name: "Test Showroom Staff", role: "SHOWROOM_STAFF", sites: ["GP"] },
  { suffix: "viewer", name: "Test Viewer", role: "VIEWER", sites: [] },
];

/**
 * A view-only login for whoever reviews the project. Its password is published in the README
 * on purpose, so it has its own hash and never shares one with another user.
 */
export const REVIEWER = {
  suffix: "reviewer",
  name: "Project Reviewer",
  role: "VIEWER" as const,
  passwordHash:
    "$argon2id$v=19$m=65536,t=3,p=4$u5U2dOETWbrDAn4gytnadQ$lMDbOtt4xoiiHzweF3YOtHXB6ralmKUKWc45pqIWiZQ",
};

export interface SetupResult {
  sitesCreated: number;
  locationsCreated: number;
  usersCreated: number;
}

/** The test user's login: the Administrator's login with the role in place of "admin". */
export function testLogin(adminLogin: string, suffix: string): string {
  return adminLogin.endsWith("-admin") ? `${adminLogin.slice(0, -"admin".length)}${suffix}` : `${adminLogin}-${suffix}`;
}

export async function setupStaging(client: pg.ClientBase, adminLogin: string): Promise<SetupResult | null> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('stockroom.setup_staging'))");
    const admin = await client.query<{ company_id: string; password_hash: string }>(
      "SELECT company_id, password_hash FROM app_user WHERE login = $1 AND role = 'ADMINISTRATOR'",
      [adminLogin],
    );
    const row = admin.rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      return null;
    }
    const companyId = row.company_id;
    const result: SetupResult = { sitesCreated: 0, locationsCreated: 0, usersCreated: 0 };

    for (const site of CLIENT_SITES) {
      const inserted = await client.query(
        `INSERT INTO site (id, company_id, code, name, kind, has_weighbridge)
         VALUES (gen_random_uuid()::text, $1, $2, $3, $4::"SiteKind", $5)
         ON CONFLICT (company_id, code) DO NOTHING`,
        [companyId, site.code, site.name, site.kind, site.hasWeighbridge],
      );
      result.sitesCreated += inserted.rowCount ?? 0;
    }
    const sites = await client.query<{ id: string; code: string }>(
      "SELECT id, code FROM site WHERE company_id = $1 AND code = ANY($2::text[])",
      [companyId, CLIENT_SITES.map((s) => s.code)],
    );
    const siteId = new Map(sites.rows.map((s) => [s.code, s.id]));

    for (const id of siteId.values()) {
      const inserted = await client.query(
        `INSERT INTO location (id, company_id, site_id, code)
         VALUES (gen_random_uuid()::text, $1, $2, 'MAIN')
         ON CONFLICT (site_id, code) DO NOTHING`,
        [companyId, id],
      );
      result.locationsCreated += inserted.rowCount ?? 0;
    }

    for (const user of TEST_USERS) {
      const login = testLogin(adminLogin, user.suffix);
      const created = await client.query<{ id: string }>(
        `INSERT INTO app_user (id, company_id, name, login, password_hash, role)
         VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5::"UserRole")
         ON CONFLICT (login) DO NOTHING
         RETURNING id`,
        [companyId, user.name, login, row.password_hash, user.role],
      );
      const id = created.rows[0]?.id;
      if (!id) continue; // an existing user is never changed
      result.usersCreated += 1;
      for (const code of user.sites) {
        await client.query(
          "INSERT INTO user_site (company_id, user_id, site_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
          [companyId, id, siteId.get(code)],
        );
      }
    }

    const reviewer = await client.query(
      `INSERT INTO app_user (id, company_id, name, login, password_hash, role)
       VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5::"UserRole")
       ON CONFLICT (login) DO NOTHING`,
      [companyId, REVIEWER.name, testLogin(adminLogin, REVIEWER.suffix), REVIEWER.passwordHash, REVIEWER.role],
    );
    result.usersCreated += reviewer.rowCount ?? 0;

    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

async function main(): Promise<void> {
  if (process.env["SETUP_STAGING"]?.trim() !== "true") {
    console.log("Staging setup not enabled; skipping");
    return;
  }
  const adminLogin = process.env["BOOTSTRAP_ADMIN_LOGIN"]?.trim();
  const databaseUrl = process.env["DATABASE_URL"]?.trim();
  if (!adminLogin || !databaseUrl) throw new Error("BOOTSTRAP_ADMIN_LOGIN and DATABASE_URL are required");
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const result = await setupStaging(client, adminLogin);
    console.log(result ? `Staging setup: ${JSON.stringify(result)}` : `Staging setup: no Administrator ${adminLogin}; skipping`);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(`Staging setup failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
