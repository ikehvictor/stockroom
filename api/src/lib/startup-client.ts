/**
 * Database access for the scripts that run on every start (Render runs them before the API).
 *
 * A connection that stops answering would otherwise hang the start until Render gives up on
 * the deploy, about 15 minutes later. So each attempt has a time limit, after which its socket
 * is closed (PostgreSQL then rolls back its open transaction) and a new connection is tried.
 * `run` may therefore run more than once: it must be safe to repeat.
 */
import pg from "pg";

export interface StartupClientOptions {
  attempts?: number;
  attemptTimeoutMs?: number;
  retryDelayMs?: number;
}

/** A real answer from PostgreSQL will not change on a retry, unless it is starting up or shutting down. */
function worthRetrying(err: unknown): boolean {
  return !(err instanceof pg.DatabaseError) || (err.code?.startsWith("57P") ?? false);
}

async function attemptOnce<T>(
  connectionString: string,
  timeoutMs: number,
  run: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString });
  // Without a listener, an error on a socket we already gave up on would crash the process.
  client.on("error", () => undefined);
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`the database did not answer within ${timeoutMs / 1000} seconds`));
    }, timeoutMs);
  });
  const work = (async () => {
    await client.connect();
    const result = await run(client);
    await client.end();
    return result;
  })();
  try {
    return await Promise.race([work, timedOut]);
  } finally {
    clearTimeout(timer);
    work.catch(() => undefined);
    (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
  }
}

export async function withStartupClient<T>(
  connectionString: string,
  run: (client: pg.Client) => Promise<T>,
  { attempts = 3, attemptTimeoutMs = 30_000, retryDelayMs = 2_000 }: StartupClientOptions = {},
): Promise<T> {
  // Says the script itself has started, so a silent start can be told apart from a slow database.
  console.log("Connecting to the database");
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await attemptOnce(connectionString, attemptTimeoutMs, run);
    } catch (err) {
      if (attempt >= attempts || !worthRetrying(err)) throw err;
      const { message, code } = err as { message?: string; code?: string };
      const reason = message || code || "unknown error";
      console.warn(`Database attempt ${attempt} of ${attempts} failed (${reason}); trying again`);
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}
