import type { RequestHandler, Response } from "express";
import type { PrismaClient } from "../../generated/prisma/client.js";
import {
  CompanyTransactionBusyError,
  InvalidCompanyIdError,
} from "../../lib/with-company.js";
import type { AuthContext } from "../ledger/types.js";
import { isDatabaseConnectivityError } from "../auth/errors.js";
import { CountError, createCountService } from "./service.js";
import { parseCreateCountBody } from "./validator.js";

function sendCountError(err: unknown, res: Response): void {
  if (err instanceof CountError) {
    res.status(err.status).json({ error: err.code, message: err.message });
    return;
  }
  if (err instanceof InvalidCompanyIdError) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  if (err instanceof CompanyTransactionBusyError || isDatabaseConnectivityError(err)) {
    res.status(503).json({ error: "service_unavailable", message: "Please retry" });
    return;
  }
  const label = err instanceof Error ? err.name : "UnknownError";
  console.error(`[counts] unexpected failure (${label})`);
  res.status(500).json({ error: "internal_error" });
}

export function createCountsController(deps: { appPrisma: PrismaClient }) {
  const service = createCountService({ appPrisma: deps.appPrisma });

  const create: RequestHandler = async (req, res) => {
    try {
      const auth = (res.locals as { auth?: AuthContext }).auth;
      if (!auth) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      const input = parseCreateCountBody(req.body);
      const count = await service.createCount(auth, input);
      res.status(201).json(count);
    } catch (err) {
      sendCountError(err, res);
    }
  };

  return { create };
}