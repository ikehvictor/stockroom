import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { hashPassword, verifyPassword } from "../src/modules/auth/password.js";
import { bootstrapAdmin, readBootstrapInput } from "../src/scripts/bootstrap-admin.js";

const env = loadEnv();
const login = `bootstrap-${randomBytes(4).toString("hex")}`;
let client: pg.Client;

beforeAll(async () => {
  client = new pg.Client({ connectionString: env.DATABASE_URL });
  await client.connect();
});

afterAll(async () => {
  const rows = await client.query<{ company_id: string }>("SELECT company_id FROM app_user WHERE login = $1", [login]);
  await client.query("DELETE FROM app_user WHERE login = $1", [login]);
  for (const r of rows.rows) await client.query(`DELETE FROM "Company" WHERE id = $1`, [r.company_id]);
  await client.end();
});

describe("bootstrap-admin (first Administrator on an empty staging database)", () => {
  it("is skipped when not configured and refuses a plain password or half the settings", () => {
    expect(readBootstrapInput({})).toBeNull();
    expect(() => readBootstrapInput({ BOOTSTRAP_ADMIN_LOGIN: "a" })).toThrow(/both/);
    expect(() =>
      readBootstrapInput({ BOOTSTRAP_ADMIN_LOGIN: "a", BOOTSTRAP_ADMIN_PASSWORD_HASH: "plain-password" }),
    ).toThrow(/argon2id/);
  });

  it("creates the company and admin once, then leaves them alone", async () => {
    const password = randomBytes(12).toString("hex");
    const input = readBootstrapInput({
      BOOTSTRAP_ADMIN_LOGIN: login,
      BOOTSTRAP_ADMIN_PASSWORD_HASH: await hashPassword(password),
    });
    expect(input).not.toBeNull();
    expect(await bootstrapAdmin(client, input!)).toBe("created");

    const other = await hashPassword("a-different-password-value");
    expect(await bootstrapAdmin(client, { ...input!, passwordHash: other })).toBe("exists");

    const { rows } = await client.query<{ role: string; password_hash: string; active: boolean; name: string }>(
      `SELECT u.role, u.password_hash, u.active, c.name FROM app_user u JOIN "Company" c ON c.id = u.company_id WHERE u.login = $1`,
      [login],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ role: "ADMINISTRATOR", active: true, name: "Staging Company" });
    expect(await verifyPassword(password, rows[0]!.password_hash)).toBe(true);
  });
});
