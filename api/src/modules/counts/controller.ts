import type { Request, RequestHandler, Response } from "express";
import { isDatabaseConnectivityError } from "../auth/errors.js";
import { CompanyTransactionBusyError, InvalidCompanyIdError } from "../../lib/with-company.js";
import type { AuthContext } from "../ledger/types.js";
import { CountError, type createCountService } from "./service.js";
import {
  parseActionBody,
  parseAddLinesBody,
  parseCountAdjustmentBody,
  parseCountId,
  parseCreateCountBody,
  parseListCountsQuery,
  parseRejectBody,
} from "./validator.js";

export type CountService = ReturnType<typeof createCountService>;

/** Set by the authentication middleware. Never read from the request body. */
function getAuth(res: Response): AuthContext {
  const auth = (res.locals as { auth?: AuthContext }).auth;
  if (!auth?.companyId || !auth.userId || !auth.role) {
    throw new CountError(401, "unauthorized", "Authentication required");
  }
  return auth;
}

function handleError(err: unknown, res: Response): void {
  if (err instanceof CountError) {
    res.status(err.status).json({
      error: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  if (err instanceof CompanyTransactionBusyError) {
    res.status(503).json({ error: "busy_try_again", message: "Database busy, please retry" });
    return;
  }
  if (err instanceof InvalidCompanyIdError) {
    res.status(401).json({ error: "unauthorized", message: "Authenticated companyId is invalid" });
    return;
  }
  if (isDatabaseConnectivityError(err)) {
    res.status(503).json({
      error: "service_unavailable",
      message: "Database service temporarily unavailable",
    });
    return;
  }
  const errorLabel = err instanceof Error ? err.name : "UnknownError";
  console.error(`[counts] unexpected failure (${errorLabel})`);
  res.status(500).json({ error: "internal_error" });
}

export function createCountController(service: CountService) {
  const createCount: RequestHandler = async (req: Request, res: Response) => {
    try {
      const auth = getAuth(res);
      const input = parseCreateCountBody(req.body);
      res.status(201).json(await service.createCount(auth, input));
    } catch (err) {
      handleError(err, res);
    }
  };

  const addLines: RequestHandler = async (req: Request, res: Response) => {
    try {
      const auth = getAuth(res);
      const countId = parseCountId(req.params.countId);
      const input = parseAddLinesBody(req.body);
      // The lines returned never include expectedQty or expectedPieces (blind count).
      res.status(201).json({ lines: await service.addLines(auth, countId, input) });
    } catch (err) {
      handleError(err, res);
    }
  };

  const listCounts: RequestHandler = async (req: Request, res: Response) => {
    try {
      const auth = getAuth(res);
      const input = parseListCountsQuery(req.query);
      res.json({ counts: await service.listCounts(auth, input) });
    } catch (err) {
      handleError(err, res);
    }
  };

  const getCount: RequestHandler = async (req: Request, res: Response) => {
    try {
      const auth = getAuth(res);
      const countId = parseCountId(req.params.countId);
      res.json(await service.getCount(auth, countId));
    } catch (err) {
      handleError(err, res);
    }
  };

  const submitCount: RequestHandler = async (req: Request, res: Response) => {
    try {
      const auth = getAuth(res);
      const countId = parseCountId(req.params.countId);
      parseActionBody(req.body);
      res.json(await service.submitCount(auth, countId));
    } catch (err) {
      handleError(err, res);
    }
  };

  const approveCount: RequestHandler = async (req: Request, res: Response) => {
    try {
      const auth = getAuth(res);
      const countId = parseCountId(req.params.countId);
      const input = parseCountAdjustmentBody(req.body);
      res.json(await service.approveCount(auth, countId, input));
    } catch (err) {
      handleError(err, res);
    }
  };

  const rejectCount: RequestHandler = async (req: Request, res: Response) => {
    try {
      const auth = getAuth(res);
      const countId = parseCountId(req.params.countId);
      const input = parseRejectBody(req.body);
      res.json(await service.rejectCount(auth, countId, input));
    } catch (err) {
      handleError(err, res);
    }
  };

  const postCount: RequestHandler = async (req: Request, res: Response) => {
    try {
      const auth = getAuth(res);
      const countId = parseCountId(req.params.countId);
      const input = parseCountAdjustmentBody(req.body);
      res.json(await service.postCount(auth, countId, input));
    } catch (err) {
      handleError(err, res);
    }
  };

  return {
    createCount,
    addLines,
    listCounts,
    getCount,
    submitCount,
    approveCount,
    rejectCount,
    postCount,
  };
}