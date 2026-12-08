import { SiteKind, UserRole, type Prisma } from "../../generated/prisma/client.js";

export interface PermittedSiteDTO {
  id: string;
  code: string;
  name: string;
  kind: SiteKind;
  hasWeighbridge: boolean;
}

export interface ActiveUserProfileAndSites {
  user: {
    id: string;
    name: string;
    login: string;
    role: UserRole;
    active: boolean;
    companyActive: boolean;
  } | null;
  sites: PermittedSiteDTO[];
}

/**
 * Loads the user's current active state, parent company active state, current role,
 * and active UserSite assignments inside an active `withCompany(appPrisma, companyId, ...)` transaction.
 */
export async function loadActiveUserProfileAndSites(
  tx: Prisma.TransactionClient,
  companyId: string,
  userId: string,
): Promise<ActiveUserProfileAndSites> {
  const [userRecord, userSites] = await Promise.all([
    tx.appUser.findFirst({
      where: { id: userId, companyId },
      select: {
        id: true,
        name: true,
        login: true,
        role: true,
        active: true,
        company: { select: { active: true } },
      },
    }),
    tx.userSite.findMany({
      where: {
        companyId,
        userId,
        site: {
          companyId,
          active: true,
        },
      },
      select: {
        site: {
          select: {
            id: true,
            code: true,
            name: true,
            kind: true,
            hasWeighbridge: true,
          },
        },
      },
      orderBy: {
        site: {
          code: "asc",
        },
      },
    }),
  ]);

  return {
    user: userRecord
      ? {
          id: userRecord.id,
          name: userRecord.name,
          login: userRecord.login,
          role: userRecord.role,
          active: userRecord.active,
          companyActive: userRecord.company.active,
        }
      : null,
    sites: userSites.map((entry) => entry.site),
  };
}
