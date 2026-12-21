import type { Request, RequestHandler, Response } from "express";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { CompanyTransactionBusyError, InvalidCompanyIdError } from "../../lib/with-company.js";
import { isDatabaseConnectivityError } from "../auth/errors.js";
import { LedgerError, type AuthContext, type OnStockChanged } from "../ledger/types.js";
import {
  closeTransfer as closeTransferService,
  createReservation as createReservationService,
  createStockRequest as createStockRequestService,
  dispatchTransfer as dispatchTransferService,
  fulfilStockRequest as fulfilStockRequestService,
  getInTransitStock as getInTransitStockService,
  getReservation as getReservationService,
  getStockAvailability as getStockAvailabilityService,
  getTransfer as getTransferService,
  getTransferNote as getTransferNoteService,
  listOpenShortfalls as listOpenShortfallsService,
  listStockRequests as listStockRequestsService,
  listTransfers as listTransfersService,
  listReservations as listReservationsService,
  receiveTransfer as receiveTransferService,
  releaseReservation as releaseReservationService,
  TransferError,
} from "./service.js";
import { StockError } from "./repository.js";
import {
  parseCloseBody,
  parseCreateStockRequestBody,
  parseDispatchBody,
  parseInTransitQuery,
  parseCreateReservationBody,
  parseListReservationsQuery,
  parseReservationId,
  parseAvailabilityQuery,
  parseListStockRequestsQuery,
  parseListTransfersQuery,
  parseReceiveBody,
  parseStockRequestId,
  parseTransferId,
} from "./validator.js";

function getAuth(res: Response): AuthContext {
  const auth = (res.locals as { auth?: AuthContext }).auth;
  if (!auth?.companyId || !auth.userId || !auth.role) {
    throw new TransferError(401, "unauthorized", "Authentication required");
  }
  return auth;
}

function getIdempotencyKey(req: Request): string | undefined {
  const key = req.header("Idempotency-Key")?.trim();
  if (!key) return undefined;
  if (key.length > 200) {
    throw new TransferError(400, "invalid_idempotency_key", "Idempotency-Key cannot exceed 200 characters");
  }
  return key;
}

/** Answers known failures in the API's one error format; anything else goes to the last handler. */
function handleError(error: unknown, res: Response): void {
  if (error instanceof TransferError) {
    res.status(error.status).json({ error: error.code, message: error.message });
    return;
  }
  // Reservation checks (not a yard, not enough unreserved stock, expired reservation).
  if (error instanceof StockError) {
    res.status(error.status).json({
      error: error.code.toLowerCase(),
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    });
    return;
  }
  // The ledger refused a line, e.g. all the bars but not all the weight (R28).
  if (error instanceof LedgerError) {
    res.status(error.status).json({
      error: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    });
    return;
  }
  if (error instanceof CompanyTransactionBusyError) {
    res.status(503).json({ error: "busy_try_again", message: "Database busy, please retry" });
    return;
  }
  if (error instanceof InvalidCompanyIdError) {
    res.status(401).json({ error: "unauthorized", message: "Authenticated companyId is invalid" });
    return;
  }
  if (isDatabaseConnectivityError(error)) {
    res.status(503).json({ error: "service_unavailable", message: "Database service temporarily unavailable" });
    return;
  }
  if (error instanceof Error) {
    throw error;
  }
  throw new Error("Unexpected transfer failure", { cause: error });
}

function handle(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    fn(req, res).catch((error: unknown) => {
      try {
        handleError(error, res);
      } catch (unhandled) {
        next(unhandled);
      }
    });
  };
}

export function createTransferController(prisma: PrismaClient, onStockChanged?: OnStockChanged) {
  const actor = (res: Response) => {
    const auth = getAuth(res);
    return {
      id: auth.userId,
      companyId: auth.companyId,
      role: auth.role,
      allowedSiteIds: auth.allowedSiteIds,
    };
  };

  const dispatchTransfer = handle(async (req, res) => {
    res.status(201).json(await dispatchTransferService(
      prisma,
      actor(res),
      parseDispatchBody(req.body),
      onStockChanged,
      getIdempotencyKey(req),
    ));
  });
  const receiveTransfer = handle(async (req, res) => {
    res.json(await receiveTransferService(
      prisma,
      actor(res),
      parseTransferId(req.params.id),
      parseReceiveBody(req.body),
      onStockChanged,
    ));
  });
  const closeTransfer = handle(async (req, res) => {
    res.json(await closeTransferService(
      prisma,
      actor(res),
      parseTransferId(req.params.id),
      parseCloseBody(req.body),
      onStockChanged,
    ));
  });
  const getTransfer = handle(async (req, res) => {
    res.json(await getTransferService(prisma, actor(res), parseTransferId(req.params.id)));
  });
  const listTransfersHandler = handle(async (req, res) => {
    res.json(await listTransfersService(prisma, actor(res), parseListTransfersQuery(req.query)));
  });
  const listOpenShortfalls = handle(async (req, res) => {
    const siteId = typeof req.query.siteId === "string" && req.query.siteId.trim()
      ? req.query.siteId
      : undefined;
    res.json(await listOpenShortfallsService(prisma, actor(res), siteId));
  });
  const getTransferNote = handle(async (req, res) => {
    res.json(await getTransferNoteService(prisma, actor(res), parseTransferId(req.params.id)));
  });
  const getInTransit = handle(async (req, res) => {
    res.json(await getInTransitStockService(prisma, actor(res), parseInTransitQuery(req.query)));
  });
  const createStockRequest = handle(async (req, res) => {
    res.status(201).json(await createStockRequestService(prisma, actor(res), parseCreateStockRequestBody(req.body)));
  });
  const listStockRequests = handle(async (req, res) => {
    res.json(await listStockRequestsService(prisma, actor(res), parseListStockRequestsQuery(req.query)));
  });
  const fulfilStockRequest = handle(async (req, res) => {
    res.json(await fulfilStockRequestService(prisma, actor(res), parseStockRequestId(req.params.id)));
  });
  const createReservation = handle(async (req, res) => {
    res.status(201).json(await createReservationService(prisma, actor(res), parseCreateReservationBody(req.body)));
  });
  const listReservations = handle(async (req, res) => {
    res.json(await listReservationsService(prisma, actor(res), parseListReservationsQuery(req.query)));
  });
  const getReservation = handle(async (req, res) => {
    res.json(await getReservationService(prisma, actor(res), parseReservationId(req.params.id)));
  });
  const releaseReservation = handle(async (req, res) => {
    res.json(await releaseReservationService(prisma, actor(res), parseReservationId(req.params.id)));
  });
  const getStockAvailability = handle(async (req, res) => {
    res.json(await getStockAvailabilityService(prisma, actor(res), parseAvailabilityQuery(req.query)));
  });

  return {
    dispatchTransfer,
    receiveTransfer,
    closeTransfer,
    getTransfer,
    listTransfers: listTransfersHandler,
    listOpenShortfalls,
    getTransferNote,
    getInTransit,
    createStockRequest,
    listStockRequests,
    fulfilStockRequest,
    createReservation,
    listReservations,
    getReservation,
    releaseReservation,
    getStockAvailability,
  };
}
