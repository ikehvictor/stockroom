import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { withStartupClient } from "../src/lib/startup-client.js";

const { DATABASE_URL } = loadEnv();
const FAST = { attemptTimeoutMs: 300, retryDelayMs: 10 };

describe("startup database client", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    closers.splice(0).forEach((close) => close());
    vi.restoreAllMocks();
  });

  /** Sits in front of PostgreSQL; the first `silent` connections are accepted but never answered. */
  async function proxy(silent: number): Promise<{ url: string; connections: () => number }> {
    const target = new URL(DATABASE_URL);
    const sockets: net.Socket[] = [];
    let count = 0;
    const server = net.createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => undefined);
      count += 1;
      if (count <= silent) return;
      const upstream = net.connect(Number(target.port || 5432), target.hostname);
      sockets.push(upstream);
      upstream.on("error", () => undefined);
      socket.pipe(upstream).pipe(socket);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => {
      sockets.forEach((s) => s.destroy());
      server.close();
    });
    const url = new URL(DATABASE_URL);
    url.hostname = "127.0.0.1";
    url.port = String((server.address() as net.AddressInfo).port);
    return { url: url.toString(), connections: () => count };
  }

  it("gives up on a silent connection and succeeds on the next one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const db = await proxy(1);
    const value = await withStartupClient(
      db.url,
      async (client) => (await client.query<{ n: number }>("SELECT 1 AS n")).rows[0]?.n,
      { ...FAST, attemptTimeoutMs: 1_500 },
    );
    expect(value).toBe(1);
    expect(db.connections()).toBe(2);
  });

  it("fails after the last attempt instead of waiting forever", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const db = await proxy(99);
    await expect(withStartupClient(db.url, async () => "never", FAST)).rejects.toThrow("did not answer");
    expect(db.connections()).toBe(3);
  });

  it("lets go of what a stuck attempt had locked", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let runs = 0;
    const value = await withStartupClient(
      DATABASE_URL,
      async (client) => {
        runs += 1;
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext('stockroom.test_startup_client'))");
        if (runs === 1) await new Promise(() => undefined);
        await client.query("COMMIT");
        return "done";
      },
      { ...FAST, attemptTimeoutMs: 1_500 },
    );
    expect(value).toBe("done");
    expect(runs).toBe(2);
  });

  it("does not retry a real database error", async () => {
    let runs = 0;
    await expect(
      withStartupClient(DATABASE_URL, async (client) => {
        runs += 1;
        await client.query("SELECT * FROM no_such_table");
      }),
    ).rejects.toThrow("no_such_table");
    expect(runs).toBe(1);
  });
});
