import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import type { Prisma, PrismaClient } from "../src/generated/prisma/client.js";
import { createPrisma } from "../src/lib/prisma.js";
import {
  COMPANY_TX_OPTIONS,
  CompanyTransactionBusyError,
  InvalidCompanyIdError,
  createWithCompany,
  withCompany,
} from "../src/lib/with-company.js";

describe("withCompany (unit tests)", () => {
  it("rejects missing, empty, or whitespace companyId before opening a transaction", async () => {
    const $transaction = vi.fn();
    const fakePrisma = { $transaction } as unknown as PrismaClient;

    for (const bad of ["", "   ", "\t\n", undefined as unknown as string, null as unknown as string]) {
      await expect(withCompany(fakePrisma, bad, async () => "ok")).rejects.toBeInstanceOf(
        InvalidCompanyIdError,
      );
    }
    expect($transaction).not.toHaveBeenCalled();
  });

  it("reuses the supplied PrismaClient, passes transaction options, and parameterizes set_config", async () => {
    const executedSql: Array<{ strings: readonly string[]; values: readonly unknown[] }> = [];
    const fakeTx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        executedSql.push({ strings: [...strings], values });
        return [{ set_config: values[0] }];
      }),
    } as unknown as Prisma.TransactionClient;

    const $transaction = vi.fn(
      async (fn: (tx: Prisma.TransactionClient) => Promise<unknown>, opts?: unknown) => {
        expect(opts).toEqual(COMPANY_TX_OPTIONS);
        return fn(fakeTx);
      },
    );
    const fakePrisma = { $transaction } as unknown as PrismaClient;

    const bound = createWithCompany(fakePrisma);
    const result = await bound("comp-abc", async (tx) => {
      expect(tx).toBe(fakeTx);
      return { ok: true, count: 42 };
    });

    expect(result).toEqual({ ok: true, count: 42 });
    expect($transaction).toHaveBeenCalledTimes(1);
    expect($transaction.mock.calls[0]?.[1]).toEqual(COMPANY_TX_OPTIONS);
    expect(COMPANY_TX_OPTIONS).toEqual({ maxWait: 10_000, timeout: 15_000 });
    expect(executedSql).toHaveLength(1);
    expect(executedSql[0]?.strings.join("$1")).toContain("set_config('app.company_id', $1, true)");
    expect(executedSql[0]?.values).toEqual(["comp-abc"]);
  });

  it("maps P2028 transaction timeout to CompanyTransactionBusyError without misclassifying other errors", async () => {
    const p2028Prisma = {
      $transaction: vi.fn(async () => {
        throw { code: "P2028", message: "Transaction timeout" };
      }),
    } as unknown as PrismaClient;

    await expect(withCompany(p2028Prisma, "comp-1", async () => "x")).rejects.toBeInstanceOf(
      CompanyTransactionBusyError,
    );

    const p2002Error = { code: "P2002", message: "Unique constraint failed" };
    const p2002Prisma = {
      $transaction: vi.fn(async () => {
        throw p2002Error;
      }),
    } as unknown as PrismaClient;

    await expect(withCompany(p2002Prisma, "comp-1", async () => "x")).rejects.toBe(p2002Error);
  });
});

describe("withCompany (PostgreSQL integration)", () => {
  const env = loadEnv();
  const prisma = createPrisma(env.DATABASE_URL);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("sets transaction-local app.company_id safely and isolates across sequential and parallel transactions", async () => {
    const companyA = `comp-${randomUUID()}`;
    const companyB = `comp-${randomUUID()}`;

    const observedA = await withCompany(prisma, companyA, async (tx) => {
      const rows = await tx.$queryRaw<Array<{ val: string | null }>>`
        SELECT NULLIF(current_setting('app.company_id', true), '') AS val
      `;
      return rows[0]?.val ?? null;
    });
    expect(observedA).toBe(companyA);

    // After transaction completes, app.company_id must not leak onto pooled connections.
    const afterRows = await prisma.$queryRaw<Array<{ val: string | null }>>`
      SELECT NULLIF(current_setting('app.company_id', true), '') AS val
    `;
    expect(afterRows[0]?.val ?? null).toBeNull();

    // Sequential transaction with a different company ID applies only the new company ID.
    const sequentialB = await withCompany(prisma, companyB, async (tx) => {
      const rows = await tx.$queryRaw<Array<{ val: string | null }>>`
        SELECT NULLIF(current_setting('app.company_id', true), '') AS val
      `;
      return rows[0]?.val ?? null;
    });
    expect(sequentialB).toBe(companyB);

    const afterSequentialRows = await prisma.$queryRaw<Array<{ val: string | null }>>`
      SELECT NULLIF(current_setting('app.company_id', true), '') AS val
    `;
    expect(afterSequentialRows[0]?.val ?? null).toBeNull();

    // Concurrent transactions see only their own company_id.
    const [resA, resB] = await Promise.all([
      withCompany(prisma, companyA, async (tx) => {
        const rows = await tx.$queryRaw<Array<{ val: string | null }>>`
          SELECT current_setting('app.company_id', true) AS val
        `;
        return rows[0]?.val;
      }),
      withCompany(prisma, companyB, async (tx) => {
        const rows = await tx.$queryRaw<Array<{ val: string | null }>>`
          SELECT current_setting('app.company_id', true) AS val
        `;
        return rows[0]?.val;
      }),
    ]);

    expect(resA).toBe(companyA);
    expect(resB).toBe(companyB);
  });

  it("treats SQL-like characters in companyId strictly as a bound parameter", async () => {
    const weirdId = "comp'; DROP TABLE \"Company\"; --";
    const observed = await withCompany(prisma, weirdId, async (tx) => {
      const rows = await tx.$queryRaw<Array<{ val: string | null }>>`
        SELECT current_setting('app.company_id', true) AS val
      `;
      return rows[0]?.val;
    });
    expect(observed).toBe(weirdId);
  });

  it("rolls back database changes and clears transaction context when the callback throws", async () => {
    const tempName = `Rollback-Test-${randomUUID()}`;
    const tempCompanyId = `comp-${randomUUID()}`;

    await expect(
      withCompany(prisma, tempCompanyId, async (tx) => {
        await tx.company.create({ data: { name: tempName } });
        throw new Error("intentional rollback");
      }),
    ).rejects.toThrow("intentional rollback");

    const found = await prisma.company.findFirst({ where: { name: tempName } });
    expect(found).toBeNull();

    const afterRows = await prisma.$queryRaw<Array<{ val: string | null }>>`
      SELECT NULLIF(current_setting('app.company_id', true), '') AS val
    `;
    expect(afterRows[0]?.val ?? null).toBeNull();
  });
});
