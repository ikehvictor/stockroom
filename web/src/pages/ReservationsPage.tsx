
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useSession } from "../app/session";
import {
  ApiError,
  createReservation,
  fetchReservation,
  fetchReservations,
  releaseReservation,
  type Reservation,
  type CreateReservationInput,
  type ReservationState,
} from "../lib/api";



interface DraftLine {
  itemId: string;
  fromLocationId: string;
  lengthMm: string;
  qty: string;
  pieces: string;
}

const emptyLine = (): DraftLine => ({
  itemId: "",
  fromLocationId: "",
  lengthMm: "",
  qty: "",
  pieces: "",
});

function formatDate(value: string | null | undefined): string {
  if (!value) return "—";

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";

  return date.toLocaleString();
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong. Please try again.";
}

export function ReservationsPage() {
  const { session } = useSession();

  const [filter, setFilter] = useState<ReservationState>("active");
  const [reservations, setReservations] = useState<Reservation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [showCreate, setShowCreate] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [fromSiteId, setFromSiteId] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([emptyLine()]);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");

  const [selected, setSelected] = useState<Reservation | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);

  const loadReservations = useCallback(async () => {
    try {
      const result = await fetchReservations(session.token, filter);
      setReservations(result);
      setError("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [session.token, filter]);

  useEffect(() => {
  void Promise.resolve().then(loadReservations);
}, [loadReservations]);

  function changeFilter(value: ReservationState) {
    setLoading(true);
    setFilter(value);
  }

  function updateLine(
    index: number,
    field: keyof DraftLine,
    value: string,
  ) {
    setLines((current) =>
      current.map((line, i) =>
        i === index ? { ...line, [field]: value } : line,
      ),
    );
  }

  function addLine() {
    setLines((current) => [...current, emptyLine()]);
  }

  function removeLine(index: number) {
    setLines((current) =>
      current.length === 1
        ? current
        : current.filter((_, i) => i !== index),
    );
  }

  function resetCreateForm() {
    setProjectId("");
    setFromSiteId("");
    setLines([emptyLine()]);
    setFormError("");
  }

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError("");

    const input: CreateReservationInput = {
  projectId: projectId.trim(),
  fromSiteId: fromSiteId.trim(),
  lines: lines.map((line) => ({
    itemId: line.itemId.trim(),
    fromLocationId: line.fromLocationId.trim(),
    ...(line.lengthMm.trim()
      ? { lengthMm: Number(line.lengthMm) }
      : {}),
    qty: Number(line.qty),
    ...(line.pieces.trim()
      ? { pieces: Number(line.pieces) }
      : {}),
  })),
};

    if (
      !input.projectId ||
      !input.fromSiteId ||
      input.lines.some(
        (line) =>
          !line.itemId ||
          !line.fromLocationId ||
          !Number.isFinite(line.qty) ||
          line.qty <= 0,
      )
    ) {
      setFormError("Complete all required fields with valid values.");
      return;
    }

    if (
      input.lines.some(
        (line) =>
          (line.lengthMm !== undefined &&
            (!Number.isInteger(line.lengthMm) || line.lengthMm <= 0)) ||
          (line.pieces !== undefined &&
            (!Number.isInteger(line.pieces) || line.pieces < 0)),
      )
    ) {
      setFormError("Length and pieces must be valid whole numbers.");
      return;
    }

    setSaving(true);

    try {
      await createReservation(session.token, input);
      setShowCreate(false);
      resetCreateForm();
      if (filter === "active") {
        setLoading(true);
        await loadReservations();
      } else {
        changeFilter("active");
      }
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function openDetails(id: number) {
    setDetailLoading(true);
    setError("");

    try {
      const result = await fetchReservation(session.token, id);
      setSelected(result);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleRelease(id: number) {
    if (!window.confirm("Release this reservation? The reserved quantity will become available again.")) {
      return;
    }

    setActionLoading(true);
    setError("");

    try {
      await releaseReservation(session.token, id);
      setSelected(null);
      await loadReservations();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setActionLoading(false);
    }
  }

  const activeCount = reservations.filter((r) => r.active).length;
  const expiredCount = reservations.filter((r) => !r.active).length;

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>Reservations</h1>
          <p>Manage stock reserved for projects at your yards.</p>
        </div>

        <button
          className="button-primary"
          onClick={() => {
            setShowCreate(true);
            setSelected(null);
            setFormError("");
          }}
        >
          + Create reservation
        </button>
      </header>

      <div className="reservation-stats">
        <div className="panel">
          <span>Total shown</span>
          <strong>{reservations.length}</strong>
        </div>
        <div className="panel">
          <span>Active</span>
          <strong>{activeCount}</strong>
        </div>
        <div className="panel">
          <span>Expired / released</span>
          <strong>{expiredCount}</strong>
        </div>
      </div>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Reservation register</h2>
            <p className="panel-note">
              Review project reservations and their remaining reserved quantities.
            </p>
          </div>

          <button
            className="button-secondary"
            onClick={() => {
              setLoading(true);
              void loadReservations();
            }}
            disabled={loading}
          >
            Refresh
          </button>
        </div>

        <div className="toolbar">
          <label className="field">
            <span>Show reservations</span>
            <select
              value={filter}
              onChange={(event) =>
                changeFilter(event.target.value as ReservationState)
              }
            >
              <option value="active">Active</option>
              <option value="expired">Expired / released</option>
              <option value="all">All</option>
            </select>
          </label>
        </div>

        {error && <p role="alert" className="reservation-error">{error}</p>}

        {loading ? (
          <p>Loading reservations...</p>
        ) : reservations.length === 0 ? (
          <p>No reservations found for this filter.</p>
        ) : (
          <div className="table-scroll">
            <table className="item-table">
              <thead>
                <tr>
                  <th>Reservation</th>
                  <th>Project ID</th>
                  <th>Yard ID</th>
                  <th>Items</th>
                  <th>Created</th>
                  <th>Expires</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {reservations.map((reservation) => (
                  <tr key={reservation.id}>
                    <td>#{reservation.id}</td>
                    <td>{reservation.projectId}</td>
                    <td>{reservation.fromSiteId}</td>
                    <td>{reservation.lines?.length ?? 0}</td>
                    <td>{formatDate(reservation.createdAt)}</td>
                    <td>{formatDate(reservation.reservationExpiresAt)}</td>
                    <td>
                      <span className={reservation.active ? "status-active" : "status-expired"}>
                        {reservation.active ? "Active" : "Expired / released"}
                      </span>
                    </td>
                    <td>
                      {reservation.active ? (
                        <button
                          className="button-small"
                          onClick={() => void openDetails(reservation.id)}
                          disabled={detailLoading}
                        >
                          View
                        </button>
                      ) : (
                        <span>—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {showCreate && (
        <section className="panel reservation-form-panel">
          <div className="panel-header">
            <div>
              <h2>Create reservation</h2>
              <p className="panel-note">
                Reserve yard stock for a project for 15 days.
                Expiry is calculated by the backend.
              </p>
            </div>
            <button
              className="button-ghost"
              type="button"
              onClick={() => {
                setShowCreate(false);
                resetCreateForm();
              }}
            >
              Close
            </button>
          </div>

          <form onSubmit={handleCreate}>
            <div className="reservation-form-grid">
              <label className="field">
                <span>Project ID *</span>
                <input
                  value={projectId}
                  onChange={(event) => setProjectId(event.target.value)}
                  placeholder="Enter project ID"
                  required
                />
              </label>

              <label className="field">
                <span>Source yard ID *</span>
                <input
                  value={fromSiteId}
                  onChange={(event) => setFromSiteId(event.target.value)}
                  placeholder="Enter yard UUID"
                  required
                />
              </label>
            </div>

            <h3>Stock lines</h3>

            {lines.map((line, index) => (
              <div className="reservation-line" key={index}>
                <div className="reservation-line-heading">
                  <strong>Item {index + 1}</strong>
                  {lines.length > 1 && (
                    <button
                      type="button"
                      className="button-ghost"
                      onClick={() => removeLine(index)}
                    >
                      Remove
                    </button>
                  )}
                </div>

                <div className="reservation-form-grid">
                  <label className="field">
                    <span>Item ID *</span>
                    <input
                      value={line.itemId}
                      onChange={(event) =>
                        updateLine(index, "itemId", event.target.value)
                      }
                      placeholder="Item UUID"
                      required
                    />
                  </label>

                  <label className="field">
                    <span>Location ID *</span>
                    <input
                      value={line.fromLocationId}
                      onChange={(event) =>
                        updateLine(index, "fromLocationId", event.target.value)
                      }
                      placeholder="Yard location UUID"
                      required
                    />
                  </label>

                  <label className="field">
                    <span>Length (mm)</span>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={line.lengthMm}
                      onChange={(event) =>
                        updateLine(index, "lengthMm", event.target.value)
                      }
                      placeholder="Leave blank if not applicable"
                    />
                  </label>

                  <label className="field">
                    <span>Quantity *</span>
                    <input
                      type="number"
                      min="0.001"
                      step="0.001"
                      value={line.qty}
                      onChange={(event) =>
                        updateLine(index, "qty", event.target.value)
                      }
                      placeholder="e.g. 10"
                      required
                    />
                  </label>

                  <label className="field">
                    <span>Pieces</span>
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={line.pieces}
                      onChange={(event) =>
                        updateLine(index, "pieces", event.target.value)
                      }
                      placeholder="Optional"
                    />
                  </label>
                </div>
              </div>
            ))}

            <button
              type="button"
              className="button-secondary"
              onClick={addLine}
              disabled={lines.length >= 100}
            >
              + Add another item
            </button>

            {formError && (
              <p role="alert" className="reservation-error">{formError}</p>
            )}

            <div className="reservation-form-actions">
              <button
                type="button"
                className="button-secondary"
                onClick={() => {
                  setShowCreate(false);
                  resetCreateForm();
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="button-primary"
                disabled={saving}
              >
                {saving ? "Creating..." : "Create reservation"}
              </button>
            </div>
          </form>
        </section>
      )}

      {selected && (
        <section className="panel reservation-detail">
          <div className="panel-header">
            <div>
              <h2>Reservation #{selected.id}</h2>
              <p className="panel-note">Project: {selected.projectId}</p>
            </div>
            <button
              className="button-ghost"
              onClick={() => setSelected(null)}
            >
              Close
            </button>
          </div>

          <div className="reservation-detail-grid">
            <div>
              <span>Source yard</span>
              <strong>{selected.fromSiteId}</strong>
            </div>
            <div>
              <span>Created</span>
              <strong>{formatDate(selected.createdAt)}</strong>
            </div>
            <div>
              <span>Expires</span>
              <strong>{formatDate(selected.reservationExpiresAt)}</strong>
            </div>
            <div>
              <span>Status</span>
              <strong>{selected.active ? "Active" : "Expired"}</strong>
            </div>
          </div>

          <h3>Reserved stock</h3>
          <div className="table-scroll">
            <table className="item-table">
              <thead>
                <tr>
                  <th>Item ID</th>
                  <th>Location ID</th>
                  <th>Length</th>
                  <th>Original quantity</th>
                  <th>Remaining reserved</th>
                  <th>Pieces</th>
                </tr>
              </thead>
              <tbody>
                {selected.lines.map((line) => (
                  <tr key={line.id}>
                    <td>{line.itemId}</td>
                    <td>{line.fromLocationId}</td>
                    
                    <td>{line.lengthMm || "—"}</td>
                    <td>{line.qty}</td>
                    <td>{line.reservedQty}</td>
                    <td>{line.pieces ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {selected.active && (
            <div className="reservation-form-actions">
              <button
                className="button-primary"
                disabled={actionLoading}
                onClick={() => void handleRelease(selected.id)}
              >
                {actionLoading ? "Releasing..." : "Release reservation"}
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
