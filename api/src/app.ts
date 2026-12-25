import { existsSync } from "node:fs";
import path from "node:path";
import express, { type Express } from "express";
import { accessLog, errorHandler, requestContext } from "./lib/http-errors.js";
import { isDatabaseConnectivityError } from "./modules/auth/errors.js";
import { createAuthRouter, type AuthRouterDeps } from "./modules/auth/routes.js";
import { createLedgerRouter, type LedgerRouterDeps } from "./modules/ledger/routes.js";
import { createItemsRouter, type ItemsRouterDeps } from "./modules/items/routes.js";
import { createImportsRouter, type ImportsRouterDeps } from "./modules/loader/routes.js";
import { createReceivingRouter, type ReceivingRouterDeps } from "./modules/receiving/routes.js";
import { createCountsRouter, type CountsRouterDeps } from "./modules/counts/routers.js";
import { createTransferRouter, type TransferRouterDeps } from "./modules/transfers/routes.js";
import { createRegradesRouter, type RegradesRouterDeps } from "./modules/regrades/routes.js";

/** A dependency the health check probes. Resolves when up, rejects when down. */
export type HealthProbe = () => Promise<unknown>;

export interface AppDeps {
  probes: {
    database: HealthProbe;
    redis: HealthProbe;
  };
  corsOrigins: string[];
  /**
   * Folder holding the built web app (web/dist). When set and built, the API
   * also serves the website, so staging and production need one address only.
   */
  webDir?: string;
  /** Optional Module 1 Authentication router dependencies. */
  auth?: AuthRouterDeps;
  /** Optional Stock Movement Ledger router dependencies. */
  ledger?: LedgerRouterDeps;
  /** Optional read-only item master routes for the web app. */
  items?: ItemsRouterDeps;
  /** Optional item file upload for Administrators (design section 6). */
  imports?: ImportsRouterDeps;
  /** Optional purchase orders and receiving (design section 4). */
  receiving?: ReceivingRouterDeps;
  /** Write one log line per API request (id, method, path, status, time). */
  logRequests?: boolean;
  /** Stock Counts router dependencies. */
  counts?: CountsRouterDeps;
  /** Transfers and stock requests router dependencies. */
  transfers?: TransferRouterDeps;
  /** Regrade requests and approval router dependencies (BRD R36). */
  regrades?: RegradesRouterDeps;
  /**
   * Number of reverse proxies in front of the API (Express "trust proxy"). Render has one,
   * so the login rate limit sees the caller's IP rather than the proxy's. Leave unset when
   * the API is reached directly, or callers could fake their IP with X-Forwarded-For.
   */
  trustProxyHops?: number;
}

const PROBE_TIMEOUT_MS = 2000;

async function probe(check: HealthProbe): Promise<"up" | "down"> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), PROBE_TIMEOUT_MS);
  });
  try {
    await Promise.race([check(), timeout]);
    return "up";
  } catch {
    return "down";
  } finally {
    clearTimeout(timer);
  }
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  // Request id and error format first, so every answer below carries them.
  app.use(requestContext());
  if (deps.logRequests) app.use(accessLog());
  if (deps.trustProxyHops) app.set("trust proxy", deps.trustProxyHops);
      app.use(express.json({ limit: "1mb" }));

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && deps.corsOrigins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Idempotency-Key");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      res.setHeader("Access-Control-Expose-Headers", "X-Request-Id");
    }
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });

  // Fixed address (BRD Annexure A.3): the LogicVeda platform calls this.
  app.get("/api/v1/health", async (_req, res) => {
    const [database, redis] = await Promise.all([
      probe(deps.probes.database),
      probe(deps.probes.redis),
    ]);
    const ok = database === "up" && redis === "up";
    res.status(ok ? 200 : 503).json({
      status: ok ? "ok" : "degraded",
      database,
      redis,
      time: new Date().toISOString(),
    });
  });

  if (deps.auth) {
    app.use("/api/v1", createAuthRouter(deps.auth));
  }

  // Mounted before the ledger router, whose auth check applies to every /api/v1 path after it.
  if (deps.items) {
    app.use("/api/v1", createItemsRouter(deps.items));
  }

  if (deps.imports) {
    app.use("/api/v1", createImportsRouter(deps.imports));
  }

  if (deps.receiving) {
    app.use("/api/v1", createReceivingRouter(deps.receiving));
  }

  if (deps.counts) {
    app.use("/api/v1", createCountsRouter(deps.counts));
  }
  if (deps.transfers) {
    app.use("/api/v1", createTransferRouter(deps.transfers));
  }

  if (deps.regrades) {
    app.use("/api/v1", createRegradesRouter(deps.regrades));
  }

  if (deps.ledger) {
    app.use("/api/v1", createLedgerRouter(deps.ledger));
  }

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  const webIndex = deps.webDir ? path.join(deps.webDir, "index.html") : undefined;
  if (deps.webDir && webIndex && existsSync(webIndex)) {
    // Vite puts content-hashed files in /assets, so they never change and can be cached for good.
    app.use(
      "/assets",
      express.static(path.join(deps.webDir, "assets"), { maxAge: "1y", immutable: true }),
    );
    // Everything else (index.html, favicon) must be checked again on every visit.
    app.use(
      express.static(deps.webDir, {
        index: false,
        setHeaders: (res) => res.setHeader("Cache-Control", "no-cache"),
      }),
    );
    // A page address (no file extension) loads the web app, which shows the right screen.
    app.use((req, res, next) => {
      if ((req.method !== "GET" && req.method !== "HEAD") || path.extname(req.path) !== "") {
        next();
        return;
      }
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(webIndex);
    });
  }

  // Anything still unanswered is a JSON 404, so missing files never come back as a web page.
  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  // Last in the chain: always answer in the error format and never leak a stack trace.
  app.use(errorHandler(isDatabaseConnectivityError));

  return app;
}
