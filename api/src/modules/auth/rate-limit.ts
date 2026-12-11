import { createHash } from "node:crypto";
import type { Redis } from "ioredis";

export const LOGIN_RATE_LIMIT_WINDOW_MS = 60_000;
export const LOGIN_RATE_LIMIT_MAX_PER_IP = 20;
export const LOGIN_RATE_LIMIT_MAX_PER_LOGIN = 10;
const REDIS_OP_TIMEOUT_MS = 1500;

export interface RateLimitRule {
  windowMs: number;
  maxAttempts: number;
}

export interface LoginRateLimitConfig {
  perIp?: RateLimitRule;
  perLogin?: RateLimitRule;
  timeoutMs?: number;
}

export class RateLimitExceededError extends Error {
  readonly status = 429;
  readonly code = "too_many_requests";
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super("Too many login attempts. Please try again later.");
    this.name = "RateLimitExceededError";
    this.retryAfterSeconds = Math.max(1, retryAfterSeconds);
  }
}

export class RateLimitUnavailableError extends Error {
  readonly status = 503;
  readonly code = "service_unavailable";

  constructor() {
    super("Authentication service temporarily unavailable");
    this.name = "RateLimitUnavailableError";
  }
}

// Atomic increment + window TTL assignment so keys never persist without expiration.
const CONSUME_BUCKET_LUA = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  return {count, tonumber(ARGV[1])}
end
local ttl = redis.call("PTTL", KEYS[1])
if ttl < 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

function hashLoginKey(login: string): string {
  return createHash("sha256").update(login.trim().toLowerCase(), "utf8").digest("hex");
}

function normalizeIpKey(ip: string): string {
  const cleaned = ip.trim().replace(/[^a-zA-Z0-9.:_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "unknown";
}

async function consumeBucket(
  redis: Redis,
  key: string,
  rule: RateLimitRule,
  timeoutMs: number,
): Promise<{ count: number; ttlMs: number }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Redis rate limit timeout")), timeoutMs);
    timer.unref();
  });

  try {
    const raw = (await Promise.race([
      redis.eval(CONSUME_BUCKET_LUA, 1, key, String(rule.windowMs)),
      timeout,
    ])) as [number | string, number | string];

    const count = Number(raw[0]);
    const ttlMs = Number(raw[1]);
    if (!Number.isFinite(count) || !Number.isFinite(ttlMs)) {
      throw new Error("Invalid Redis rate limit response");
    }
    return { count, ttlMs };
  } catch {
    throw new RateLimitUnavailableError();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Enforces Redis-backed fixed-window rate limiting per client IP and per login identifier.
 * Fails closed with 503 when Redis is unavailable so brute-force protection cannot be bypassed.
 */
export async function enforceLoginRateLimit(
  redis: Redis,
  input: { ip: string; login: string },
  config?: LoginRateLimitConfig,
): Promise<void> {
  const perIp: RateLimitRule = config?.perIp ?? {
    windowMs: LOGIN_RATE_LIMIT_WINDOW_MS,
    maxAttempts: LOGIN_RATE_LIMIT_MAX_PER_IP,
  };
  const perLogin: RateLimitRule = config?.perLogin ?? {
    windowMs: LOGIN_RATE_LIMIT_WINDOW_MS,
    maxAttempts: LOGIN_RATE_LIMIT_MAX_PER_LOGIN,
  };
  const timeoutMs = config?.timeoutMs ?? REDIS_OP_TIMEOUT_MS;

  const ipKey = `auth:rl:ip:${normalizeIpKey(input.ip)}`;
  const loginKey = `auth:rl:login:${hashLoginKey(input.login)}`;

  const [ipBucket, loginBucket] = await Promise.all([
    consumeBucket(redis, ipKey, perIp, timeoutMs),
    consumeBucket(redis, loginKey, perLogin, timeoutMs),
  ]);

  const exceededTtls: number[] = [];
  if (ipBucket.count > perIp.maxAttempts) {
    exceededTtls.push(ipBucket.ttlMs);
  }
  if (loginBucket.count > perLogin.maxAttempts) {
    exceededTtls.push(loginBucket.ttlMs);
  }

  if (exceededTtls.length > 0) {
    const maxWaitMs = Math.max(...exceededTtls, 1000);
    throw new RateLimitExceededError(Math.ceil(maxWaitMs / 1000));
  }
}
