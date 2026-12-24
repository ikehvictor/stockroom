import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useSession } from "../app/session";
import { NotFoundPage } from "./NotFoundPage";
import { ItemSearchSelect, SiteSelect } from "../components/pickers";
import { PageHeader } from "../components/ui";
import {
  ApiError,
  createPurchaseOrder,
  createReceipt,
  fetchPurchaseOrders,
  fetchSuppliers,
  type ItemSummary,
  type PurchaseOrder,
  type Supplier,
  type UserRole,
} from "../lib/api";
import { useItemLookup, useSites } from "../lib/lookups";

/** The API checks these too; the screen only hides what a role cannot do. */
const ORDER_ROLES: UserRole[] = ["ADMINISTRATOR", "PURCHASE"];
const RECEIVE_ROLES: UserRole[] = ["ADMINISTRATOR", "YARD_SUPERVISOR", "SHOWROOM_MANAGER"];

let nextLineKey = 0;
interface OrderLineDraft {
  key: number;
  item: ItemSummary | null;
  qty: string;
}
const emptyOrderLine = (): OrderLineDraft => ({ key: nextLineKey++, item: null, qty: "" });

interface ReceiptDraft {
  /** One key per opened form: sending the same form again never receives the goods twice. */
  key: string;
  qty: Record<string, string>;
  pieces: Record<string, string>;
  slipNo: string;
  grossKg: string;
  tareKg: string;
  invoiceKg: string;
}
const emptyReceipt = (): ReceiptDraft => ({
  key: crypto.randomUUID(),
  qty: {},
  pieces: {},
  slipNo: "",
  grossKg: "",
  tareKg: "",
  invoiceKg: "",
});

/** Purchase orders, and receiving part or all of one. The API refuses more than was ordered. */
export function ReceivingPage() {
  const { session } = useSession();
  const role = session.user.role;
  return ORDER_ROLES.includes(role) || RECEIVE_ROLES.includes(role) ? <Receiving /> : <NotFoundPage forbidden />;
}

function Receiving() {
  const { session, expire } = useSession();
  const { token, user } = session;
  const canOrder = ORDER_ROLES.includes(user.role);
  const canReceiveAt = (siteId: string) =>
    RECEIVE_ROLES.includes(user.role) && (user.role === "ADMINISTRATOR" || user.siteIds.includes(siteId));

  const { sites } = useSites(token);
  const [orders, setOrders] = useState<PurchaseOrder[] | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);

  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [ordering, setOrdering] = useState(false);
  const [number, setNumber] = useState("");
  const [supplierId, setSupplierId] = useState("");
  const [siteId, setSiteId] = useState("");
  const [lines, setLines] = useState<OrderLineDraft[]>([emptyOrderLine()]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ReceiptDraft>(emptyReceipt);
  const detailRef = useRef<HTMLElement>(null);

  const selected = orders?.find((o) => o.id === selectedId) ?? null;
  const items = useItemLookup(token, selected?.lines.map((l) => l.itemId) ?? []);

  const failed = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) expire();
      else setError(err instanceof ApiError ? err.message : "Something went wrong. Please try again.");
    },
    [expire],
  );

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await fetchPurchaseOrders(token, signal);
        if (!signal?.aborted) setOrders(next);
      } catch (err) {
        if (!signal?.aborted) failed(err);
      }
    },
    [token, failed],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- state is set after the request answers
    void load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  useEffect(() => {
    if (!canOrder) return;
    const ctrl = new AbortController();
    fetchSuppliers(token, ctrl.signal).then(setSuppliers, (err: unknown) => {
      if (!ctrl.signal.aborted) failed(err);
    });
    return () => ctrl.abort();
  }, [token, canOrder, failed]);

  useEffect(() => {
    if (selectedId) detailRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, [selectedId]);

  function open(order: PurchaseOrder) {
    setSelectedId(order.id);
    setReceipt(emptyReceipt());
    setOrdering(false);
    setError("");
    setNotice("");
  }

  async function submitOrder(event: FormEvent) {
    event.preventDefault();
    if (lines.some((l) => !l.item)) {
      setError("Pick each item from the list that appears as you type.");
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const order = await createPurchaseOrder(token, {
        number: number.trim(),
        supplierId,
        siteId,
        lines: lines.map((l) => ({ itemId: l.item!.id, orderedQty: l.qty.trim() })),
      });
      setOrders((current) => [order, ...(current ?? [])]);
      setOrdering(false);
      setNumber("");
      setSupplierId("");
      setSiteId("");
      setLines([emptyOrderLine()]);
      setNotice(`Purchase order ${order.number} raised.`);
    } catch (err) {
      failed(err);
    } finally {
      setSaving(false);
    }
  }

  async function submitReceipt(event: FormEvent) {
    event.preventDefault();
    if (!selected) return;
    const received = selected.lines.filter((l) => (receipt.qty[l.id] ?? "").trim() !== "");
    if (received.length === 0) {
      setError("Enter the quantity that arrived for at least one item.");
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await createReceipt(
        token,
        {
          purchaseOrderId: selected.id,
          ...(receipt.slipNo.trim() ? { slipNo: receipt.slipNo.trim() } : {}),
          ...(receipt.grossKg.trim() ? { grossKg: receipt.grossKg.trim() } : {}),
          ...(receipt.tareKg.trim() ? { tareKg: receipt.tareKg.trim() } : {}),
          ...(receipt.invoiceKg.trim() ? { invoiceKg: receipt.invoiceKg.trim() } : {}),
          lines: received.map((l) => ({
            poLineId: l.id,
            qty: receipt.qty[l.id]!.trim(),
            ...(receipt.pieces[l.id]?.trim() ? { pieces: Number(receipt.pieces[l.id]) } : {}),
          })),
        },
        receipt.key,
      );
      setOrders((current) => (current ?? []).map((o) => (o.id === result.purchaseOrder.id ? result.purchaseOrder : o)));
      setReceipt(emptyReceipt());
      setNotice(
        result.receipt.weightFlag
          ? `Received. The weighbridge weight (${result.receipt.netKg} kg) differs from the invoice (${result.receipt.invoiceKg} kg) by more than 0.5%, so it is flagged for Purchase.`
          : "Received. Stock is updated.",
      );
    } catch (err) {
      failed(err);
    } finally {
      setSaving(false);
    }
  }

  const receivable = selected !== null && selected.status === "OPEN" && canReceiveAt(selected.site.id);

  return (
    <div className="page">
      <PageHeader
        eyebrow="Stock"
        title="Receiving"
        description="Goods arrive against a purchase order, in one or several parts. More than was ordered is refused."
        actions={
          canOrder && (
            <button
              type="button"
              className="button-primary"
              onClick={() => {
                setOrdering((v) => !v);
                setSelectedId(null);
                setError("");
              }}
            >
              {ordering ? "Cancel order" : "+ New purchase order"}
            </button>
          )
        }
      />

      {error && (
        <p role="alert" className="reservation-error">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}

      {ordering && (
        <section className="panel reservation-form-panel">
          <h2>New purchase order</h2>
          <form onSubmit={(e) => void submitOrder(e)}>
            <div className="reservation-form-grid">
              <label className="field">
                <span>Order number *</span>
                <input value={number} maxLength={40} required onChange={(e) => setNumber(e.target.value)} />
              </label>
              <label className="field">
                <span>Supplier *</span>
                <select value={supplierId} required onChange={(e) => setSupplierId(e.target.value)}>
                  <option value="">Choose a supplier</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <SiteSelect label="Deliver to *" sites={sites} value={siteId} onChange={setSiteId} required />
            </div>
            {lines.map((line, index) => (
              <div className="reservation-line" key={line.key}>
                <div className="reservation-line-heading">
                  <strong>Item {index + 1}</strong>
                  {lines.length > 1 && (
                    <button
                      type="button"
                      className="button-ghost"
                      onClick={() => setLines((c) => c.filter((l) => l.key !== line.key))}
                    >
                      Remove
                    </button>
                  )}
                </div>
                <div className="reservation-form-grid">
                  <ItemSearchSelect
                    label="Item *"
                    token={token}
                    value={line.item}
                    required
                    onChange={(item) => setLines((c) => c.map((l) => (l.key === line.key ? { ...l, item } : l)))}
                  />
                  <label className="field">
                    <span>Quantity ordered{line.item ? ` (${line.item.baseUnit})` : ""} *</span>
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={line.qty}
                      required
                      onChange={(e) =>
                        setLines((c) => c.map((l) => (l.key === line.key ? { ...l, qty: e.target.value } : l)))
                      }
                    />
                  </label>
                </div>
              </div>
            ))}
            <div className="reservation-form-actions">
              <button type="button" className="button-secondary" onClick={() => setLines((c) => [...c, emptyOrderLine()])}>
                + Add another item
              </button>
              <button type="submit" className="button-primary" disabled={saving}>
                {saving ? "Saving…" : "Raise order"}
              </button>
            </div>
          </form>
        </section>
      )}

      <section className="panel">
        <div className="panel-header">
          <h2>Purchase orders</h2>
          <button type="button" className="button-secondary" onClick={() => void load()}>
            Refresh
          </button>
        </div>
        {orders === null ? (
          !error && <p>Loading purchase orders…</p>
        ) : orders.length === 0 ? (
          <p>No purchase orders yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="item-table">
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Supplier</th>
                  <th>Deliver to</th>
                  <th>Raised</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((o) => (
                  <tr key={o.id}>
                    <td data-label="Order">{o.number}</td>
                    <td data-label="Supplier">{o.supplier.name}</td>
                    <td data-label="Deliver to">{o.site.name}</td>
                    <td data-label="Raised">{new Date(o.createdAt).toLocaleDateString()}</td>
                    <td data-label="Status">
                      <span className={o.status === "OPEN" ? "status-active" : "status-expired"}>
                        {o.status === "OPEN" ? "Open" : "Fully received"}
                      </span>
                    </td>
                    <td data-label="Action">
                      <button type="button" className="button-small" onClick={() => open(o)}>
                        {o.status === "OPEN" && canReceiveAt(o.site.id) ? "Receive" : "View"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selected && (
        <section className="panel reservation-detail" ref={detailRef}>
          <div className="panel-header">
            <div>
              <h2>{selected.number}</h2>
              <p className="panel-note">
                {selected.supplier.name} to {selected.site.name}
              </p>
            </div>
            <button type="button" className="button-ghost" onClick={() => setSelectedId(null)}>
              Close
            </button>
          </div>
          <form onSubmit={(e) => void submitReceipt(e)}>
            <div className="table-scroll">
              <table className="item-table">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th>Ordered</th>
                    <th>Received</th>
                    <th>Still to come</th>
                    {receivable && <th>Arrived now</th>}
                  </tr>
                </thead>
                <tbody>
                  {selected.lines.map((l) => (
                    <tr key={l.id}>
                      <td data-label="Item">
                        {l.itemCode} · {l.itemName}
                      </td>
                      <td data-label="Ordered">
                        {l.orderedQty} {l.baseUnit}
                      </td>
                      <td data-label="Received">{l.receivedQty}</td>
                      <td data-label="Still to come">{l.openQty}</td>
                      {receivable && (
                        <td data-label="Arrived now">
                          <input
                            type="number"
                            min="0"
                            step="any"
                            aria-label={`Quantity arrived of ${l.itemCode}, in ${l.baseUnit}`}
                            value={receipt.qty[l.id] ?? ""}
                            onChange={(e) => setReceipt((r) => ({ ...r, qty: { ...r.qty, [l.id]: e.target.value } }))}
                          />
                          {items.get(l.itemId)?.tracksPieces && (
                            <input
                              type="number"
                              min="1"
                              step="1"
                              placeholder="Pieces"
                              aria-label={`Pieces counted of ${l.itemCode}`}
                              required={(receipt.qty[l.id] ?? "") !== ""}
                              value={receipt.pieces[l.id] ?? ""}
                              onChange={(e) =>
                                setReceipt((r) => ({ ...r, pieces: { ...r.pieces, [l.id]: e.target.value } }))
                              }
                            />
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {receivable && (
              <>
                <div className="reservation-form-grid">
                  {(
                    [
                      ["slipNo", "Slip number"],
                      ["grossKg", "Weighbridge gross (kg)"],
                      ["tareKg", "Weighbridge tare (kg)"],
                      ["invoiceKg", "Invoice weight (kg)"],
                    ] as const
                  ).map(([field, label]) => (
                    <label className="field" key={field}>
                      <span>{label}</span>
                      <input
                        type={field === "slipNo" ? "text" : "number"}
                        min={field === "slipNo" ? undefined : "0"}
                        step={field === "slipNo" ? undefined : "any"}
                        maxLength={field === "slipNo" ? 40 : undefined}
                        value={receipt[field]}
                        onChange={(e) => setReceipt((r) => ({ ...r, [field]: e.target.value }))}
                      />
                    </label>
                  ))}
                </div>
                <div className="reservation-form-actions">
                  <button type="submit" className="button-primary" disabled={saving}>
                    {saving ? "Saving…" : "Receive goods"}
                  </button>
                </div>
              </>
            )}
          </form>
        </section>
      )}
    </div>
  );
}
