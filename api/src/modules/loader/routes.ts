import { readFile } from "node:fs/promises";
import express, { Router, type RequestHandler, type Response } from "express";
import { UserRole } from "../../generated/prisma/client.js";
import type { AuthContext } from "../ledger/types.js";
import {
  loadItemFileAndWait,
  reportPathFor,
  storeUploadBytes,
  type ConnectionFactory,
} from "./job.js";

export interface ImportsRouterDeps {
  /** JWT middleware that sets `res.locals.auth`. Without it the routes fail closed. */
  authenticate?: RequestHandler;
  /** New Redis connections for the BullMQ queue and its events. */
  connect: ConnectionFactory;
  uploadDir: string;
  reportDir: string;
  /** How long an upload waits for the worker to finish. */
  timeoutMs?: number;
  /** BullMQ key prefix; must match the worker's. Only tests set it. */
  queuePrefix?: string;
}

/** The client's file is about 1 MB; this leaves room without letting anyone fill the disk. */
const MAX_UPLOAD = "10mb";
/** Every .xlsx file is a zip archive, which starts with these bytes. */
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const SHA256 = /^[a-f0-9]{64}$/;

function authOf(res: Response): AuthContext | undefined {
  return (res.locals as { auth?: AuthContext }).auth;
}

/**
 * Item file upload for Administrators (design section 6, step 1):
 *
 * - POST /api/v1/imports/item-file with the .xlsx file as the request body. The file is
 *   stored under its SHA-256, one BullMQ load is queued, and the answer comes back when the
 *   worker has finished: the row summary and what was saved.
 * - GET /api/v1/imports/item-file/:sha256/report downloads that load's row report as CSV (R39).
 *
 * Loading the same file again is safe: nothing is saved twice (R40).
 */
export function createImportsRouter(deps: ImportsRouterDeps): Router {
  const router = Router();

  // Signed-in Administrators only, checked before the body is read.
  const administratorOnly: RequestHandler = (req, res, next) => {
    if (!deps.authenticate) {
      res.status(503).json({ error: "authentication_not_configured" });
      return;
    }
    Promise.resolve(
      deps.authenticate(req, res, (err?: unknown) => {
        if (err) {
          next(err);
          return;
        }
        const auth = authOf(res);
        if (!auth?.companyId) {
          res.status(401).json({ error: "unauthorized" });
          return;
        }
        if (auth.role !== UserRole.ADMINISTRATOR) {
          res.status(403).json({ error: "forbidden", message: "Only an Administrator can load the item file" });
          return;
        }
        next();
      }),
    ).catch(next);
  };

  router.post(
    "/imports/item-file",
    administratorOnly,
    express.raw({ type: () => true, limit: MAX_UPLOAD }),
    (req, res, next) => {
      const body: unknown = req.body;
      if (!Buffer.isBuffer(body) || body.length < ZIP_MAGIC.length || !body.subarray(0, 4).equals(ZIP_MAGIC)) {
        res.status(400).json({ error: "not_an_xlsx_file", message: "Send the item file (.xlsx) as the request body" });
        return;
      }
      const companyId = (authOf(res) as AuthContext).companyId;
      storeUploadBytes(body, deps.uploadDir)
        .then((fileName) =>
          loadItemFileAndWait(deps.connect, { fileName, companyId }, deps.timeoutMs, deps.queuePrefix).then(
            (result) => ({ ok: true as const, result }),
            // Job failures carry only messages that are safe to show (see explainFailure in job.ts).
            (err: unknown) => ({ ok: false as const, message: err instanceof Error ? err.message : "The load failed" }),
          ),
        )
        .then((outcome) => {
          if (!outcome.ok) {
            res.status(422).json({ error: "load_failed", message: outcome.message });
            return;
          }
          const result = outcome.result;
          res.json({
            fileSha256: result.fileSha256,
            summary: result.summary,
            saved: result.saved,
            report: `/api/v1/imports/item-file/${result.fileSha256}/report`,
          });
        })
        .catch(next);
    },
  );

  router.get("/imports/item-file/:sha256/report", administratorOnly, (req, res, next) => {
    const sha256 = req.params.sha256;
    if (typeof sha256 !== "string" || !SHA256.test(sha256)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    readFile(reportPathFor(sha256, deps.reportDir, (authOf(res) as AuthContext).companyId))
      .then((csv) => {
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="item-file-${sha256.slice(0, 12)}.csv"`);
        res.send(csv);
      })
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") {
          res.status(404).json({ error: "not_found" });
          return;
        }
        next(err);
      });
  });

  return router;
}
