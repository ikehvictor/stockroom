import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Server as SocketServer } from "socket.io";
import { createApp } from "./app.js";
import { loadEnv } from "./config/env.js";
import { createAdminPrisma, createOptionalAppPrisma } from "./lib/prisma.js";
import { createRedis } from "./lib/redis.js";
import { createItemFileWorker } from "./modules/loader/job.js";
import { createAuthenticateMiddleware } from "./modules/auth/middleware.js";

const env = loadEnv();
// Privileged administrative connection used strictly for infrastructure readiness probes.
const adminPrisma = createAdminPrisma(env.DATABASE_URL);
// Restricted runtime connection (stockroom_app under PostgreSQL RLS); never falls back to DATABASE_URL in production.
const appPrisma = createOptionalAppPrisma(env);
const redis = createRedis(env.REDIS_URL);
const authenticate = createAuthenticateMiddleware({
  appPrisma,
  redis,
  jwtOptions: {
    secret: env.JWT_SECRET,
    expiresIn: env.JWT_EXPIRES_IN,
  },
});
// Item file loads run in this process too, because staging has no separate worker service
// (Render free plan). One load at a time; `npm run worker` can still run beside it, since every
// load takes a per-company database lock.
const workerConnection = createRedis(env.REDIS_URL, "bullmq");
const itemFileWorker = createItemFileWorker(workerConnection, {
  uploadDir: env.UPLOAD_DIR,
  reportDir: env.REPORT_DIR,
  prisma: adminPrisma,
});
itemFileWorker.on("completed", (job, result) => {
  console.log(`Item file load ${job.id} done: ${JSON.stringify(result.summary)} saved ${JSON.stringify({ ...result.saved, conversionsSkipped: result.saved.conversionsSkipped.length })}`);
});
itemFileWorker.on("failed", (job, err) => {
  console.error(`Item file load ${job?.id ?? "?"} failed: ${err.message}`);
});

const corsOrigins = env.CORS_ORIGIN.split(",").map((origin) => origin.trim());

// The built web app sits at web/dist, two folders up from api/dist/server.js.
const webDir = env.WEB_DIST_DIR ?? fileURLToPath(new URL("../../web/dist", import.meta.url));

let notifyStockChanged: (events: Array<{ companyId: string; itemId: string; siteId: string }>) => void =
  () => {};

const app = createApp({
  corsOrigins,
  webDir,
  trustProxyHops: env.TRUST_PROXY_HOPS,
  logRequests: env.NODE_ENV !== "test",
  probes: {
    database: () => adminPrisma.$queryRaw`SELECT 1`,
    redis: () => redis.ping(),
  },
  auth: {
    appPrisma,
    redis,
    jwtOptions: {
      secret: env.JWT_SECRET,
      expiresIn: env.JWT_EXPIRES_IN,
    },
  },
  items: { prisma: appPrisma, authenticate },
  imports: {
    authenticate,
    connect: () => createRedis(env.REDIS_URL, "bullmq"),
    uploadDir: env.UPLOAD_DIR,
    reportDir: env.REPORT_DIR,
  },
  ledger: {
    prisma: appPrisma,
    authenticate,
    onStockChanged: (events: Array<{ companyId: string; itemId: string; siteId: string }>) => notifyStockChanged(events),
  },
   counts: {
    prisma: appPrisma,
    authenticate,
    onStockChanged: (events: Array<{ companyId: string; itemId: string; siteId: string }>) => notifyStockChanged(events),
  },
    transfers: {
    prisma: appPrisma,
    authenticate,
    onStockChanged: (events: Array<{ companyId: string; itemId: string; siteId: string }>) => notifyStockChanged(events),
  },
  receiving: {
    prisma: appPrisma,
    authenticate,
    onStockChanged: (events) => notifyStockChanged(events),
  },
  regrades: {
    prisma: appPrisma,
    authenticate,
    onStockChanged: (events: Array<{ companyId: string; itemId: string; siteId: string }>) => notifyStockChanged(events),
  },
});

const httpServer = createServer(app);

// Live stock updates (brief requirement 8) are pushed over Socket.io.
const io = new SocketServer(httpServer, { cors: { origin: corsOrigins } });
notifyStockChanged = (events) => {
  for (const event of events) {
    io.to(`company:${event.companyId}:item:${event.itemId}`).emit("stock.changed", {
      itemId: event.itemId,
      siteId: event.siteId,
    });
  }
};
io.on("connection", (socket) => {
  socket.emit("hello", { message: "connected to StockRoom" });
});

httpServer.listen(env.PORT, () => {
  console.log(`StockRoom API listening on http://localhost:${env.PORT}`);
});

const SHUTDOWN_GRACE_MS = 10_000;
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);

  // Stop taking new connections and let in-flight requests finish,
  // but never wait longer than the grace period.
  const closed = new Promise<void>((resolve) => {
    io.close(() => resolve());
  });
  const grace = new Promise<void>((resolve) => {
    setTimeout(resolve, SHUTDOWN_GRACE_MS).unref();
  });
  await Promise.race([closed, grace]);

  // Give a running load the same grace to finish. If it is cut off, its transaction rolls back.
  await Promise.race([
    itemFileWorker.close(),
    new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS).unref()),
  ]);
  const shutdownTargets: Promise<unknown>[] = [adminPrisma.$disconnect(), redis.quit(), workerConnection.quit()];
  if (appPrisma) {
    shutdownTargets.push(appPrisma.$disconnect());
  }
  await Promise.allSettled(shutdownTargets);
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
