import { z } from "zod";
import { RegradeStatus, StockGrade } from "../../generated/prisma/client.js";
import { REASON_CODES } from "../ledger/types.js";
import {
  RegradeError,
  type CreateRegradeInput,
  type ListRegradesInput,
  type RejectRegradeInput,
} from "./types.js";

const SERVER_MANAGED_FIELDS = [
  "id",
  "companyId",
  "status",
  "requestedBy",
  "approvedBy",
  "rejectedBy",
  "approvedAt",
  "rejectedAt",
  "rejectionReason",
  "movementId",
  "boxQty",
  "kgQty",
  "costValue",
  "createdAt",
  "updatedAt",
] as const;

const RESERVED_IDEMPOTENCY_PREFIX = /^(transfer|count-post|regrade):/i;
const idSchema = z.string().trim().min(1).max(64);
const unitSchema = z.string().trim().toUpperCase().min(1).max(20);
const qtySchema = z.union([z.string().trim().min(1).max(32), z.number()]);

const CreateRegradeBodySchema = z
  .object({
    itemId: idSchema,
    siteId: idSchema,
    locationId: idSchema.optional(),
    fromGrade: z.enum([StockGrade.GOOD, StockGrade.SECONDS, StockGrade.SCRAP]).optional(),
    toGrade: z.enum([StockGrade.GOOD, StockGrade.SECONDS, StockGrade.SCRAP]),
    lengthMm: z.number().int().min(0).optional(),
    unit: unitSchema.optional(),
    qty: qtySchema,
    pieces: z.number().int().optional(),
    reasonCode: z.enum(REASON_CODES),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

const RejectRegradeBodySchema = z
  .object({
    reason: z.string().trim().min(1, "Rejection reason is required").max(500),
  })
  .strict();

const ListRegradesQuerySchema = z
  .object({
    status: z.enum([RegradeStatus.PENDING, RegradeStatus.APPROVED, RegradeStatus.REJECTED]).optional(),
    siteId: idSchema.optional(),
    itemId: idSchema.optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectServerManagedFields(body: unknown): void {
  if (!isPlainObject(body)) return;
  for (const field of SERVER_MANAGED_FIELDS) {
    if (field in body && body[field] !== undefined) {
      throw new RegradeError(
        400,
        "server_managed_field",
        `Client cannot supply server-managed field "${field}"`,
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

export function validateCreateRegradeBody(
  body: unknown,
  idempotencyKey?: string,
): CreateRegradeInput {
  if (!isPlainObject(body)) {
    throw new RegradeError(400, "invalid_regrade", "Request body must be a JSON object");
  }
  rejectServerManagedFields(body);
  if (idempotencyKey && RESERVED_IDEMPOTENCY_PREFIX.test(idempotencyKey)) {
    throw new RegradeError(400, "invalid_idempotency_key", "This Idempotency-Key is reserved");
  }

  const parsed = CreateRegradeBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new RegradeError(400, "invalid_regrade", firstIssue(parsed.error));
  }
  const data = parsed.data;
  if (data.fromGrade && data.fromGrade !== StockGrade.GOOD) {
    throw new RegradeError(400, "invalid_grade", "Regrades must start from GOOD stock");
  }
  if (data.toGrade !== StockGrade.SECONDS && data.toGrade !== StockGrade.SCRAP) {
    throw new RegradeError(400, "invalid_grade", "Target grade must be SECONDS or SCRAP");
  }
  if (data.reasonCode === "OTHER" && !data.note) {
    throw new RegradeError(400, "note_required", 'Reason "OTHER" needs a note (BRD rule 9)');
  }

  return {
    ...data,
    fromGrade: StockGrade.GOOD,
    idempotencyKey,
  };
}

export function validateRejectRegradeBody(body: unknown): RejectRegradeInput {
  if (!isPlainObject(body)) {
    throw new RegradeError(400, "invalid_regrade_rejection", "Request body must be a JSON object");
  }
  const parsed = RejectRegradeBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new RegradeError(400, "invalid_regrade_rejection", firstIssue(parsed.error));
  }
  return parsed.data;
}

export function validateListRegradesQuery(query: unknown): ListRegradesInput {
  const parsed = ListRegradesQuerySchema.safeParse(query ?? {});
  if (!parsed.success) {
    throw new RegradeError(400, "invalid_query", firstIssue(parsed.error));
  }
  return parsed.data;
}

export function parseRegradeId(value: unknown): string {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) {
    throw new RegradeError(400, "invalid_regrade_id", "Regrade request ID is required");
  }
  return parsed.data;
}
