import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Server as SocketServer } from "socket.io";
import { createApp } from "./app.js";
import { loadEnv } from "./config/env.js";
import { createPrisma } from "./lib/prisma.js";
import { createRedis } from "./lib/redis.js";

const env = loadEnv();
const prisma = createPrisma(env.DATABASE_URL);
const redis = createRedis(env.REDIS_URL);
const corsOrigins = env.CORS_ORIGIN.split(",").map((origin) => origin.trim());

// The built web app sits at web/dist, two folders up from api/dist/server.js.
const webDir = env.WEB_DIST_DIR ?? fileURLToPath(new URL("../../web/dist", import.meta.url));

const app = createApp({
  corsOrigins,
  webDir,
  probes: {
    database: () => prisma.$queryRaw`SELECT 1`,
    redis: () => redis.ping(),
  },
});

const httpServer = createServer(app);

// Live stock updates (brief requirement 8) are pushed over Socket.io.
const io = new SocketServer(httpServer, { cors: { origin: corsOrigins } });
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

  await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
