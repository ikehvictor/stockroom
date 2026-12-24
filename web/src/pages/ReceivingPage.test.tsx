import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionContext } from "../app/session";
import type { Session, UserRole } from "../lib/api";
import { ReceivingPage } from "./ReceivingPage";

const line = { id: "l1", itemId: "i1", itemCode: "ITM-1", itemName: "Tile", baseUnit: "BOX", tracksPieces: false, orderedQty: "10", receivedQty: "0", openQty: "10" };
const order = {
  id: "po1", number: "PO-1", status: "OPEN", supplier: { id: "s1", name: "Supplier A" },
  site: { id: "yard", name: "Ukkadam Yard" }, createdAt: "2026-12-21T10:00:00Z", lines: [line],
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function show(role: UserRole, siteIds: string[], receipts: Array<() => Response>) {
  const sent: Array<{ key: string | undefined; body: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/receipts")) {
      sent.push({ key: (init!.headers as Record<string, string>)["Idempotency-Key"], body: JSON.parse(String(init!.body)) });
      return receipts.shift()!();
    }
    if (url.endsWith("/purchase-orders")) return json(200, { purchaseOrders: [order] });
    if (url.endsWith("/suppliers")) return json(200, { suppliers: [] });
    if (url.endsWith("/sites")) return json(200, { sites: [] });
    return json(200, { items: [], total: 0, limit: 100, offset: 0 });
  }));
  const session = { token: "t", user: { id: "u", companyId: "c", name: "Test", login: "t", role, siteIds, sites: [] } } as Session;
  render(
    <MemoryRouter>
      <SessionContext.Provider value={{ session, signOut: vi.fn(), expire: vi.fn() }}>
        <ReceivingPage />
      </SessionContext.Provider>
    </MemoryRouter>,
  );
  return sent;
}

describe("ReceivingPage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows an over-receipt refusal, then receives a part and shows what is still to come", async () => {
    const after = { ...order, lines: [{ ...line, receivedQty: "4", openQty: "6" }] };
    const sent = show("YARD_SUPERVISOR", ["yard"], [
      () => json(422, { error: "over_receipt", message: "Above the ordered quantity" }),
      () => json(201, { receipt: { id: "r", netKg: null, invoiceKg: null, weightFlag: false }, purchaseOrder: after }),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Receive" }));
    const qty = screen.getByLabelText(/Quantity arrived of ITM-1/);
    fireEvent.change(qty, { target: { value: "11" } });
    fireEvent.click(screen.getByRole("button", { name: "Receive goods" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Above the ordered quantity");

    fireEvent.change(qty, { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: "Receive goods" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Stock is updated"));
    expect(screen.getByText("6")).toBeInTheDocument();
    expect(sent[1]!.body).toEqual({ purchaseOrderId: "po1", lines: [{ poLineId: "l1", qty: "4" }] });
    expect(sent[0]!.key).toBeTruthy();
    expect(sent[1]!.key).toBe(sent[0]!.key);
  });

  it("reuses the same key when the order is closed and reopened after a lost answer", async () => {
    const sent = show("YARD_SUPERVISOR", ["yard"], [
      () => json(503, { error: "unavailable", message: "Try later" }),
      () => json(200, { receipt: { id: "r", netKg: null, invoiceKg: null, weightFlag: false }, purchaseOrder: order }),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Receive" }));
    fireEvent.change(screen.getByLabelText(/Quantity arrived of ITM-1/), { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: "Receive goods" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("only ever saved once");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Receive" }));
    expect(screen.getByLabelText(/Quantity arrived of ITM-1/)).toHaveValue(4);
    fireEvent.click(screen.getByRole("button", { name: "Receive goods" }));
    await screen.findByRole("status");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  it("lets Purchase raise orders but not receive", async () => {
    show("PURCHASE", ["yard"], []);
    expect(await screen.findByRole("button", { name: "View" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+ New purchase order" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Receive" })).not.toBeInTheDocument();
  });

  it("is closed to a viewer", () => {
    show("VIEWER", [], []);
    expect(screen.queryByText("Purchase orders")).not.toBeInTheDocument();
  });
});
