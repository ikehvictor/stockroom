import { CountStatus, type Prisma } from "../../generated/prisma/client.js";

export interface BlindScope {
  siteId: string;
  locationId: string | null;
  categoryId: string | null;
}

export async function loadBlindScopes(
  tx: Prisma.TransactionClient,
  context: { companyId: string; userId: string },
): Promise<BlindScope[]> {
  return tx.count.findMany({
    where: {
      companyId: context.companyId,
      countedBy: context.userId,
      status: { in: [CountStatus.OPEN, CountStatus.SUBMITTED] },
    },
    select: { siteId: true, locationId: true, categoryId: true },
  });
}

export function isBucketBlinded(
  scopes: readonly BlindScope[],
  bucket: { siteId: string; locationId: string; categoryId: string },
): boolean {
  // Legacy active counts without a target conservatively blind the whole site.
  return scopes.some(
    (scope) =>
      scope.siteId === bucket.siteId &&
      ((scope.locationId === null && scope.categoryId === null) ||
        (scope.locationId !== null && scope.locationId === bucket.locationId) ||
        (scope.categoryId !== null && scope.categoryId === bucket.categoryId)),
  );
}
