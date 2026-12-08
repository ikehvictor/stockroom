import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, fetchItems } from "./api";
import { describeError } from "./errors";

describe("describeError", () => {
  it.each([
    [new ApiError(0, "network_error", "x"), "Can't reach StockRoom", true, false],
    [new ApiError(0, "timeout", "x"), "The server is taking too long", true, false],
    [new ApiError(401, "unauthorized", "x"), "Your session ended", false, true],
    [new ApiError(403, "forbidden", "x"), "Not allowed", false, false],
    [new ApiError(404, "not_found", "x"), "Not found", false, false],
    [new ApiError(429, "too_many_attempts", "x"), "Too many tries", true, false],
    [new ApiError(503, "service_unavailable", "x"), "StockRoom is busy or starting up", true, false],
    [new ApiError(500, "internal_error", "x"), "Couldn't load the items", true, false],
    [new TypeError("boom"), "Couldn't load the items", true, false],
  ])("describes %o", (err, title, retryable, signedOut) => {
    const p = describeError(err, "the items");
    expect(p).toMatchObject({ title, retryable, signedOut });
  });

  it("keeps the server's words for other 4xx, and its reference", () => {
    const p = describeError(new ApiError(400, "invalid_query", "limit: too big", "ref-1"), "the items");
    expect(p).toMatchObject({ message: "limit: too big", reference: "ref-1", retryable: false });
  });
});

describe("api errors", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reads the code, message and reference from an error body", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "invalid_query", message: "bad", requestId: "r-9" }), { status: 400 }),
    ));
    await expect(fetchItems("t", {})).rejects.toMatchObject({ status: 400, code: "invalid_query", message: "bad", requestId: "r-9" });
  });

  it("falls back to the header reference when the body is not JSON", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response("<html>Bad gateway</html>", { status: 502, headers: { "X-Request-Id": "hdr-1" } }),
    ));
    await expect(fetchItems("t", {})).rejects.toMatchObject({ status: 502, code: "http_error", requestId: "hdr-1" });
  });

  it("turns a failed connection into a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    await expect(fetchItems("t", {})).rejects.toMatchObject({ status: 0, code: "network_error" });
  });

  it("gives up with a timeout error when the server does not answer", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
    ));
    const result = fetchItems("t", {}).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toMatchObject({ status: 0, code: "timeout" });
  });

  it("passes a caller's cancel through unchanged", async () => {
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
    ));
    const ctrl = new AbortController();
    const result = fetchItems("t", {}, ctrl.signal).catch((e: unknown) => e);
    ctrl.abort();
    const err = await result;
    expect(err).not.toBeInstanceOf(ApiError);
    expect((err as Error).name).toBe("AbortError");
  });
});
