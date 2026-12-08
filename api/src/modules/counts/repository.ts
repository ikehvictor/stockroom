import {
  CountStatus,
  type CountScope,
  type Prisma,
} from "../../generated/prisma/client.js";

export interface CreateCountData {
  companyId: string;
  siteId: string;
  scope: CountScope;
  countedBy: string;
}

export interface CountDTO {
  id: string;
  siteId: string;
  scope: CountScope;
  status: CountStatus;
  countedBy: string;
}

/** Inserts a new OPEN count. Must run inside `withCompany(...)`. No stock ledger writes happen here. */
export async function createOpenCount(
  tx: Prisma.TransactionClient,
  data: CreateCountData,
): Promise<CountDTO> {
  return tx.count.create({
    data: {
      companyId: data.companyId,
      siteId: data.siteId,
      scope: data.scope,
      countedBy: data.countedBy,
      status: CountStatus.OPEN,
    },
    select: {
      id: true,
      siteId: true,
      scope: true,
      status: true,
      countedBy: true,
    },
  });
}