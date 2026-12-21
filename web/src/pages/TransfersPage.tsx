
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useSession } from "../app/session";
import { ItemSearchSelect, LocationSelect, SiteSelect } from "../components/pickers";
import { useItemLookup, useLocations, useSites } from "../lib/lookups";
import {
  ApiError,
  fetchTransfers,
  fetchTransfer,
  dispatchTransfer,
  receiveTransfer,
  closeTransfer,
  type Reservation,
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

/** Reasons a quantity can be short (BRD rule 9). */
const SHORT_REASONS: Array<[string, string]> = [
  ["BREAKAGE", "Breakage"],
  ["WASTAGE_IN_CUTTING", "Wastage in cutting"],
  ["MISCOUNT", "Miscount"],
  ["THEFT_SUSPECTED", "Theft suspected"],
  ["OTHER", "Other (add a note)"],
];

let nextLineKey = 0;

type DispatchLineDraft = {
  /** Stays the same while the line exists, so removing a line never relabels the others. */
  key: number;
  item: ItemSummary | null;
  itemId: string;
  reservationLineId?: number;
  unit: string;
  qty: string;
  pieces: string;
  grade: StockGrade;
  lengthMm: string;
  locationId: string;
};

const emptyDispatchLine = (): DispatchLineDraft => ({
  key: nextLineKey++,
  item: null,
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
  reasonCode: string;
  note: string;
};

/** Turns a reservation into dispatch lines: what is still reserved, from where it is held. */
function linesFromReservation(r: Reservation): DispatchLineDraft[] {
  return r.lines
    .filter((l) => Number(l.reservedQty) > 0)
    .map((l) => ({
      ...emptyDispatchLine(),
      itemId: l.itemId,
      grade: l.grade ?? "GOOD",
      reservationLineId: l.id,
      qty: String(l.reservedQty),
      lengthMm: l.lengthMm ? String(l.lengthMm) : "",
      locationId: l.fromLocationId,
    }));
}

export function TransfersPage() {
  const { session } = useSession();
  const navigate = useNavigate();
  const routeState = useLocation().state as { reservation?: Reservation } | null;
  const fromReservation = routeState?.reservation ?? null;
  const { sites, siteName } = useSites(session.token);

  // Dispatch form
  const [showDispatchForm, setShowDispatchForm] = useState(fromReservation !== null);
  const [dispatching, setDispatching] = useState(false);

  const [dispatchForm, setDispatchForm] = useState({
    fromSiteId: fromReservation?.fromSiteId ?? "",
    toSiteId: "",
    truckNo: "",
    driver: "",
    slipNo: "",
    weightOutKg: "",
  });

  const [dispatchLines, setDispatchLines] = useState<DispatchLineDraft[]>(
    fromReservation ? linesFromReservation(fromReservation) : [emptyDispatchLine()],
  );
  const [reservationId, setReservationId] = useState<number | null>(fromReservation?.id ?? null);
  const sourceLocations = useLocations(session.token, dispatchForm.fromSiteId);

  // The reservation came in the page's history entry; drop it from there, so a refresh or
  // coming Back later starts a normal transfer instead of an old reservation's load.
  useEffect(() => {
    if (fromReservation) navigate("/transfers", { replace: true, state: null });
  }, [fromReservation, navigate]);

  function leaveReservationMode() {
    setReservationId(null);
    setDispatchLines([emptyDispatchLine()]);
    setDispatchForm((f) => ({ ...f, fromSiteId: "" }));
  }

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
  // The detail opens below the register, so bring it into view when a transfer is opened.
  const detailRef = useRef<HTMLElement>(null);
  const selectedId = selected?.id;
  useEffect(() => {
    if (selectedId !== undefined) detailRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [selectedId]);
  const itemLookup = useItemLookup(session.token, [
    ...dispatchLines.map((l) => l.itemId).filter(Boolean),
    ...(selected?.lines.map((l) => l.itemId) ?? []),
  ]);
  const itemName = (id: string) => {
    const item = itemLookup.get(id);
    return item ? `${item.code} · ${item.name}` : "Loading…";
  };
  const unitOf = (line: DispatchLineDraft) => line.unit || line.item?.baseUnit || itemLookup.get(line.itemId)?.baseUnit || "";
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

  // Open transfer details
  async function openDetails(id: number) {
    setDetailLoading(true);
    setError("");

    try {
      const result = await fetchTransfer(session.token, id);

      setSelected(result);

      setReceiveLines(
        // Start from what was sent, so the receiver only changes what is short.
        result.lines.map((line) => ({
          lineId: line.id,
          receivedQty: String(line.receivedQty ?? line.qty),
          receivedPieces: line.pieces === null ? "" : String(line.receivedPieces ?? line.pieces),
          reasonCode: "",
          note: "",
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

        ...(reservationId !== null ? { reservationId } : {}),

        lines: dispatchLines.map((line) => ({
          ...(line.reservationLineId !== undefined ? { reservationLineId: line.reservationLineId } : {}),
          itemId: line.itemId,
          unit: unitOf(line).trim(),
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
      if (reservationId !== null) {
        setReservationId(null);
        navigate("/transfers", { replace: true, state: null });
      }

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

          ...(line.receivedPieces !== ""
            ? { receivedPieces: Number(line.receivedPieces) }
            : {}),
          ...(line.reasonCode ? { reasonCode: line.reasonCode } : {}),
          ...(line.note.trim() ? { note: line.note.trim() } : {}),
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
          onClick={() => {
            if (showDispatchForm && reservationId !== null) leaveReservationMode();
            setShowDispatchForm((value) => !value);
          }}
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
              <h2>{reservationId !== null ? `Take a load from reservation #${reservationId}` : "Dispatch stock"}</h2>
              <p className="panel-note">
                {reservationId !== null
                  ? "Quantities start at what is still reserved. Lower them to send part; the rest stays reserved."
                  : "The stock leaves this site now and shows as in transit until it is received."}
              </p>
            </div>
          </div>

          <form onSubmit={handleDispatch}>
            <div className="reservation-form-grid">
              <SiteSelect
                label="From"
                sites={sites}
                value={dispatchForm.fromSiteId}
                disabled={reservationId !== null}
                onChange={(id) => {
                  setDispatchForm({ ...dispatchForm, fromSiteId: id });
                  setDispatchLines((current) => current.map((l) => ({ ...l, locationId: "" })));
                }}
                required
              />

              <SiteSelect
                label="To"
                sites={sites}
                exclude={dispatchForm.fromSiteId}
                value={dispatchForm.toSiteId}
                onChange={(id) => setDispatchForm({ ...dispatchForm, toSiteId: id })}
                required
              />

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
                key={line.key}
                className="reservation-form-grid"
                style={{
                  padding: 16,
                  marginBottom: 16,
                  border: "1px solid var(--border)",
                  borderRadius: 10,
                }}
              >
                {line.reservationLineId !== undefined ? (
                  <div className="field">
                    <span>Item (reserved)</span>
                    <strong>{itemName(line.itemId)}</strong>
                  </div>
                ) : (
                  <ItemSearchSelect
                    label="Item"
                    token={session.token}
                    value={line.item}
                    onChange={(picked) =>
                      setDispatchLines((current) =>
                        current.map((item, i) =>
                          i === index
                            ? { ...item, item: picked, itemId: picked?.id ?? "", unit: picked?.baseUnit ?? item.unit }
                            : item,
                        ),
                      )
                    }
                    required
                  />
                )}

                <label>
                  Unit
                  <input
                    required
                    value={unitOf(line)}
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
                    disabled={line.reservationLineId !== undefined}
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
                    disabled={line.reservationLineId !== undefined}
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

                <LocationSelect
                  label="Taken from (location)"
                  locations={sourceLocations}
                  value={line.locationId}
                  disabled={line.reservationLineId !== undefined}
                  emptyLabel="MAIN (default)"
                  onChange={(id) =>
                    setDispatchLines((current) =>
                      current.map((item, i) => (i === index ? { ...item, locationId: id } : item)),
                    )
                  }
                />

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
              {reservationId === null && (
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
              )}

              <button
                type="submit"
                className="button-primary"
                disabled={dispatching}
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
          <div className="table-scroll">
            <table className="item-table">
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
                    <td data-label="Transfer no.">{transfer.number}</td>
                    <td data-label="From site">{siteName(transfer.fromSiteId)}</td>
                    <td data-label="To site">{siteName(transfer.toSiteId)}</td>
                    <td data-label="Truck">{transfer.truckNo ?? "—"}</td>
                    <td data-label="Status">
                      <span
                        className={`transfer-status status-${transfer.status.toLowerCase()}`}
                      >
                        {transfer.status.replace("_", " ")}
                      </span>
                    </td>
                    <td data-label="Dispatched">{formatDate(transfer.dispatchedAt)}</td>
                    <td data-label="Action">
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
        <section className="panel transfer-detail" ref={detailRef}>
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
              <strong>{siteName(selected.fromSiteId)}</strong>
            </div>

            <div>
              <span>To site</span>
              <strong>{siteName(selected.toSiteId)}</strong>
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
                            {transferLine ? itemName(transferLine.itemId) : `Line ${line.lineId}`}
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

                        {transferLine &&
                          (Number(line.receivedQty) < Number(transferLine.qty) ||
                            (transferLine.pieces !== null && Number(line.receivedPieces) < transferLine.pieces)) && (
                            <>
                              <label>
                                Why is it short?
                                <select
                                  required
                                  value={line.reasonCode}
                                  onChange={(e) =>
                                    setReceiveLines((current) =>
                                      current.map((item, i) => (i === index ? { ...item, reasonCode: e.target.value } : item)),
                                    )
                                  }
                                >
                                  <option value="">Choose a reason</option>
                                  {SHORT_REASONS.map(([code, label]) => (
                                    <option key={code} value={code}>
                                      {label}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <label>
                                Note
                                <input
                                  required={line.reasonCode === "OTHER"}
                                  value={line.note}
                                  onChange={(e) =>
                                    setReceiveLines((current) =>
                                      current.map((item, i) => (i === index ? { ...item, note: e.target.value } : item)),
                                    )
                                  }
                                />
                              </label>
                            </>
                          )}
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

          <div className="table-scroll">
            <table className="item-table">
              <thead>
                <tr>
                  <th>Item</th>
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
                    <td data-label="Item">{itemName(line.itemId)}</td>
                    <td data-label="Grade">{line.grade}</td>
                    <td data-label="Quantity">{line.qty}</td>
                    <td data-label="Pieces">{line.pieces ?? "—"}</td>
                    <td data-label="Received qty">{line.receivedQty ?? "—"}</td>
                    <td data-label="Shortfall">{line.shortfallQty ?? "—"}</td>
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
