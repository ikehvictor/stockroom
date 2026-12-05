import { Redis, type RedisOptions } from "ioredis";

export type RedisRole = "app" | "bullmq";

/**
 * Creates a Redis connection.
 *
 * - "app" (default): a command sent before the connection is ready waits,
 *   but is rejected after one failed reconnect instead of waiting forever,
 *   so health checks and request handlers never pile up during an outage.
 * - "bullmq": BullMQ workers require maxRetriesPerRequest: null and keep
 *   waiting for Redis to come back. Give each worker its own connection.
 */
export function createRedis(redisUrl: string, role: RedisRole = "app"): Redis {
  const options: RedisOptions =
    role === "bullmq"
      ? { maxRetriesPerRequest: null }
      : { maxRetriesPerRequest: 1 };
  const client = new Redis(redisUrl, options);

  // Without a listener ioredis reports every reconnect attempt as unhandled.
  // It keeps reconnecting on its own; the health check reports it as down.
  let lastLogged = 0;
  client.on("error", (err: NodeJS.ErrnoException) => {
    const now = Date.now();
    if (now - lastLogged > 30_000) {
      lastLogged = now;
      console.error(`[redis:${role}] connection error: ${err.code ?? err.message}`);
    }
  });
  return client;
}
