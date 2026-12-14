import type { RequestHandler } from "express";
import request from "supertest";
import { beforeEach, describe, it, vi } from "vitest";
import { UserRole, type PrismaClient } from "../src/generated/prisma/client.js";

const controllerHandlers = vi.hoisted(() => ({
  dispatchTransfer: vi.fn(),
  receiveTransfer: vi.fn(),
  closeTransfer: vi.fn(),
  getTransfer: vi.fn(),
  listTransfers: vi.fn(),
  listOpenShortfalls: vi.fn(),
  getTransferNote: vi.fn(),
  getInTransit: vi.fn(),
  createStockRequest: vi.fn(),
  listStockRequests: vi.fn(),
  fulfilStockRequest: vi.fn(),
}));

vi.mock("../src/modules/transfers/controller.js", () => ({
  createTransferController: () => controllerHandlers,
}));

import { createApp } from "../src/app.js";

describe("transfer and stock request routes", () => {
  const authenticate: RequestHandler = (_req, res, next) => {
    res.locals.auth = {
      userId: "user-1",
      companyId: "company-1",
      role: UserRole.YARD_SUPERVISOR,
    };
    next();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    controllerHandlers.dispatchTransfer.mockImplementation((_req, res) =>
      res.status(201).json({ route: "dispatch-transfer" }),
    );
    controllerHandlers.receiveTransfer.mockImplementation((_req, res) =>
      res.json({ route: "receive-transfer" }),
    );
    controllerHandlers.getTransfer.mockImplementation((_req, res) =>
      res.status(400).json({ route: "invalid-transfer-id" }),
    );
    controllerHandlers.createStockRequest.mockImplementation((_req, res) =>
      res.status(201).json({ route: "create-stock-request" }),
    );
    controllerHandlers.listStockRequests.mockImplementation((_req, res) =>
      res.json({ route: "list-stock-requests" }),
    );
    controllerHandlers.fulfilStockRequest.mockImplementation((_req, res) =>
      res.json({ route: "fulfil-stock-request" }),
    );
  });

  function app() {
    return createApp({
      corsOrigins: [],
      probes: {
        database: async () => undefined,
        redis: async () => undefined,
      },
      transfers: {
        prisma: {} as PrismaClient,
        authenticate,
      },
    });
  }

  it("keeps the fixed A.3 transfer endpoints at /api/v1/transfers", async () => {
    const server = app();

    await request(server)
      .post("/api/v1/transfers")
      .send({})
      .expect(201, { route: "dispatch-transfer" });
    await request(server)
      .post("/api/v1/transfers/123/receive")
      .send({})
      .expect(200, { route: "receive-transfer" });
  });

  it("mounts create, list, and fulfil at /api/v1/stock-requests", async () => {
    const server = app();

    await request(server)
      .post("/api/v1/stock-requests")
      .send({})
      .expect(201, { route: "create-stock-request" });
    await request(server)
      .get("/api/v1/stock-requests")
      .expect(200, { route: "list-stock-requests" });
    await request(server)
      .post("/api/v1/stock-requests/123/fulfil")
      .expect(200, { route: "fulfil-stock-request" });
  });

  it("does not alias stock requests under /api/v1/transfers", async () => {
    await request(app())
      .get("/api/v1/transfers/stock-requests")
      .expect(400, { route: "invalid-transfer-id" });
  });
});
