import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionContext } from "../app/session";
import type { RegradeRequest, Session, UserRole } from "../lib/api";
import { RegradesPage } from "./RegradesPage";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const YARD_SITE = { id: "site-yard", code: "UKK", name: "Ukkadam Yard", kind: "YARD" as const, hasWeighbridge: true };
const SHOWROOM_SITE = {
  id: "site-showroom",
  code: "GP",
  name: "Gandhipuram",
  kind: "SHOWROOM" as const,
  hasWeighbridge: false,
};

const TILE_ITEM = {
  id: "item-tile",
  code: "ITM-00001",
  name: "Vitrified Tile",
  category: "Tiles",
  brand: "Marudham",
  sizeGrade: "600x600",
  baseUnit: "BOX",
  lengthMm: null,
  tracksPieces: false,
  active: true,
};

function makeRegrade(overrides: Partial<RegradeRequest> = {}): RegradeRequest {
  return {
    id: overrides.id ?? "req-11112222-3333-4444-5555-666677778888",
    companyId: "comp-1",
    siteId: overrides.siteId ?? "site-yard",
    siteCode: overrides.siteCode ?? "UKK",
    siteName: overrides.siteName ?? "Ukkadam Yard",
    locationId: overrides.locationId ?? "loc-main",
    locationCode: overrides.locationCode ?? "MAIN",
    itemId: overrides.itemId ?? "item-tile",
    itemCode: overrides.itemCode ?? "ITM-00001",
    itemName: overrides.itemName ?? "Vitrified Tile",
    baseUnit: overrides.baseUnit ?? "BOX",
    tracksPieces: overrides.tracksPieces ?? false,
    fromGrade: "GOOD",
    toGrade: overrides.toGrade ?? "SECONDS",
    lengthMm: overrides.lengthMm ?? 0,
    qty: overrides.qty ?? "5",
    pieces: overrides.pieces ?? null,
    reasonCode: overrides.reasonCode ?? "BREAKAGE",
    note: overrides.note ?? "Chipped edge",
    boxQty: overrides.boxQty === undefined ? "5" : overrides.boxQty,
    kgQty: overrides.kgQty === undefined ? null : overrides.kgQty,
    costValue: overrides.costValue ?? "1500.0000",
    requiresAdminApproval: overrides.requiresAdminApproval ?? false,
    status: overrides.status ?? "APPROVED",
    requestedBy: "user-sup",
    requestedByName: overrides.requestedByName ?? "Murugan Yard",
    approvedBy: overrides.approvedBy ?? null,
    approvedByName: overrides.approvedByName ?? null,
    rejectedBy: overrides.rejectedBy ?? null,
    rejectedByName: overrides.rejectedByName ?? null,
    approvedAt: overrides.approvedAt ?? null,
    rejectedAt: overrides.rejectedAt ?? null,
    rejectionReason: overrides.rejectionReason ?? null,
    movementId: overrides.movementId ?? null,
    createdAt: "2026-12-25T10:00:00.000Z",
    updatedAt: "2026-12-25T10:00:00.000Z",
  };
}

interface MockHandlers {
  list?: (url: string) => Response | Promise<Response>;
  detail?: (url: string) => Response;
  create?: (body: Record<string, unknown>, key: string | undefined) => Response;
  approve?: (url: string) => Response;
  reject?: (url: string, body: { reason: string }) => Response;
}

function renderRegrades(role: UserRole, siteIds: string[], handlers: MockHandlers = {}) {
  const requests: Array<{ url: string; method: string; body?: unknown; key?: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/v1/sites")) {
        return json(200, { sites: [YARD_SITE, SHOWROOM_SITE] });
      }
      if (url.includes("/api/v1/locations")) {
        return json(200, { locations: [{ id: "loc-main", code: "MAIN", siteId: "site-yard" }] });
      }
      if (url.includes("/api/v1/items")) {
        return json(200, { items: [TILE_ITEM], total: 1, limit: 20, offset: 0 });
      }
      if (url.includes("/api/v1/stock?")) {
        return json(200, {
          productId: TILE_ITEM.id,
          item: { id: TILE_ITEM.id, code: TILE_ITEM.code, name: TILE_ITEM.name, baseUnit: "BOX", tracksPieces: false },
          available: "40",
          seconds: "5",
          scrap: "2",
          inTransit: "0",
          bySite: [{ siteId: "site-yard", siteCode: "UKK", siteName: "Ukkadam Yard", siteKind: "YARD", available: "40", good: "40", seconds: "5", scrap: "2" }],
          buckets: [{ siteId: "site-yard", siteName: "Ukkadam Yard", locationId: "loc-main", locationCode: "MAIN", grade: "GOOD", lengthMm: 0, qty: "40", pieces: 0 }],
          hiddenBuckets: 0,
        });
      }
      if (method === "POST" && url.endsWith("/api/v1/regrades")) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const key = (init?.headers as Record<string, string>)["Idempotency-Key"];
        requests.push({ url, method, body, key });
        return handlers.create ? handlers.create(body, key) : json(201, { regrade: makeRegrade(), movement: null });
      }
      if (method === "POST" && url.endsWith("/approve")) {
        requests.push({ url, method });
        return handlers.approve ? handlers.approve(url) : json(200, { regrade: makeRegrade({ status: "APPROVED" }), movement: { id: "mov-1", seq: "1", type: "REGRADE", reference: "R", createdAt: "2026-12-25T10:05:00.000Z" } });
      }
      if (method === "POST" && url.endsWith("/reject")) {
        const body = JSON.parse(String(init?.body)) as { reason: string };
        requests.push({ url, method, body });
        return handlers.reject ? handlers.reject(url, body) : json(200, { regrade: makeRegrade({ status: "REJECTED", rejectionReason: body.reason }) });
      }
      if (method === "GET" && /\/api\/v1\/regrades\/[^?]+$/.test(url)) {
        requests.push({ url, method });
        return handlers.detail ? handlers.detail(url) : json(200, { regrade: makeRegrade() });
      }
      if (method === "GET" && url.includes("/api/v1/regrades")) {
        requests.push({ url, method });
        return handlers.list ? handlers.list(url) : json(200, { regrades: [] });
      }
      return json(404, { error: "not_found" });
    }),
  );

  const session: Session = {
    token: "tok",
    user: { id: "user-1", companyId: "comp-1", name: "Test User", login: "test", role, siteIds, sites: [YARD_SITE] },
  };
  render(
    <MemoryRouter>
      <SessionContext.Provider value={{ session, signOut: vi.fn(), expire: vi.fn() }}>
        <RegradesPage />
      </SessionContext.Provider>
    </MemoryRouter>,
  );
  return requests;
}

describe("RegradesPage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("renders list, status filters, and handles empty and API error states", async () => {
    const approved = makeRegrade({ id: "req-approved", status: "APPROVED", toGrade: "SECONDS" });
    const reqs = renderRegrades("YARD_SUPERVISOR", ["site-yard"], {
      list: (url) => {
        if (url.includes("status=REJECTED")) return json(200, { regrades: [] });
        return json(200, { regrades: [approved] });
      },
    });

    expect(await screen.findByText("Vitrified Tile", { exact: false })).toBeInTheDocument();
    expect(screen.getByText("Approved", { selector: "span.transfer-status" })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Filter by status"), { target: { value: "REJECTED" } });
    expect(await screen.findByText("No regrade requests match the current filters.")).toBeInTheDocument();
    expect(reqs.some((r) => r.url.includes("status=REJECTED"))).toBe(true);
  });

  it("shows API error state cleanly when loading regrade requests fails", async () => {
    renderRegrades("ADMINISTRATOR", [], {
      list: () => json(503, { error: "service_unavailable", message: "DB unavailable" }),
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("StockRoom is busy or starting up");
  });

  it("validates create form fields including OTHER requiring a note", async () => {
    renderRegrades("YARD_SUPERVISOR", ["site-yard"]);
    fireEvent.click(await screen.findByRole("button", { name: "+ New regrade request" }));

    const formPanel = screen.getByRole("region", { name: "New regrade request" });
    // Empty submit fails site validation
    fireEvent.click(within(formPanel).getByRole("button", { name: "Submit regrade request" }));
    expect(await within(formPanel).findByRole("alert")).toHaveTextContent("Please select a site.");

    // Select permitted site -> pick item -> negative/zero quantity validation
    fireEvent.change(within(formPanel).getByLabelText("Site"), { target: { value: "site-yard" } });
    const itemInput = within(formPanel).getByLabelText("Item");
    fireEvent.change(itemInput, { target: { value: "ITM" } });
    await waitFor(() => expect(within(formPanel).getByDisplayValue("ITM")).toBeInTheDocument());
    await waitFor(() => expect(document.querySelector("datalist option")).toBeTruthy());
    fireEvent.change(itemInput, { target: { value: "ITM-00001 · Vitrified Tile" } });

    expect(await within(formPanel).findByText(/Available Good stock \(BOX\): 40/)).toBeInTheDocument();

    fireEvent.change(within(formPanel).getByLabelText("Quantity"), { target: { value: "-3" } });
    fireEvent.change(within(formPanel).getByLabelText("Reason code"), { target: { value: "OTHER" } });
    fireEvent.click(within(formPanel).getByRole("button", { name: "Submit regrade request" }));
    expect(await within(formPanel).findByRole("alert")).toHaveTextContent("Quantity must be greater than zero.");

    fireEvent.change(within(formPanel).getByLabelText("Quantity"), { target: { value: "5" } });
    fireEvent.click(within(formPanel).getByRole("button", { name: "Submit regrade request" }));
    expect(await within(formPanel).findByRole("alert")).toHaveTextContent('A note is required when reason code is "Other".');
  });

  it("submits GOOD -> SECONDS (auto-approved) and GOOD -> SCRAP (pending admin approval feedback)", async () => {
    const autoReq = makeRegrade({
      id: "req-auto-1",
      status: "APPROVED",
      toGrade: "SECONDS",
      qty: "5",
      boxQty: "5",
      costValue: "1500.0000",
      movementId: "mov-99",
    });
    const pendingReq = makeRegrade({
      id: "req-pend-2",
      status: "PENDING",
      toGrade: "SCRAP",
      qty: "25",
      boxQty: "25",
      costValue: "7500.0000",
      requiresAdminApproval: true,
      movementId: null,
    });

    let call = 0;
    const sent = renderRegrades("YARD_SUPERVISOR", ["site-yard"], {
      create: () => {
        call += 1;
        return call === 1
          ? json(201, { regrade: autoReq, movement: { id: "mov-99", seq: "1", type: "REGRADE", reference: "R", createdAt: "2026-12-25T10:00:00Z" } })
          : json(201, { regrade: pendingReq, movement: null });
      },
    });

    // 1. GOOD -> SECONDS auto-approved
    fireEvent.click(await screen.findByRole("button", { name: "+ New regrade request" }));
    let formPanel = screen.getByRole("region", { name: "New regrade request" });
    fireEvent.change(within(formPanel).getByLabelText("Site"), { target: { value: "site-yard" } });
    let itemInput = within(formPanel).getByLabelText("Item");
    fireEvent.change(itemInput, { target: { value: "ITM" } });
    await waitFor(() => expect(document.querySelector("datalist option")).toBeTruthy());
    fireEvent.change(itemInput, { target: { value: "ITM-00001 · Vitrified Tile" } });
    fireEvent.change(within(formPanel).getByLabelText("Quantity"), { target: { value: "5" } });
    fireEvent.change(within(formPanel).getByLabelText("Reason code"), { target: { value: "BREAKAGE" } });
    fireEvent.click(within(formPanel).getByRole("button", { name: "Submit regrade request" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Regrade approved and posted (5 BOX Good → Seconds).");

    // 2. GOOD -> SCRAP exceeding 20 BOX -> shows Pending administrator approval feedback
    fireEvent.click(screen.getByRole("button", { name: "+ New regrade request" }));
    formPanel = screen.getByRole("region", { name: "New regrade request" });
    fireEvent.change(within(formPanel).getByLabelText("Site"), { target: { value: "site-yard" } });
    itemInput = within(formPanel).getByLabelText("Item");
    fireEvent.change(itemInput, { target: { value: "ITM" } });
    await waitFor(() => expect(document.querySelector("datalist option")).toBeTruthy());
    fireEvent.change(itemInput, { target: { value: "ITM-00001 · Vitrified Tile" } });
    fireEvent.change(within(formPanel).getByLabelText("Destination grade"), { target: { value: "SCRAP" } });
    fireEvent.change(within(formPanel).getByLabelText("Quantity"), { target: { value: "25" } });
    fireEvent.change(within(formPanel).getByLabelText("Reason code"), { target: { value: "BREAKAGE" } });
    fireEvent.click(within(formPanel).getByRole("button", { name: "Submit regrade request" }));

    const statusBanner = await screen.findByRole("status");
    expect(statusBanner).toHaveTextContent("Pending administrator approval required.");
    expect(statusBanner).toHaveTextContent("Quantity (25 BOX) exceeds 20 BOX");

    const posts = sent.filter((r) => r.method === "POST" && r.url.endsWith("/api/v1/regrades"));
    expect(posts).toHaveLength(2);
    expect(posts[0]?.key).toBeTruthy();
    expect(posts[1]?.key).not.toBe(posts[0]?.key);
  });

  it("supports administrator Pending Approvals queue, approve confirmation, and rejection with mandatory reason", async () => {
    const pendingItem = makeRegrade({
      id: "req-pend-admin",
      status: "PENDING",
      toGrade: "SCRAP",
      qty: "25",
      boxQty: "25",
      costValue: "12000.0000",
      requiresAdminApproval: true,
    });
    const approvedItem = makeRegrade({
      id: "req-pend-admin",
      status: "APPROVED",
      toGrade: "SCRAP",
      qty: "25",
      boxQty: "25",
      costValue: "12000.0000",
      approvedBy: "user-1",
      approvedByName: "Test User",
      approvedAt: "2026-12-25T10:10:00.000Z",
      movementId: "mov-approved",
    });

    let queue: RegradeRequest[] = [pendingItem];
    const reqs = renderRegrades("ADMINISTRATOR", [], {
      list: (url) => {
        if (url.includes("status=PENDING")) return json(200, { regrades: queue.filter((r) => r.status === "PENDING") });
        return json(200, { regrades: queue });
      },
      approve: () => {
        queue = [approvedItem];
        return json(200, {
          regrade: approvedItem,
          movement: { id: "mov-approved", seq: "1", type: "REGRADE", reference: "R", createdAt: "2026-12-25T10:10:00Z" },
        });
      },
      reject: (_url, body) => {
        const rejected = makeRegrade({
          id: "req-pend-admin",
          status: "REJECTED",
          rejectedBy: "user-1",
          rejectedByName: "Test User",
          rejectedAt: "2026-12-25T10:10:00.000Z",
          rejectionReason: body.reason,
        });
        queue = [rejected];
        return json(200, { regrade: rejected });
      },
    });

    const pendingPanel = await screen.findByRole("region", { name: "Pending approvals" });
    expect(within(pendingPanel).getByText("Pending approvals (1)")).toBeInTheDocument();

    // Test reject dialog empty-reason validation first, then cancel
    fireEvent.click(within(pendingPanel).getByRole("button", { name: "Reject" }));
    const rejectDialog = await screen.findByRole("dialog", { name: "Reject regrade request" });
    fireEvent.click(within(rejectDialog).getByRole("button", { name: "Confirm rejection" }));
    expect(await within(rejectDialog).findByRole("alert")).toHaveTextContent("Rejection reason is required.");
    fireEvent.click(within(rejectDialog).getByRole("button", { name: "Cancel" }));

    // Test approve confirmation dialog
    fireEvent.click(within(pendingPanel).getByRole("button", { name: "Approve" }));
    const approveDialog = await screen.findByRole("dialog", { name: "Confirm administrator approval" });
    fireEvent.click(within(approveDialog).getByRole("button", { name: "Confirm approval" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Regrade approved and posted");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Pending approvals" })).not.toBeInTheDocument());
    expect(reqs.some((r) => r.method === "POST" && r.url.endsWith("/approve"))).toBe(true);

    // Reject flow on another pending request
    const pending2 = makeRegrade({ id: "req-pend-reject", status: "PENDING", requiresAdminApproval: true });
    queue = [pending2];
    fireEvent.change(screen.getByLabelText("Filter by status"), { target: { value: "PENDING" } });
    const panel2 = await screen.findByRole("region", { name: "Pending approvals" });
    fireEvent.click(within(panel2).getByRole("button", { name: "Reject" }));
    const rejectDialog2 = await screen.findByRole("dialog", { name: "Reject regrade request" });
    fireEvent.change(within(rejectDialog2).getByLabelText("Rejection reason"), { target: { value: "Still sellable" } });
    fireEvent.click(within(rejectDialog2).getByRole("button", { name: "Confirm rejection" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Regrade request rejected: Still sellable");
    expect(reqs.some((r) => r.method === "POST" && r.url.endsWith("/reject"))).toBe(true);
  });

  it("enforces role-based UI visibility across VIEWER, YARD_SUPERVISOR, and SHOWROOM_STAFF", async () => {
    // VIEWER: read-only, cannot create or approve/reject
    renderRegrades("VIEWER", [], {
      list: () => json(200, { regrades: [makeRegrade({ status: "PENDING", requiresAdminApproval: true })] }),
    });
    expect(await screen.findByRole("heading", { level: 1, name: "Stock regrading & approval" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "+ New regrade request" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Pending approvals" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();

    // SHOWROOM_STAFF: forbidden
    renderRegrades("SHOWROOM_STAFF", ["site-showroom"]);
    expect(await screen.findByRole("heading", { level: 1, name: "Not available for your role" })).toBeInTheDocument();
  });
});
