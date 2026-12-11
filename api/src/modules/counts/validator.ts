import { z } from "zod";
import { CountScope, CountStatus, StockGrade } from "../../generated/prisma/client.js";
import { REASON_CODES } from "../ledger/types.js";
import {
  CountError,
  type AddCountLinesInput,
  type CreateCountInput,
  type ListCountsInput,
  type PostCountInput,
  type RejectCountInput,
} from "./service.js";

/** Keep in step with MAX_LINES_PER_REQUEST in service.ts. */
const MAX_LINES_PER_REQUEST = 200;

/**
 * Fields the server owns. A client that sends one is rejected, never ignored.
 * expectedQty and expectedPieces come from the ledger (blind count, R24);
 * countedAt, countedBy, approvedBy and the ids come from the server and the URL.
 */
const SERVER_MANAGED_FIELDS = [
  "id",
  "companyId",
  "countId",
  "countedBy",
  "approvedBy",
  "rejectedBy",
  "status",
  "expectedQty",
  "expectedPieces",
  "countedAt",
  "createdAt",
  "submittedAt",
  "approvedAt",
  "rejectedAt",
  "postedAt",
] as const;

const idSchema = z.string().trim().min(1);

const AddCountLineSchema = z
  .object({
    itemId: idSchema,
    locationId: idSchema,
    grade: z.enum([StockGrade.GOOD, StockGrade.SECONDS, StockGrade.SCRAP]).optional(),
    lengthMm: z.number().int().min(0).optional(),
    // Exact decimal rules (3 places, finite, size limit) are enforced in service.ts.
    countedQty: z.union([z.string().trim().min(1), z.number().min(0)]),
    countedPieces: z.number().int().min(0).optional(),
  })
  .strict();

const AddCountLinesSchema = z
  .object({
    lines: z.array(AddCountLineSchema).min(1).max(MAX_LINES_PER_REQUEST),
  })
  .strict();

const CreateCountSchema = z
  .object({
    siteId: idSchema,
    scope: z.enum([CountScope.LOCATION, CountScope.CATEGORY]),
    locationId: idSchema.optional(),
    categoryId: idSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.scope === CountScope.LOCATION) {
      if (!value.locationId) {
        ctx.addIssue({ code: "custom", path: ["locationId"], message: "locationId is required for LOCATION scope" });
      }
      if (value.categoryId) {
        ctx.addIssue({ code: "custom", path: ["categoryId"], message: "categoryId is not allowed for LOCATION scope" });
      }
    } else {
      if (!value.categoryId) {
        ctx.addIssue({ code: "custom", path: ["categoryId"], message: "categoryId is required for CATEGORY scope" });
      }
      if (value.locationId) {
        ctx.addIssue({ code: "custom", path: ["locationId"], message: "locationId is not allowed for CATEGORY scope" });
      }
    }
  });

const RejectCountSchema = z
  .object({
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

const PostCountSchema = z
  .object({
    reasonCode: z.enum(REASON_CODES).optional(),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

const ListCountsQuerySchema = z
  .object({
    status: z
      .enum([
        CountStatus.OPEN,
        CountStatus.SUBMITTED,
        CountStatus.APPROVED,
        CountStatus.REJECTED,
        CountStatus.POSTED,
      ])
      .optional(),
    siteId: idSchema.optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectServerManagedFields(value: unknown, where: string): void {
  if (!isPlainObject(value)) return;
  for (const field of SERVER_MANAGED_FIELDS) {
    if (field in value && value[field] !== undefined) {
      throw new CountError(
        400,
        "server_managed_field",
        `${where} cannot contain "${field}"; the server sets it`,
      );
    }
  }
}

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "Invalid request";
  const path = issue.path.map(String).join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
}

/** Validates the :countId URL parameter. */
export function parseCountId(value: unknown): string {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) {
    throw new CountError(400, "invalid_count_id", "A count id is required");
  }
  return parsed.data;
}

/** Validates the body of POST /counts. */
export function parseCreateCountBody(body: unknown): CreateCountInput {
  if (!isPlainObject(body)) {
    throw new CountError(400, "invalid_body", "Request body must be a JSON object");
  }
  rejectServerManagedFields(body, "Request body");
  const parsed = CreateCountSchema.safeParse(body);
  if (!parsed.success) {
    throw new CountError(400, "invalid_count", firstIssue(parsed.error));
  }
  return parsed.data;
}

/** Validates the body of POST /counts/:countId/lines. */
export function parseAddLinesBody(body: unknown): AddCountLinesInput {
  if (!isPlainObject(body)) {
    throw new CountError(400, "invalid_body", "Request body must be a JSON object");
  }
  rejectServerManagedFields(body, "Request body");
  if (Array.isArray(body.lines)) {
    body.lines.forEach((line, i) => rejectServerManagedFields(line, `lines[${i}]`));
  }

  const parsed = AddCountLinesSchema.safeParse(body);
  if (!parsed.success) {
    throw new CountError(400, "invalid_lines", firstIssue(parsed.error));
  }
  return parsed.data;
}

/** Submit and approve take no body. If one is sent, it may not try to set server-managed fields. */
export function parseActionBody(body: unknown): void {
  if (body === undefined || body === null) return;
  if (!isPlainObject(body)) {
    throw new CountError(400, "invalid_body", "Request body must be a JSON object");
  }
  rejectServerManagedFields(body, "Request body");
}

/** Validates the body of POST /counts/:countId/reject. */
export function parseRejectBody(body: unknown): RejectCountInput {
  if (!isPlainObject(body)) {
    throw new CountError(400, "invalid_body", "Request body must be a JSON object with a reason");
  }
  rejectServerManagedFields(body, "Request body");
  const parsed = RejectCountSchema.safeParse(body);
  if (!parsed.success) {
    throw new CountError(400, "invalid_reject", firstIssue(parsed.error));
  }
  return parsed.data;
}

/** Validates optional ledger adjustment metadata supplied during approval or legacy recovery. */
export function parseCountAdjustmentBody(body: unknown): PostCountInput {
  const source = body === undefined || body === null ? {} : body;
  if (!isPlainObject(source)) {
    throw new CountError(400, "invalid_body", "Request body must be a JSON object");
  }
  rejectServerManagedFields(source, "Request body");
  const parsed = PostCountSchema.safeParse(source);
  if (!parsed.success) {
    throw new CountError(400, "invalid_count_adjustment", firstIssue(parsed.error));
  }
  if (parsed.data.reasonCode === "OTHER" && !parsed.data.note) {
    throw new CountError(400, "note_required", 'Reason "OTHER" needs a note (BRD rule 9)');
  }
  return parsed.data;
}

/** Validates the query string of GET /counts. */
export function parseListCountsQuery(query: unknown): ListCountsInput {
  const parsed = ListCountsQuerySchema.safeParse(query ?? {});
  if (!parsed.success) {
    throw new CountError(400, "invalid_query", firstIssue(parsed.error));
  }
  return parsed.data;
}