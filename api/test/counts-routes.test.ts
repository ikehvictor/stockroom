import type { RequestHandler } from "express";
import request from "supertest";
import { beforeEach, describe, it, vi } from "vitest";
import { UserRole, type PrismaClient } from "../src/generated/prisma/client.js";

const controllerHandlers = vi.hoisted(() => ({
  createCount: vi.fn(),
  addLines: vi.fn(),
  listCounts: vi.fn(),
  getCount: vi.fn(),
  submitCount: vi.fn(),
  approveCount: vi.fn(),
  rejectCount: vi.fn(),
  postCount: vi.fn(),
}));

vi.mock("../src/modules/counts/service.js", () => ({
  createCountService: () => ({}),
}));

vi.mock("../src/modules/counts/controller.js", () => ({
  createCountController: () => controllerHandlers,
}));

import { createApp } from "../src/app.js";

describe("count route addresses", () => {
  const authenticate: RequestHandler = (_req, res, next) => {
    res.locals.auth = {
      userId: "user-1",
      companyId: "company-1",
      role: UserRole.ADMINISTRATOR,
    };
    next();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    controllerHandlers.createCount.mockImplementation((_req, res) =>
      res.status(201).json({ route: "create-count" }),
    );
    controllerHandlers.approveCount.mockImplementation((_req, res) =>
      res.json({ route: "approve-count" }),
    );
  });

  function app() {
    return createApp({
      corsOrigins: [],
      probes: {
        database: async () => undefined,
        redis: async () => undefined,
      },
      counts: {
        prisma: {} as PrismaClient,
        authenticate,
      },
    });
  }

  it("mounts the fixed A.3 count creation and approval addresses", async () => {
    const server = app();
    await request(server)
      .post("/api/v1/counts")
      .send({})
      .expect(201, { route: "create-count" });
    await request(server)
      .post("/api/v1/counts/count-123/approve")
      .send({})
      .expect(200, { route: "approve-count" });
  });

  it("does not add an extra /counts segment to the fixed addresses", async () => {
    await request(app())
      .post("/api/v1/counts/counts/count-123/approve")
      .send({})
      .expect(404);
  });
});
