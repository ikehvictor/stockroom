
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useSession } from "../app/session";
import {
  ApiError,
  fetchTransfers,
  fetchTransfer,
  fetchItems,
  dispatchTransfer,
  receiveTransfer,
  closeTransfer,
  type Transfer,
  type StockGrade,
  type ItemSummary,
  type TransferStatus,
} from "../lib/api";

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong. Please try again.";
}

function formatDate(value: string | null | undefined): string {
  if (!value) return "—";

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";

  return date.toLocaleString();
}

type DispatchLineDraft = {
  itemId: string;
  unit: string;
  qty: string;
  pieces: string;
  grade: StockGrade;
  lengthMm: string;
  locationId: string;
};

const emptyDispatchLine = (): DispatchLineDraft => ({
  itemId: "",
  unit: "",
  qty: "",
  pieces: "",
  grade: "GOOD",
  lengthMm: "",
  locationId: "",
});

type ReceiveLineDraft = {
  lineId: number;
  receivedQty: string;
  receivedPieces: string;
};

export function TransfersPage() {
  const { session } = useSession();

  // Dispatch form
  const [showDispatchForm, setShowDispatchForm] = useState(false);
  const [dispatching, setDispatching] = useState(false);

  const [dispatchForm, setDispatchForm] = useState({
    fromSiteId: "",
    toSiteId: "",
    truckNo: "",
    driver: "",
    slipNo: "",
    weightOutKg: "",
  });

  const [dispatchLines, setDispatchLines] = useState<DispatchLineDraft[]>([
    emptyDispatchLine(),
  ]);

  // Item catalogue
  const [items, setItems] = useState<ItemSummary[]>([]);
  const [itemsLoading, setItemsLoading] = useState(false);

  // Receive form
  const [showReceiveForm, setShowReceiveForm] = useState(false);
  const [receiving, setReceiving] = useState(false);
  const [weightInKg, setWeightInKg] = useState("");
  const [receiveLines, setReceiveLines] = useState<ReceiveLineDraft[]>([]);

  // Close shortfall form
  const [showCloseForm, setShowCloseForm] = useState(false);
  const [closing, setClosing] = useState(false);
  const [closeReason, setCloseReason] = useState("");
  const [closeNote, setCloseNote] = useState("");

  // Transfer register
  const [filter, setFilter] = useState<TransferStatus | "ALL">("ALL");
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [selected, setSelected] = useState<Transfer | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const loadTransfers = useCallback(async () => {
    try {
      const result = await fetchTransfers(
        session.token,
        filter === "ALL" ? {} : { status: filter },
      );

      setTransfers(result);
      setError("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [session.token, filter]);

  useEffect(() => {
  void Promise.resolve().then(loadTransfers);
}, [loadTransfers]);

  function changeFilter(value: TransferStatus | "ALL") {
    setLoading(true);
    setFilter(value);
  }

  // Load active items for the dispatch dropdown
  useEffect(() => {
    async function loadItems() {
      setItemsLoading(true);

      try {
        const result = await fetchItems(session.token);
        setItems(result.items.filter((item) => item.active));
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setItemsLoading(false);
      }
    }

    void loadItems();
  }, [session.token]);

  // Open transfer details
  async function openDetails(id: number) {
    setDetailLoading(true);
    setError("");

    try {
      const result = await fetchTransfer(session.token, id);

      setSelected(result);

      setReceiveLines(
        result.lines.map((line) => ({
          lineId: line.id,
          receivedQty: String(line.receivedQty ?? ""),
          receivedPieces: String(line.receivedPieces ?? ""),
        })),
      );

      setShowReceiveForm(false);
      setWeightInKg("");
      setShowCloseForm(false);
      setCloseReason("");
      setCloseNote("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDetailLoading(false);
    }
  }

  const inTransitCount = transfers.filter(
    (transfer) => transfer.status === "IN_TRANSIT",
  ).length;

  const shortCount = transfers.filter(
    (transfer) => transfer.status === "SHORT_OPEN",
  ).length;

  const closedCount = transfers.filter(
    (transfer) => transfer.status === "CLOSED",
  ).length;

  // Dispatch stock
  async function handleDispatch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (dispatchForm.fromSiteId.trim() === dispatchForm.toSiteId.trim()) {
      setError("Source and destination sites must be different.");
      return;
    }

    setDispatching(true);
    setError("");

    try {
      await dispatchTransfer(session.token, {
        fromSiteId: dispatchForm.fromSiteId.trim(),
        toSiteId: dispatchForm.toSiteId.trim(),
        truckNo: dispatchForm.truckNo.trim(),
        driver: dispatchForm.driver.trim(),

        ...(dispatchForm.slipNo.trim()
          ? { slipNo: dispatchForm.slipNo.trim() }
          : {}),

        ...(dispatchForm.weightOutKg
          ? { weightOutKg: Number(dispatchForm.weightOutKg) }
          : {}),

        lines: dispatchLines.map((line) => ({
          itemId: line.itemId,
          unit: line.unit.trim(),
          qty: Number(line.qty),

          ...(line.pieces
            ? { pieces: Number(line.pieces) }
            : {}),

          grade: line.grade,

          ...(line.lengthMm
            ? { lengthMm: Number(line.lengthMm) }
            : {}),

          ...(line.locationId.trim()
            ? { locationId: line.locationId.trim() }
            : {}),
        })),
      });

      setShowDispatchForm(false);

      setDispatchForm({
        fromSiteId: "",
        toSiteId: "",
        truckNo: "",
        driver: "",
        slipNo: "",
        weightOutKg: "",
      });

      setDispatchLines([emptyDispatchLine()]);

      await loadTransfers();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDispatching(false);
    }
  }

  // Receive dispatched stock
  async function handleReceive(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!selected) return;

    setReceiving(true);
    setError("");

    try {
      await receiveTransfer(session.token, selected.id, {
        ...(weightInKg
          ? { weightInKg: Number(weightInKg) }
          : {}),

        lines: receiveLines.map((line) => ({
          lineId: line.lineId,
          receivedQty: Number(line.receivedQty),

          ...(line.receivedPieces
            ? { receivedPieces: Number(line.receivedPieces) }
            : {}),
        })),
      });

      setShowReceiveForm(false);
      setWeightInKg("");
      setReceiveLines([]);

      await openDetails(selected.id);
      await loadTransfers();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setReceiving(false);
    }
  }

  // Close an open shortfall
  async function handleCloseShortfall(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!selected) return;

    setClosing(true);
    setError("");

    try {
      await closeTransfer(session.token, selected.id, {
        reasonCode: "OTHER",
        note: [closeReason.trim(), closeNote.trim()]
          .filter(Boolean)
          .join(" — "),
      });

      setShowCloseForm(false);
      setCloseReason("");
      setCloseNote("");

      await openDetails(selected.id);
      await loadTransfers();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setClosing(false);
    }
  }

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>Transfers</h1>
          <p>Track stock movements between your sites.</p>
        </div>

        <button
          className="button-primary"
          onClick={() => setShowDispatchForm((value) => !value)}
        >
          {showDispatchForm ? "Cancel dispatch" : "+ New transfer"}
        </button>
      </header>

      {error && <p className="reservation-error">{error}</p>}

      {/* Dispatch form */}
      {showDispatchForm && (
        <section className="panel" style={{ marginBottom: 20 }}>
          <div className="panel-header">
            <div>
              <h2>Dispatch stock</h2>
              <p className="panel-note">
                Create a transfer between two sites.
              </p>
            </div>
          </div>

          <form onSubmit={handleDispatch}>
            <div className="reservation-form-grid">
              <label>
                Source site ID
                <input
                  required
                  value={dispatchForm.fromSiteId}
                  onChange={(e) =>
                    setDispatchForm({
                      ...dispatchForm,
                      fromSiteId: e.target.value,
                    })
                  }
                />
              </label>

              <label>
                Destination site ID
                <input
                  required
                  value={dispatchForm.toSiteId}
                  onChange={(e) =>
                    setDispatchForm({
                      ...dispatchForm,
                      toSiteId: e.target.value,
                    })
                  }
                />
              </label>

              <label>
                Truck number
                <input
                  required
                  value={dispatchForm.truckNo}
                  onChange={(e) =>
                    setDispatchForm({
                      ...dispatchForm,
                      truckNo: e.target.value,
                    })
                  }
                />
              </label>

              <label>
                Driver name
                <input
                  required
                  value={dispatchForm.driver}
                  onChange={(e) =>
                    setDispatchForm({
                      ...dispatchForm,
                      driver: e.target.value,
                    })
                  }
                />
              </label>

              <label>
                Slip number
                <input
                  value={dispatchForm.slipNo}
                  onChange={(e) =>
                    setDispatchForm({
                      ...dispatchForm,
                      slipNo: e.target.value,
                    })
                  }
                />
              </label>

              <label>
                Outgoing weight (kg)
                <input
                  type="number"
                  min="0.001"
                  step="0.001"
                  value={dispatchForm.weightOutKg}
                  onChange={(e) =>
                    setDispatchForm({
                      ...dispatchForm,
                      weightOutKg: e.target.value,
                    })
                  }
                />
              </label>
            </div>

            <h3 style={{ marginTop: 24 }}>Stock items</h3>

            {dispatchLines.map((line, index) => (
              <div
                key={index}
                className="reservation-form-grid"
                style={{
                  padding: 16,
                  marginBottom: 16,
                  border: "1px solid var(--border)",
                  borderRadius: 10,
                }}
              >
                <label>
                  Stock item
                  <select
                    required
                    value={line.itemId}
                    disabled={itemsLoading}
                    onChange={(e) => {
                      const selectedItem = items.find(
                        (item) => item.id === e.target.value,
                      );

                      setDispatchLines((current) =>
                        current.map((item, i) =>
                          i === index
                            ? {
                                ...item,
                                itemId: e.target.value,
                                unit: selectedItem?.baseUnit ?? item.unit,
                              }
                            : item,
                        ),
                      );
                    }}
                  >
                    <option value="">
                      {itemsLoading ? "Loading items..." : "Select item"}
                    </option>

                    {items.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.code} - {item.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label>
                  Unit
                  <input
                    required
                    value={line.unit}
                    placeholder="e.g. KG"
                    onChange={(e) =>
                      setDispatchLines((current) =>
                        current.map((item, i) =>
                          i === index
                            ? { ...item, unit: e.target.value }
                            : item,
                        ),
                      )
                    }
                  />
                </label>

                <label>
                  Quantity
                  <input
                    required
                    type="number"
                    min="0.001"
                    step="0.001"
                    value={line.qty}
                    onChange={(e) =>
                      setDispatchLines((current) =>
                        current.map((item, i) =>
                          i === index
                            ? { ...item, qty: e.target.value }
                            : item,
                        ),
                      )
                    }
                  />
                </label>

                <label>
                  Pieces
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={line.pieces}
                    onChange={(e) =>
                      setDispatchLines((current) =>
                        current.map((item, i) =>
                          i === index
                            ? { ...item, pieces: e.target.value }
                            : item,
                        ),
                      )
                    }
                  />
                </label>

                <label>
                  Grade
                  <select
                    value={line.grade}
                    onChange={(e) =>
                      setDispatchLines((current) =>
                        current.map((item, i) =>
                          i === index
                            ? {
                                ...item,
                                grade: e.target.value as StockGrade,
                              }
                            : item,
                        ),
                      )
                    }
                  >
                    <option value="GOOD">Good</option>
                    <option value="SECONDS">Seconds</option>
                    <option value="SCRAP">Scrap</option>
                  </select>
                </label>

                <label>
                  Length (mm)
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={line.lengthMm}
                    onChange={(e) =>
                      setDispatchLines((current) =>
                        current.map((item, i) =>
                          i === index
                            ? { ...item, lengthMm: e.target.value }
                            : item,
                        ),
                      )
                    }
                  />
                </label>

                <label>
                  Source location ID
                  <input
                    value={line.locationId}
                    onChange={(e) =>
                      setDispatchLines((current) =>
                        current.map((item, i) =>
                          i === index
                            ? { ...item, locationId: e.target.value }
                            : item,
                        ),
                      )
                    }
                  />
                </label>

                {dispatchLines.length > 1 && (
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() =>
                      setDispatchLines((current) =>
                        current.filter((_, i) => i !== index),
                      )
                    }
                  >
                    Remove item
                  </button>
                )}
              </div>
            ))}

            <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
              <button
                type="button"
                className="button-secondary"
                onClick={() =>
                  setDispatchLines((current) => [
                    ...current,
                    emptyDispatchLine(),
                  ])
                }
              >
                + Add another item
              </button>

              <button
                type="submit"
                className="button-primary"
                disabled={dispatching || itemsLoading}
              >
                {dispatching ? "Dispatching..." : "Dispatch transfer"}
              </button>
            </div>
          </form>
        </section>
      )}

      {/* Transfer summary */}
      <div className="transfer-stats">
        <div className="panel">
          <span>Total shown</span>
          <strong>{transfers.length}</strong>
        </div>

        <div className="panel">
          <span>In transit</span>
          <strong>{inTransitCount}</strong>
        </div>

        <div className="panel">
          <span>Short open</span>
          <strong>{shortCount}</strong>
        </div>

        <div className="panel">
          <span>Closed</span>
          <strong>{closedCount}</strong>
        </div>
      </div>

      {/* Transfer register */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Transfer register</h2>
            <p className="panel-note">
              View and track dispatched transfers.
            </p>
          </div>

          <select
            value={filter}
            onChange={(event) =>
              changeFilter(event.target.value as TransferStatus | "ALL")
            }
          >
            <option value="ALL">All transfers</option>
            <option value="IN_TRANSIT">In transit</option>
            <option value="SHORT_OPEN">Short open</option>
            <option value="CLOSED">Closed</option>
          </select>
        </div>

        {loading ? (
          <p>Loading transfers...</p>
        ) : transfers.length === 0 ? (
          <p>No transfers found for this filter.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Transfer no.</th>
                  <th>From site</th>
                  <th>To site</th>
                  <th>Truck</th>
                  <th>Status</th>
                  <th>Dispatched</th>
                  <th>Action</th>
                </tr>
              </thead>

              <tbody>
                {transfers.map((transfer) => (
                  <tr key={transfer.id}>
                    <td>{transfer.number}</td>
                    <td>{transfer.fromSiteId}</td>
                    <td>{transfer.toSiteId ?? "—"}</td>
                    <td>{transfer.truckNo ?? "—"}</td>
                    <td>
                      <span
                        className={`transfer-status status-${transfer.status.toLowerCase()}`}
                      >
                        {transfer.status.replace("_", " ")}
                      </span>
                    </td>
                    <td>{formatDate(transfer.dispatchedAt)}</td>
                    <td>
                      <button
                        className="button-secondary"
                        onClick={() => void openDetails(transfer.id)}
                        disabled={detailLoading}
                      >
                        View
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Transfer details */}
      {selected && (
        <section className="panel transfer-detail">
          <div className="panel-header">
            <div>
              <h2>Transfer {selected.number}</h2>
              <p className="panel-note">
                Transfer details and item lines.
              </p>
            </div>

            <button
              className="button-secondary"
              onClick={() => setSelected(null)}
            >
              Close
            </button>
          </div>

          <div className="transfer-detail-grid">
            <div>
              <span>From site</span>
              <strong>{selected.fromSiteId}</strong>
            </div>

            <div>
              <span>To site</span>
              <strong>{selected.toSiteId ?? "—"}</strong>
            </div>

            <div>
              <span>Truck</span>
              <strong>{selected.truckNo ?? "—"}</strong>
            </div>

            <div>
              <span>Driver</span>
              <strong>{selected.driver ?? "—"}</strong>
            </div>

            <div>
              <span>Status</span>
              <strong>{selected.status.replace("_", " ")}</strong>
            </div>

            <div>
              <span>Dispatched</span>
              <strong>{formatDate(selected.dispatchedAt)}</strong>
            </div>
          </div>

          {/* Receive stock */}
          {selected.status === "IN_TRANSIT" && (
            <section style={{ marginBottom: 24 }}>
              <button
                className="button-primary"
                onClick={() => setShowReceiveForm((value) => !value)}
              >
                {showReceiveForm ? "Cancel receiving" : "Receive stock"}
              </button>

              {showReceiveForm && (
                <form
                  onSubmit={handleReceive}
                  className="panel"
                  style={{ marginTop: 16 }}
                >
                  <h3>Receive transfer</h3>

                  <label>
                    Incoming weight (kg)
                    <input
                      type="number"
                      min="0.001"
                      step="0.001"
                      value={weightInKg}
                      onChange={(e) => setWeightInKg(e.target.value)}
                    />
                  </label>

                  <h3 style={{ marginTop: 20 }}>Received quantities</h3>

                  {receiveLines.map((line, index) => {
                    const transferLine = selected.lines.find(
                      (item) => item.id === line.lineId,
                    );

                    return (
                      <div
                        key={line.lineId}
                        className="reservation-form-grid"
                        style={{ marginBottom: 16 }}
                      >
                        <div>
                          <strong>
                            {transferLine?.itemId ?? `Line ${line.lineId}`}
                          </strong>
                          <p className="panel-note">
                            Dispatched: {transferLine?.qty ?? "—"}
                          </p>
                        </div>

                        <label>
                          Received quantity
                          <input
                            required
                            type="number"
                            min="0"
                            step="0.001"
                            value={line.receivedQty}
                            onChange={(e) =>
                              setReceiveLines((current) =>
                                current.map((item, i) =>
                                  i === index
                                    ? {
                                        ...item,
                                        receivedQty: e.target.value,
                                      }
                                    : item,
                                ),
                              )
                            }
                          />
                        </label>

                        <label>
                          Received pieces
                          <input
                            type="number"
                            min="0"
                            step="1"
                            value={line.receivedPieces}
                            onChange={(e) =>
                              setReceiveLines((current) =>
                                current.map((item, i) =>
                                  i === index
                                    ? {
                                        ...item,
                                        receivedPieces: e.target.value,
                                      }
                                    : item,
                                ),
                              )
                            }
                          />
                        </label>
                      </div>
                    );
                  })}

                  <button
                    type="submit"
                    className="button-primary"
                    disabled={receiving}
                  >
                    {receiving ? "Saving receipt..." : "Confirm receipt"}
                  </button>
                </form>
              )}
            </section>
          )}

          {/* Close shortfall */}
          {selected.status === "SHORT_OPEN" && (
            <section style={{ marginBottom: 24 }}>
              <button
                className="button-primary"
                onClick={() => setShowCloseForm((value) => !value)}
              >
                {showCloseForm ? "Cancel closure" : "Close shortfall"}
              </button>

              {showCloseForm && (
                <form
                  onSubmit={handleCloseShortfall}
                  className="panel"
                  style={{ marginTop: 16 }}
                >
                  <h3>Shortfall resolution</h3>

                  <label>
                    Reason
                    <input
                      required
                      value={closeReason}
                      onChange={(e) => setCloseReason(e.target.value)}
                      placeholder="e.g. Material shortage confirmed"
                    />
                  </label>

                  <label style={{ display: "block", marginTop: 16 }}>
                    Additional notes
                    <textarea
                      value={closeNote}
                      onChange={(e) => setCloseNote(e.target.value)}
                      rows={3}
                      placeholder="Enter closure details"
                    />
                  </label>

                  <button
                    type="submit"
                    className="button-primary"
                    disabled={closing}
                    style={{ marginTop: 16 }}
                  >
                    {closing ? "Closing..." : "Confirm closure"}
                  </button>
                </form>
              )}
            </section>
          )}

          <h3>Transfer lines</h3>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Item ID</th>
                  <th>Grade</th>
                  <th>Quantity</th>
                  <th>Pieces</th>
                  <th>Received qty</th>
                  <th>Shortfall</th>
                </tr>
              </thead>

              <tbody>
                {selected.lines.map((line) => (
                  <tr key={line.id}>
                    <td>{line.itemId}</td>
                    <td>{line.grade}</td>
                    <td>{line.qty}</td>
                    <td>{line.pieces ?? "—"}</td>
                    <td>{line.receivedQty ?? "—"}</td>
                    <td>{line.shortfallQty ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
