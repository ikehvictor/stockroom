import { z } from "zod";
import { StockGrade, TransferStatus } from "../../generated/prisma/client.js";
import { REASON_CODES } from "../ledger/types.js";
import {
  TransferError,
  type CloseTransferInput,
  type CreateStockRequestInput,
  type InTransitQuery,
  type ListStockRequestsInput,
  type ListTransfersInput,
  type ReceiveTransferInput,
} from "./service.js";

/** Keep in step with MAX_LINES_PER_REQUEST in service.ts. */
const MAX_LINES_PER_REQUEST = 200;

/**
 * Fields the server owns. A client that sends one is rejected, never ignored.
 * number comes from the server, status and loadedBy from the step being taken,
 * shortfallQty is calculated, ids come from the URL.
 * Dispatched qty and pieces on a receive line are also server-owned: .strict() rejects them.
 */
const SERVER_MANAGED_FIELDS = [
  "id",
  "companyId",
  "transferId",
  "number",
  "status",
  "transitLocationId",
  "loadedBy",
  "dispatchedAt",
  "shortfallQty",
  "createdAt",
] as const;

const idSchema = z.string().trim().min(1); // uuid text ids: sites, items, locations
const intIdSchema = z.number().int().positive(); // transfer and transfer_line ids are Int
const textSchema = (max: number) => z.string().trim().min(1).max(max);
const noteSchema = textSchema(500);
const unitSchema = z.string().trim().toUpperCase().min(1).max(20);
const gradeSchema = z.enum([StockGrade.GOOD, StockGrade.SECONDS, StockGrade.SCRAP]);
const reasonCodeSchema = z.enum(REASON_CODES);

// Exact decimal rules (3 places, finite, size limit) are enforced in service.ts,
// with the same helper the counts service uses.
const positiveQtySchema = z.union([z.string().trim().min(1), z.number().positive()]);
const nonNegativeQtySchema = z.union([z.string().trim().min(1), z.number().min(0)]);

const DispatchLineSchema = z
  .object({
    itemId: idSchema,
    reservationLineId: z.number().int().positive().optional(),
    unit: unitSchema, // any unit the item allows (R27); service converts to the base unit
    qty: positiveQtySchema,
    pieces: z.number().int().min(1).optional(), // required for steel (R28); service checks
    grade: gradeSchema.optional(), // service defaults to GOOD
    lengthMm: z.number().int().min(0).optional(), // an offcut is stock by length (R32)
    locationId: idSchema.optional(), // source location; service defaults to MAIN
  })
  .strict();
  export type DispatchLineInput = z.infer<typeof DispatchLineSchema>;

const DispatchTransferSchema = z
  .object({
    fromSiteId: idSchema,
    toSiteId: idSchema,
    reservationId: z.number().int().positive().optional(),
    truckNo: z.string().trim().toUpperCase().min(3).max(20),
    driver: textSchema(80),
    slipNo: textSchema(40).optional(),
    weightOutKg: positiveQtySchema.optional(),
    lines: z.array(DispatchLineSchema).min(1).max(MAX_LINES_PER_REQUEST),
  })
  .superRefine((data, ctx) => {
    const hasReservationLines = data.lines.some(
      (line) => line.reservationLineId !== undefined,
    );

    const hasNormalLines = data.lines.some(
      (line) => line.reservationLineId === undefined,
    );

    if (data.reservationId === undefined && hasReservationLines) {
      ctx.addIssue({
        code: "custom",
        path: ["reservationId"],
        message: "reservationId is required when reservationLineId is provided",
      });
    }

    if (data.reservationId !== undefined && hasNormalLines) {
      ctx.addIssue({
        code: "custom",
        path: ["lines"],
        message: "All dispatch lines must reference reservation lines when reservationId is provided",
      });
    }
  })
  .strict();

export type DispatchTransferInput = z.infer<typeof DispatchTransferSchema>;

const ReceiveLineSchema = z
  .object({
    lineId: intIdSchema,
    receivedQty: nonNegativeQtySchema, // base unit; service rejects more than dispatched (R20)
    receivedPieces: z.number().int().min(0).optional(),
    locationId: idSchema.optional(), // destination location; service defaults to MAIN
    // Whether a line is short needs the dispatched qty, so the service decides
    // if a reason is mandatory. Here only the shape is checked.
    reasonCode: reasonCodeSchema.optional(),
    note: noteSchema.optional(),
  })
  .strict();

const ReceiveTransferSchema = z
  .object({
    weightInKg: positiveQtySchema.optional(), // R30
    lines: z.array(ReceiveLineSchema).min(1).max(MAX_LINES_PER_REQUEST),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<number>();
    value.lines.forEach((line, index) => {
      if (seen.has(line.lineId)) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", index, "lineId"],
          message: "Each line can be received only once",
        });
      }
      seen.add(line.lineId);
    });
  });

const CloseTransferSchema = z
  .object({
    reasonCode: reasonCodeSchema.optional(), // why the missing quantity is written off
    note: noteSchema.optional(), // saved as the supervisor note (rule 5)
  })
  .strict();

const ListTransfersQuerySchema = z
  .object({
    status: z
      .enum([TransferStatus.IN_TRANSIT, TransferStatus.SHORT_OPEN, TransferStatus.CLOSED])
      .optional(),
    siteId: idSchema.optional(), // matches either the from or the to site
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();

const InTransitQuerySchema = z
  .object({
    productId: idSchema, // same name as GET /stock?productId= (Annexure A.3)
  })
  .strict();

const ListStockRequestsQuerySchema = z
  .object({
    status: z.enum(["OPEN", "FULFILLED", "CANCELLED"]).optional(),
    siteId: idSchema.optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();

const CreateStockRequestSchema = z
  .object({
    fromSiteId: idSchema, // the yard asked to supply
    toSiteId: idSchema, // the requesting showroom
    lines: z
      .array(
        z
          .object({
            itemId: idSchema,
            unit: unitSchema,
            qty: positiveQtySchema,
          })
          .strict(),
      )
      .min(1)
      .max(MAX_LINES_PER_REQUEST),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.fromSiteId === value.toSiteId) {
      ctx.addIssue({ code: "custom", path: ["toSiteId"], message: "Yard and store must be different" });
    }
  });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectServerManagedFields(value: unknown, where: string): void {
  if (!isPlainObject(value)) return;
  for (const field of SERVER_MANAGED_FIELDS) {
    if (field in value && value[field] !== undefined) {
      throw new TransferError(
        400,
        "server_managed_field",
        `${where} cannot contain "${field}"; the server sets it`,
      );
    }
  }
}

function rejectServerManagedFieldsInLines(body: Record<string, unknown>): void {
  if (Array.isArray(body.lines)) {
    body.lines.forEach((line, i) => rejectServerManagedFields(line, `lines[${i}]`));
  }
}

function assertNoteForOther(reasonCode: string | undefined, note: string | undefined, where: string): void {
  if (reasonCode === "OTHER" && !note) {
    throw new TransferError(400, "note_required", `${where}: reason "OTHER" needs a note (BRD rule 9)`);
  }
}

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "Invalid request";
  const path = issue.path.map(String).join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
}

function parseIntId(value: unknown, what: string): number {
  const parsed = z.coerce.number().int().positive().safeParse(typeof value === "string" ? value.trim() : value);
  if (!parsed.success) {
    throw new TransferError(400, `invalid_${what}_id`, `A ${what.replace("_", " ")} id is required`);
  }
  return parsed.data;
}

/** Validates the :transferId URL parameter. Transfer ids are integers, the URL gives a string. */
export function parseTransferId(value: unknown): number {
  return parseIntId(value, "transfer");
}

/** Validates the :requestId URL parameter of a stock request. */
export function parseStockRequestId(value: unknown): number {
  return parseIntId(value, "stock_request");
}

/** Validates the body of POST /transfers (dispatch). */
export function parseDispatchBody(body: unknown): DispatchTransferInput {
  if (!isPlainObject(body)) {
    throw new TransferError(400, "invalid_body", "Request body must be a JSON object");
  }
  rejectServerManagedFields(body, "Request body");
  rejectServerManagedFieldsInLines(body);

  const parsed = DispatchTransferSchema.safeParse(body);
  if (!parsed.success) {
    throw new TransferError(400, "invalid_transfer", firstIssue(parsed.error));
  }
  return parsed.data;
}

/** Validates the body of POST /transfers/:transferId/receive. */
export function parseReceiveBody(body: unknown): ReceiveTransferInput {
  if (!isPlainObject(body)) {
    throw new TransferError(400, "invalid_body", "Request body must be a JSON object");
  }
  rejectServerManagedFields(body, "Request body");
  rejectServerManagedFieldsInLines(body);

  const parsed = ReceiveTransferSchema.safeParse(body);
  if (!parsed.success) {
    throw new TransferError(400, "invalid_receive", firstIssue(parsed.error));
  }
  parsed.data.lines.forEach((line, i) => assertNoteForOther(line.reasonCode, line.note, `lines.${i}`));
  return parsed.data;
}

/** Validates the body of POST /transfers/:transferId/close. */
export function parseCloseBody(body: unknown): CloseTransferInput {
  if (!isPlainObject(body)) {
    throw new TransferError(400, "invalid_body", "Request body must be a JSON object with a reason or a note");
  }
  rejectServerManagedFields(body, "Request body");

  const parsed = CloseTransferSchema.safeParse(body);
  if (!parsed.success) {
    throw new TransferError(400, "invalid_close", firstIssue(parsed.error));
  }
  if (!parsed.data.reasonCode && !parsed.data.note) {
    throw new TransferError(400, "reason_or_note_required", "Give a reason or a note to close the transfer");
  }
  assertNoteForOther(parsed.data.reasonCode, parsed.data.note, "Request body");
  return parsed.data;
}

/** Validates the query string of GET /transfers. */
export function parseListTransfersQuery(query: unknown): ListTransfersInput {
  const parsed = ListTransfersQuerySchema.safeParse(query ?? {});
  if (!parsed.success) {
    throw new TransferError(400, "invalid_query", firstIssue(parsed.error));
  }
  return parsed.data;
}

/** Validates the body of POST /stock-requests (R21). */
export function parseCreateStockRequestBody(body: unknown): CreateStockRequestInput {
  if (!isPlainObject(body)) {
    throw new TransferError(400, "invalid_body", "Request body must be a JSON object");
  }
  rejectServerManagedFields(body, "Request body");
  rejectServerManagedFieldsInLines(body);

  const parsed = CreateStockRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new TransferError(400, "invalid_stock_request", firstIssue(parsed.error));
  }
  return parsed.data;
}

/** Validates the query string of GET /transfers/in-transit. */
export function parseInTransitQuery(query: unknown): InTransitQuery {
  const parsed = InTransitQuerySchema.safeParse(query ?? {});
  if (!parsed.success) {
    throw new TransferError(400, "invalid_query", firstIssue(parsed.error));
  }
  return parsed.data;
}

/** Validates the query string of GET /stock-requests. */
export function parseListStockRequestsQuery(query: unknown): ListStockRequestsInput {
  const parsed = ListStockRequestsQuerySchema.safeParse(query ?? {});
  if (!parsed.success) {
    throw new TransferError(400, "invalid_query", firstIssue(parsed.error));
  }
  return parsed.data;
}
/* ========================================================================== */
/* Reservation schemas (part of the transfers module)                          */
/*                                                                            */
/* PASTE at the bottom of transfers/validator.ts, REPLACING any reservation    */
/* schemas you added earlier. If `z` is already imported there, keep one       */
/* import. Ids are uuid strings, matching your schema.                         */
/* ========================================================================== */


const uuidString = z.string().uuid();

// Decimal(14,3): reject more than 3 decimal places.
const reservationQty = z
  .number()
  .positive()
  .max(1_000_000_000)
  .refine(
    (n) => Math.abs(n * 1000 - Math.round(n * 1000)) < 1e-6,
    { message: "At most 3 decimal places" },
  );

const stockGrade = z.enum(["GOOD", "SECONDS", "SCRAP"]);

/* -------------------------------------------------------------------------- */
/* Create reservation                                                         */
/* -------------------------------------------------------------------------- */

export const createReservationSchema = z.object({
  projectId: z.string().trim().min(1).max(100),
  fromSiteId: uuidString,

  lines: z
    .array(
      z.object({
        itemId: uuidString,

        // Actual physical stock location in the source yard.
        fromLocationId: uuidString,

        grade: stockGrade.default("GOOD"),

        // 0 means this item has no length.
        lengthMm: z
          .number()
          .int()
          .positive()
          .nullish()
          .transform((v) => v ?? 0),

        qty: reservationQty,

        pieces: z
          .number()
          .int()
          .nonnegative()
          .nullish()
          .transform((v) => v ?? null),
      }),
    )
    .min(1)
    .max(100),
});

export type CreateReservationInput = z.infer<
  typeof createReservationSchema
>;

/* -------------------------------------------------------------------------- */
/* List reservations                                                           */
/* -------------------------------------------------------------------------- */

export const listReservationsSchema = z.object({
  state: z.enum(["active", "expired", "all"]).default("active"),
  projectId: z.string().trim().min(1).max(100).optional(),
});

export type ListReservationsQuery = z.infer<
  typeof listReservationsSchema
>;

/* -------------------------------------------------------------------------- */
/* Stock availability                                                          */
/* -------------------------------------------------------------------------- */

export const availabilitySchema = z.object({
  itemId: uuidString,
  fromSiteId: uuidString,

  // Exact stock location is required for bucket-level availability.
  locationId: uuidString,

  grade: stockGrade.default("GOOD"),

  lengthMm: z.coerce.number().int().positive().optional(),
});

export type AvailabilityQuery = z.infer<
  typeof availabilitySchema
>;

/* -------------------------------------------------------------------------- */
/* Reservation ID                                                              */
/* -------------------------------------------------------------------------- */

export const reservationIdSchema = z.object({
  id: z.coerce.number().int().positive(),
});

/* -------------------------------------------------------------------------- */
/* Parsers                                                                     */
/* -------------------------------------------------------------------------- */

export function parseCreateReservationBody(
  body: unknown,
): CreateReservationInput {
  if (!isPlainObject(body)) {
    throw new TransferError(
      400,
      "invalid_body",
      "Request body must be a JSON object",
    );
  }

  rejectServerManagedFields(body, "Request body");

  const parsed = createReservationSchema.safeParse(body);

  if (!parsed.success) {
    throw new TransferError(
      400,
      "invalid_reservation",
      firstIssue(parsed.error),
    );
  }

  return parsed.data;
}

export function parseListReservationsQuery(
  query: unknown,
): ListReservationsQuery {
  const parsed = listReservationsSchema.safeParse(query ?? {});

  if (!parsed.success) {
    throw new TransferError(
      400,
      "invalid_query",
      firstIssue(parsed.error),
    );
  }

  return parsed.data;
}

export function parseReservationId(value: unknown): number {
  const parsed = reservationIdSchema.safeParse({ id: value });

  if (!parsed.success) {
    throw new TransferError(
      400,
      "invalid_reservation_id",
      firstIssue(parsed.error),
    );
  }

  return parsed.data.id;
}

export function parseAvailabilityQuery(
  query: unknown,
): AvailabilityQuery {
  const parsed = availabilitySchema.safeParse(query ?? {});

  if (!parsed.success) {
    throw new TransferError(
      400,
      "invalid_query",
      firstIssue(parsed.error),
    );
  }

  return parsed.data;
}

