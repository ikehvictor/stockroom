import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import type { PrismaClient, UserRole } from "../../generated/prisma/client.js";
import { HttpError } from "../../lib/http-errors.js";
import { CompanyTransactionBusyError, withCompany } from "../../lib/with-company.js";
import { PO_CREATE_ROLES } from "../receiving/service.js";

export interface ItemsRouterDeps {
  /** Restricted stockroom_app client; row-level security limits reads to the caller's company. */
  prisma: PrismaClient | null;
  /** JWT middleware that sets `res.locals.auth`. Without it the routes fail closed. */
  authenticate?: RequestHandler;
}

export interface ItemSummary {
  id: string;
  code: string;
  name: string;
  category: string;
  brand: string;
  sizeGrade: string | null;
  baseUnit: string;
  active: boolean;
  lengthMm: number | null;
  tracksPieces: boolean;
}

export interface NamedCount {
  id: string;
  name: string;
  items: number;
}

/** Counts for the overview page and the item filters. */
export interface ItemFacets {
  total: number;
  inactive: number;
  categories: NamedCount[];
  brands: NamedCount[];
  units: Array<{ code: string; items: number }>;
}

const Id = z.string().trim().min(1).max(64);

const ListItemsQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  categoryId: Id.optional(),
  brandId: Id.optional(),
  /** Comma-separated item ids, so a screen can show names for the items on a transfer or reservation. */
  ids: z
    .string()
    .trim()
    .max(4000)
    .transform((v) => v.split(",").map((id) => id.trim()).filter(Boolean))
    .pipe(z.array(Id).max(100))
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

function companyOf(res: Response): string | undefined {
  return (res.locals as { auth?: { companyId?: string } }).auth?.companyId;
}

/** Turns the company transaction's "too busy" into 503; everything else goes to the error handler. */
function rethrow(err: unknown): never {
  if (err instanceof CompanyTransactionBusyError) throw new HttpError(503, "service_unavailable");
  throw err;
}

/**
 * Read-only item master for the web app:
 * - GET /api/v1/items?search=&categoryId=&brandId=&limit=&offset=
 * - GET /api/v1/products?search= (fixed LogicVeda A.3 address)
 * - GET /api/v1/items/facets: totals by group, brand and unit
 */
export function createItemsRouter(deps: ItemsRouterDeps): Router {
  const router = Router();

  // Signed in, with a company, and the database configured; otherwise answer before any work.
  const signedIn: RequestHandler = (req, res, next) => {
    if (!deps.authenticate || !deps.prisma) {
      next(new HttpError(503, "authentication_not_configured"));
      return;
    }
    Promise.resolve(
      deps.authenticate(req, res, (err?: unknown) => {
        if (err) {
          next(err);
          return;
        }
        if (!companyOf(res)) {
          next(new HttpError(401, "unauthorized"));
          return;
        }
        next();
      }),
    ).catch(next);
  };

  router.get("/items/facets", signedIn, async (_req: Request, res: Response) => {
    const companyId = companyOf(res) as string;
    const facets = await withCompany(deps.prisma as PrismaClient, companyId, async (tx) => {
      // One query at a time: an interactive transaction uses a single connection.
      const total = await tx.item.count({ where: { companyId } });
      const inactive = await tx.item.count({ where: { companyId, active: false } });
      const categories = await tx.category.findMany({
        where: { companyId },
        select: { id: true, name: true, _count: { select: { items: true } } },
        orderBy: { name: "asc" },
      });
      const brands = await tx.brand.findMany({
        where: { companyId },
        select: { id: true, name: true, _count: { select: { items: true } } },
        orderBy: { name: "asc" },
      });
      const units = await tx.item.groupBy({ by: ["baseUnit"], where: { companyId }, _count: { _all: true } });
      return { total, inactive, categories, brands, units };
    }).catch(rethrow);

    const byCount = (a: NamedCount, b: NamedCount) => b.items - a.items || a.name.localeCompare(b.name);
    const body: ItemFacets = {
      total: facets.total,
      inactive: facets.inactive,
      categories: facets.categories.map((c) => ({ id: c.id, name: c.name, items: c._count.items })).sort(byCount),
      brands: facets.brands.map((b) => ({ id: b.id, name: b.name, items: b._count.items })).sort(byCount),
      units: facets.units
        .map((u) => ({ code: u.baseUnit, items: u._count._all }))
        .sort((a, b) => b.items - a.items || a.code.localeCompare(b.code)),
    };
    res.json(body);
  });

  const listItems: RequestHandler = async (req: Request, res: Response, next: NextFunction) => {
    const parsed = ListItemsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      next(new HttpError(400, "invalid_query", issue ? `${issue.path.join(".") || "query"}: ${issue.message}` : undefined));
      return;
    }
    const companyId = companyOf(res) as string;
    const { search, categoryId, brandId, ids, limit, offset } = parsed.data;
    const where = {
      companyId,
      ...(ids ? { id: { in: ids } } : {}),
      ...(categoryId ? { categoryId } : {}),
      ...(brandId ? { brandId } : {}),
      ...(search
        ? {
            OR: [
              { code: { contains: search, mode: "insensitive" as const } },
              { name: { contains: search, mode: "insensitive" as const } },
            ],
          }
        : {}),
    };
    const { rows, total } = await withCompany(deps.prisma as PrismaClient, companyId, async (tx) => {
      const rows = await tx.item.findMany({
        where,
        orderBy: [{ code: "asc" }],
        take: limit,
        skip: offset,
        select: {
          id: true,
          code: true,
          name: true,
          sizeGrade: true,
          baseUnit: true,
          active: true,
          category: { select: { name: true } },
          brand: { select: { name: true } },
          lengthMm: true,
          tracksPieces: true,
        },
      });
      const total = await tx.item.count({ where });
      return { rows, total };
    }).catch(rethrow);

    const items: ItemSummary[] = rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      category: r.category.name,
      brand: r.brand.name,
      sizeGrade: r.sizeGrade,
      baseUnit: r.baseUnit,
      active: r.active,
      lengthMm: r.lengthMm,
      tracksPieces: r.tracksPieces,
    }));
    res.json({ items, total, limit, offset });
  };
  // The company's sites, for pickers. Everyone may see every site (BRD R2); acting stays per site.
  router.get("/sites", signedIn, async (_req: Request, res: Response, next: NextFunction) => {
    const companyId = companyOf(res) as string;
    try {
      const sites = await withCompany(deps.prisma as PrismaClient, companyId, (tx) =>
        tx.site.findMany({
          where: { companyId, active: true },
          select: { id: true, code: true, name: true, kind: true, hasWeighbridge: true },
          orderBy: [{ kind: "asc" }, { name: "asc" }],
        }),
      ).catch(rethrow);
      res.json({ sites });
    } catch (err) {
      next(err);
    }
  });

  // The company's suppliers, for raising a purchase order (the item file creates them by name).
  router.get("/suppliers", signedIn, async (_req: Request, res: Response, next: NextFunction) => {
    const companyId = companyOf(res) as string;
    const role = (res.locals as { auth?: { role?: UserRole } }).auth?.role;
    if (!role || !PO_CREATE_ROLES.includes(role)) {
      next(new HttpError(403, "role_not_authorized", "Only an Administrator or Purchase can see suppliers"));
      return;
    }
    try {
      const suppliers = await withCompany(deps.prisma as PrismaClient, companyId, (tx) =>
        tx.supplier.findMany({ where: { companyId }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
      ).catch(rethrow);
      res.json({ suppliers });
    } catch (err) {
      next(err);
    }
  });

  router.get("/items", signedIn, listItems);
  router.get("/products", signedIn, listItems);

  return router;
}
