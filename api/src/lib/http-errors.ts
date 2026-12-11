import { randomUUID } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * One error format for the whole API:
 *
 *   { "error": "<code>", "message": "<plain sentence>", "requestId": "<id>", "details"?: ... }
 *
 * `error` is a stable code for programs, `message` is safe to show a person, and `requestId`
 * matches the X-Request-Id header and the server log line, so a reported problem can be found.
 */
export interface ErrorBody {
  error: string;
  message: string;
  requestId?: string;
  details?: unknown;
}

/** Throw (or pass to next) from any route to answer with this status and code. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message?: string, details?: unknown) {
    super(message ?? DEFAULT_MESSAGES[code] ?? defaultForStatus(status));
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Plain messages for codes that routes send without one. */
export const DEFAULT_MESSAGES: Record<string, string> = {
  unauthorized: "Sign in to continue.",
  forbidden: "You do not have permission to do this.",
  not_found: "Nothing was found at this address.",
  invalid_json: "The request body is not valid JSON.",
  invalid_query: "The request has an invalid value.",
  payload_too_large: "The request is too large.",
  unsupported_media_type: "The request body is in a format the server cannot read.",
  authentication_not_configured: "Sign-in is not set up on the server.",
  service_unavailable: "The service is temporarily unavailable. Try again in a minute.",
  internal_error: "Something went wrong on the server. Try again; if it keeps happening, report the reference.",
};

function defaultForStatus(status: number): string {
  if (status >= 500) return DEFAULT_MESSAGES.internal_error as string;
  return "The request could not be completed.";
}

const INCOMING_ID = /^[A-Za-z0-9._-]{8,64}$/;

export function requestIdOf(res: Response): string | undefined {
  return (res.locals as { requestId?: string }).requestId;
}

/**
 * Gives every request an id (a caller's X-Request-Id when it looks safe, else a new one),
 * returns it in the X-Request-Id header, and makes every JSON error body follow the format
 * above: a missing message is filled in and the request id is added.
 */
export function requestContext(): RequestHandler {
  return (req, res, next) => {
    const incoming = req.header("X-Request-Id");
    const requestId = incoming && INCOMING_ID.test(incoming) ? incoming : randomUUID();
    (res.locals as { requestId?: string }).requestId = requestId;
    res.setHeader("X-Request-Id", requestId);

    const json = res.json.bind(res);
    res.json = (body?: unknown) => {
      if (res.statusCode >= 400 && body && typeof body === "object" && typeof (body as ErrorBody).error === "string") {
        const error = body as ErrorBody;
        return json({
          ...error,
          message: error.message || DEFAULT_MESSAGES[error.error] || defaultForStatus(res.statusCode),
          requestId,
        });
      }
      return json(body);
    };
    next();
  };
}

/** One line per request for the server log: id, method, path (no query), status and time. */
export function accessLog(log: (line: string) => void = console.log): RequestHandler {
  return (req, res, next) => {
    const started = process.hrtime.bigint();
    res.on("finish", () => {
      if (!req.originalUrl.startsWith("/api/")) return;
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      log(`${requestIdOf(res) ?? "-"} ${req.method} ${req.originalUrl.split("?")[0]} ${res.statusCode} ${ms.toFixed(0)}ms`);
    });
    next();
  };
}

export function sendError(res: Response, status: number, code: string, message?: string, details?: unknown): void {
  res.status(status).json({ error: code, message: message ?? "", ...(details === undefined ? {} : { details }) });
}

function isBodyParserError(err: unknown): err is { type: string; status?: number } {
  return typeof err === "object" && err !== null && typeof (err as { type?: unknown }).type === "string";
}

/**
 * The last handler: turns anything thrown into the error format, and never sends a stack
 * trace. Unexpected errors are logged with the request id so they can be found.
 */
export function errorHandler(isConnectivityError: (err: unknown) => boolean = () => false) {
  return (err: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof HttpError) {
      sendError(res, err.status, err.code, err.message, err.details);
      return;
    }
    if (isBodyParserError(err)) {
      if (err.type === "entity.parse.failed") return sendError(res, 400, "invalid_json");
      if (err.status === 413) return sendError(res, 413, "payload_too_large");
      if (err.status === 415) return sendError(res, 415, "unsupported_media_type");
      if (err.status && err.status >= 400 && err.status < 500) return sendError(res, 400, "invalid_request", "The request could not be read.");
    }
    if (isConnectivityError(err)) {
      console.error(`[${requestIdOf(res) ?? "-"}] ${req.method} ${req.path}: database unavailable`);
      sendError(res, 503, "service_unavailable");
      return;
    }
    console.error(`[${requestIdOf(res) ?? "-"}] ${req.method} ${req.path}: unexpected error`, err);
    sendError(res, 500, "internal_error");
  };
}
