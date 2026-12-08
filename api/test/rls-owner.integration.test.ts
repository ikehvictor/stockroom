import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";

// On Render the database owner is NOT a superuser. Locally and in CI it is, which
// once hid a bug: FORCE ROW LEVEL SECURITY made every row invisible to the owner,
// so auth_lookup (SECURITY DEFINER, runs as the owner) found no users and nobody
// could sign in. This test builds a throwaway database owned by a non-superuser
// role, runs every migration as that role, and checks that sign-in lookup works.

const env = loadEnv();
const suffix = randomBytes(4).toString("hex");
const ownerRole = `chk_owner_${suffix}`;
const ownerPassword = randomBytes(16).toString("hex");
const dbName = `chk_owner_db_${suffix}`;

function urlFor(user: string, password: string, database: string): string {
  const u = new URL(env.DATABASE_URL);
  u.username = user;
  u.password = password;
  u.pathname = `/${database}`;
  return u.toString();
}

const adminUrl = (() => {
  const u = new URL(env.DATABASE_URL);
  u.pathname = "/postgres";
  return u.toString();
})();

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

let owner: pg.Client;

beforeAll(async () => {
  await admin(async (c) => {
    await c.query(
      `CREATE ROLE ${ownerRole} LOGIN PASSWORD '${ownerPassword}' NOSUPERUSER NOBYPASSRLS CREATEROLE`,
    );
    await c.query(`CREATE DATABASE ${dbName} OWNER ${ownerRole}`);
  });
  const ownerUrl = urlFor(ownerRole, ownerPassword, dbName);
  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: ownerUrl },
    stdio: "pipe",
  });
  owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
}, 120_000);

afterAll(async () => {
  await owner?.end();
  await admin(async (c) => {
    await c.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await c.query(`DROP ROLE IF EXISTS ${ownerRole}`);
  });
});

describe("row-level security with a non-superuser database owner (as on Render)", () => {
  it("lets the owner write company data and lets auth_lookup find the user", async () => {
    const companyId = randomUUID();
    const userId = randomUUID();
    const login = `owner-check-${suffix}`;
    await owner.query(`INSERT INTO "Company" (id, name) VALUES ($1, 'Test Company')`, [companyId]);
    await owner.query(
      `INSERT INTO "app_user" (id, company_id, name, login, password_hash, role)
       VALUES ($1, $2, 'Test User', $3, 'not-a-real-hash', 'VIEWER')`,
      [userId, companyId, login],
    );

    const found = await owner.query(`SELECT user_id, company_id FROM auth_lookup($1)`, [login]);
    expect(found.rows).toEqual([{ user_id: userId, company_id: companyId }]);
  });

  it("keeps RLS enabled but not forced on every tenant table, transfers and counts included", async () => {
    const tables = [
      "Company", "site", "location", "app_user", "user_site", "category", "brand", "supplier",
      "item", "item_source_key", "item_unit", "movement", "movement_line", "stock_balance",
      "transfer", "transfer_line", "count", "count_line",
    ];
    const res = await owner.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
              EXISTS (SELECT 1 FROM pg_policies p WHERE p.tablename = c.relname) AS has_policy
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = ANY($1)`,
      [tables],
    );
    expect(res.rows).toHaveLength(tables.length);
    for (const row of res.rows) {
      expect(row, row.relname).toMatchObject({
        relrowsecurity: true,
        relforcerowsecurity: false,
        has_policy: true,
      });
    }
  });
});
