import type { CountScope, PrismaClient } from "../../generated/prisma/client.js";
import { withCompany } from "../../lib/with-company.js";
import type { AuthContext } from "../ledger/types.js";
import { createOpenCount, type CountDTO } from "./repository.js";

export class CountError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "CountError";
    this.status = status;
    this.code = code;
  }
}

export interface CreateCountInput {
  siteId: string;
  scope: CountScope;
}

export interface CountServiceDeps {
  appPrisma: PrismaClient;
}

export function createCountService(deps: CountServiceDeps) {
  return {
    /** The authenticated user becomes the counter (self-assignment). */
    async createCount(auth: AuthContext, input: CreateCountInput): Promise<CountDTO> {
      // Checked before touching the DB, so a foreign siteId never reaches Prisma.
      if (!auth.allowedSiteIds?.includes(input.siteId)) {
        throw new CountError(403, "site_not_permitted", "You are not assigned to this site");
      }

      return withCompany(deps.appPrisma, auth.companyId, (tx) =>
        createOpenCount(tx, {
          companyId: auth.companyId,
          siteId: input.siteId,
          scope: input.scope,
          countedBy: auth.userId,
        }),
      );
    },
  };
}