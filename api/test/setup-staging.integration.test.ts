import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { CLIENT_SITES, REVIEWER, TEST_USERS, setupStaging, testLogin } from "../src/scripts/setup-staging.js";

const env = loadEnv();

describe("staging setup", () => {
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  const adminLogin = `setup-${randomUUID().slice(0, 8)}-admin`;
  let companyId = "";

  afterAll(async () => {
    if (companyId) {
      await client.query("DELETE FROM user_site WHERE company_id = $1", [companyId]);
      await client.query("DELETE FROM app_user WHERE company_id = $1", [companyId]);
      await client.query("DELETE FROM location WHERE company_id = $1", [companyId]);
      await client.query("DELETE FROM site WHERE company_id = $1", [companyId]);
      await client.query('DELETE FROM "Company" WHERE id = $1', [companyId]);
    }
    await client.end();
  });

  it("creates the client's sites, MAIN locations and a login per role once, and changes nothing after", async () => {
    await client.connect();
    companyId = (await client.query<{ id: string }>(`INSERT INTO "Company" (id, name) VALUES (gen_random_uuid()::text, 'Test Company') RETURNING id`)).rows[0]!.id;
    await client.query(
      `INSERT INTO app_user (id, company_id, name, login, password_hash, role) VALUES (gen_random_uuid()::text, $1, 'Test Admin', $2, 'hash-x', 'ADMINISTRATOR')`,
      [companyId, adminLogin],
    );

    expect(await setupStaging(client, "nobody-admin")).toBeNull();
    const first = await setupStaging(client, adminLogin);
    expect(first).toEqual({ sitesCreated: 6, locationsCreated: 6, usersCreated: 6 });
    expect(await setupStaging(client, adminLogin)).toEqual({ sitesCreated: 0, locationsCreated: 0, usersCreated: 0 });

    const sites = await client.query<{ code: string; kind: string }>("SELECT code, kind FROM site WHERE company_id = $1 ORDER BY code", [companyId]);
    expect(sites.rows.map((s) => s.code)).toEqual(CLIENT_SITES.map((s) => s.code).sort());
    const yard = await client.query<{ login: string; role: string; password_hash: string; sites: string[] }>(
      `SELECT u.login, u.role, u.password_hash, array_agg(s.code ORDER BY s.code) AS sites
       FROM app_user u JOIN user_site us ON us.user_id = u.id JOIN site s ON s.id = us.site_id
       WHERE u.login = $1 GROUP BY u.login, u.role, u.password_hash`,
      [testLogin(adminLogin, "yard")],
    );
    expect(yard.rows[0]).toMatchObject({ role: "YARD_SUPERVISOR", password_hash: "hash-x", sites: ["KP", "UK"] });
    const users = await client.query("SELECT 1 FROM app_user WHERE company_id = $1", [companyId]);
    expect(users.rowCount).toBe(TEST_USERS.length + 2);
    // The reviewer's password is public, so it must be view-only and shared with nobody.
    const reviewer = await client.query("SELECT role, password_hash FROM app_user WHERE login = $1", [
      testLogin(adminLogin, REVIEWER.suffix),
    ]);
    expect(reviewer.rows).toEqual([{ role: "VIEWER", password_hash: REVIEWER.passwordHash }]);
    const sharing = await client.query("SELECT 1 FROM app_user WHERE company_id = $1 AND password_hash = $2", [
      companyId,
      REVIEWER.passwordHash,
    ]);
    expect(sharing.rowCount).toBe(1);
  });

  it("names test logins after the Administrator's", () => {
    expect(testLogin("staging-admin", "yard")).toBe("staging-yard");
    expect(testLogin("owner", "viewer")).toBe("owner-viewer");
  });
});
