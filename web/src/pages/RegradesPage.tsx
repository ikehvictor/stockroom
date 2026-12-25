import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useSession } from "../app/session";
import { useToast } from "../app/toastContext";
import { LayersIcon } from "../components/icons";
import { ItemSearchSelect, LocationSelect, SiteSelect } from "../components/pickers";
import { EmptyState, ErrorState, PageHeader, Skeleton } from "../components/ui";
import {
  ApiError,
  approveRegradeRequest,
  createRegrade,
  fetchRegrade,
  fetchRegrades,
  fetchStock,
  rejectRegradeRequest,
  type ItemSummary,
  type RegradeReasonCode,
  type RegradeRequest,
  type RegradeStatus,
  type RegradeTargetGrade,
  type StockOnHand,
  type UserRole,
} from "../lib/api";
import { describeError, type Problem } from "../lib/errors";
import { useLocations, useSites } from "../lib/lookups";
import { NotFoundPage } from "./NotFoundPage";

const READ_ROLES: readonly UserRole[] = ["ADMINISTRATOR", "YARD_SUPERVISOR", "SHOWROOM_MANAGER", "VIEWER"];
const CREATE_ROLES: readonly UserRole[] = ["ADMINISTRATOR", "YARD_SUPERVISOR", "SHOWROOM_MANAGER"];

const REASON_OPTIONS: ReadonlyArray<{ code: RegradeReasonCode; label: string }> = [
  { code: "BREAKAGE", label: "Breakage" },
  { code: "WASTAGE_IN_CUTTING", label: "Wastage in cutting" },
  { code: "MISCOUNT", label: "Miscount" },
  { code: "FOUND", label: "Found" },
  { code: "SAMPLE", label: "Sample" },
  { code: "THEFT_SUSPECTED", label: "Theft suspected" },
  { code: "OTHER", label: "Other (note required)" },
];

const REASON_LABELS: Record<string, string> = Object.fromEntries(REASON_OPTIONS.map((r) => [r.code, r.label]));

const STATUS_BADGE: Record<RegradeStatus, { label: string; className: string }> = {
  PENDING: { label: "Pending", className: "transfer-status regrade-status-pending" },
  APPROVED: { label: "Approved", className: "transfer-status regrade-status-approved" },
  REJECTED: { label: "Rejected", className: "transfer-status regrade-status-rejected" },
};

const GRADE_LABEL: Record<"GOOD" | RegradeTargetGrade, string> = {
  GOOD: "Good",
  SECONDS: "Seconds",
  SCRAP: "Scrap",
};

function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? "—" : parsed.toLocaleString();
}

function formatMoney(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "₹0.00";
  const num = Number(value);
  if (!Number.isFinite(num)) return `₹${value}`;
  return `₹${num.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}

function describeTriggeredLimits(regrade: RegradeRequest): string[] {
  const triggered: string[] = [];
  if (regrade.boxQty !== null && Number(regrade.boxQty) > 20) {
    triggered.push(`Quantity (${regrade.boxQty} BOX) exceeds 20 BOX`);
  }
  if (regrade.kgQty !== null && Number(regrade.kgQty) > 100) {
    triggered.push(`Weight (${regrade.kgQty} KG) exceeds 100 KG`);
  }
  if (Number(regrade.costValue) > 10_000) {
    triggered.push(`Cost value (${formatMoney(regrade.costValue)}) exceeds ₹10,000`);
  }
  return triggered;
}

function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Something went wrong. Please try again.";
}

export function RegradesPage() {
  const { session } = useSession();
  return READ_ROLES.includes(session.user.role) ? <RegradesView /> : <NotFoundPage forbidden />;
}

function RegradesView() {
  const { session, expire } = useSession();
  const toast = useToast();
  const { token, user } = session;
  const isAdmin = user.role === "ADMINISTRATOR";
  const canCreate = CREATE_ROLES.includes(user.role);
  const { sites } = useSites(token);

  const permittedSites = isAdmin || user.role === "VIEWER" ? sites : sites.filter((s) => user.siteIds.includes(s.id));
  const creatableSites = isAdmin ? sites : sites.filter((s) => user.siteIds.includes(s.id));

  // List & filters
  const [statusFilter, setStatusFilter] = useState<RegradeStatus | "ALL">("ALL");
  const [siteFilter, setSiteFilter] = useState("");
  const [itemFilter, setItemFilter] = useState<ItemSummary | null>(null);
  const [regrades, setRegrades] = useState<RegradeRequest[]>([]);
  const [pendingQueue, setPendingQueue] = useState<RegradeRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadProblem, setLoadProblem] = useState<Problem | null>(null);

  // Create form state
  const [showCreate, setShowCreate] = useState(false);
  const [createKey, setCreateKey] = useState(() => crypto.randomUUID());
  const [siteId, setSiteId] = useState("");
  const [locationId, setLocationId] = useState("");
  const [selectedItem, setSelectedItem] = useState<ItemSummary | null>(null);
  const [toGrade, setToGrade] = useState<RegradeTargetGrade>("SECONDS");
  const [unit, setUnit] = useState("");
  const [qty, setQty] = useState("");
  const [pieces, setPieces] = useState("");
  const [lengthMm, setLengthMm] = useState("");
  const [reasonCode, setReasonCode] = useState<RegradeReasonCode | "">("");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState("");
  const [feedback, setFeedback] = useState<RegradeRequest | null>(null);

  // Live stock preview for the create form
  const formLocations = useLocations(token, siteId);
  const [stockState, setStockState] = useState<{
    itemId: string;
    data: StockOnHand | null;
    error: string;
  }>({ itemId: "", data: null, error: "" });

  // Detail & review dialog states
  const [selected, setSelected] = useState<RegradeRequest | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [approveTarget, setApproveTarget] = useState<RegradeRequest | null>(null);
  const [approving, setApproving] = useState(false);
  const [rejectTarget, setRejectTarget] = useState<RegradeRequest | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [rejectError, setRejectError] = useState("");
  const [rejecting, setRejecting] = useState(false);
  const [actionError, setActionError] = useState("");

  const loadAll = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const [filtered, pending] = await Promise.all([
          fetchRegrades(
            token,
            {
              ...(statusFilter !== "ALL" ? { status: statusFilter } : {}),
              ...(siteFilter ? { siteId: siteFilter } : {}),
              ...(itemFilter ? { itemId: itemFilter.id } : {}),
            },
            signal,
          ),
          isAdmin ? fetchRegrades(token, { status: "PENDING" }, signal) : Promise.resolve<RegradeRequest[]>([]),
        ]);
        if (signal?.aborted) return;
        setRegrades(filtered);
        setPendingQueue(pending);
        setLoadProblem(null);
      } catch (err) {
        if (signal?.aborted) return;
        const problem = describeError(err, "regrade requests");
        if (problem.signedOut) {
          expire();
          return;
        }
        setLoadProblem(problem);
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [token, statusFilter, siteFilter, itemFilter, isAdmin, expire],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- state is set only after async fetches resolve
    void loadAll(ctrl.signal);
    return () => ctrl.abort();
  }, [loadAll]);

  // Fetch available GOOD stock when an item is selected in the create form
  const pickedItemId = selectedItem?.id ?? "";
  useEffect(() => {
    if (!pickedItemId) return;
    const ctrl = new AbortController();
    fetchStock(token, pickedItemId, ctrl.signal).then(
      (data) => {
        if (ctrl.signal.aborted) return;
        setStockState({ itemId: pickedItemId, data, error: "" });
      },
      (err) => {
        if (ctrl.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          expire();
          return;
        }
        setStockState({ itemId: pickedItemId, data: null, error: errorText(err) });
      },
    );
    return () => ctrl.abort();
  }, [token, pickedItemId, expire]);

  const stockLoading = Boolean(pickedItemId) && stockState.itemId !== pickedItemId;
  const stockPreview = pickedItemId && stockState.itemId === pickedItemId ? stockState.data : null;
  const stockError = pickedItemId && stockState.itemId === pickedItemId ? stockState.error : "";

  const goodBucketsForSite =
    stockPreview?.buckets.filter(
      (b) => b.grade === "GOOD" && (!siteId || b.siteId === siteId) && (!locationId || b.locationId === locationId),
    ) ?? [];

  const siteGoodSummary = stockPreview?.bySite.find((s) => s.siteId === siteId);

  function resetCreateForm() {
    setLocationId("");
    setSelectedItem(null);
    setToGrade("SECONDS");
    setUnit("");
    setQty("");
    setPieces("");
    setLengthMm("");
    setReasonCode("");
    setNote("");
    setFormError("");
    setCreateKey(crypto.randomUUID());
  }

  async function handleCreateSubmit(event: FormEvent) {
    event.preventDefault();
    setFormError("");
    setActionError("");

    if (!siteId) {
      setFormError("Please select a site.");
      return;
    }
    if (!selectedItem) {
      setFormError("Please pick an item from the search list.");
      return;
    }
    const trimmedQty = qty.trim();
    const numericQty = Number(trimmedQty);
    if (!trimmedQty || !Number.isFinite(numericQty) || numericQty <= 0) {
      setFormError("Quantity must be greater than zero.");
      return;
    }
    if (!/^\d+(\.\d{1,3})?$/.test(trimmedQty)) {
      setFormError("Quantity may have at most 3 decimal places.");
      return;
    }
    let parsedPieces: number | undefined;
    if (selectedItem.tracksPieces) {
      const trimmedPieces = pieces.trim();
      const pieceNum = Number(trimmedPieces);
      if (!trimmedPieces || !Number.isInteger(pieceNum) || pieceNum <= 0) {
        setFormError("Pieces must be a positive whole number for this item.");
        return;
      }
      parsedPieces = pieceNum;
    }
    let parsedLengthMm: number | undefined;
    if (lengthMm.trim() !== "") {
      const len = Number(lengthMm.trim());
      if (!Number.isInteger(len) || len < 0) {
        setFormError("Length (mm) must be zero or a positive whole number.");
        return;
      }
      parsedLengthMm = len;
    }
    if (!reasonCode) {
      setFormError("Please choose a reason code.");
      return;
    }
    if (reasonCode === "OTHER" && !note.trim()) {
      setFormError('A note is required when reason code is "Other".');
      return;
    }

    setSubmitting(true);
    try {
      const result = await createRegrade(
        token,
        {
          itemId: selectedItem.id,
          siteId,
          ...(locationId ? { locationId } : {}),
          toGrade,
          ...(parsedLengthMm !== undefined ? { lengthMm: parsedLengthMm } : {}),
          ...(unit.trim() ? { unit: unit.trim().toUpperCase() } : {}),
          qty: trimmedQty,
          ...(parsedPieces !== undefined ? { pieces: parsedPieces } : {}),
          reasonCode,
          ...(note.trim() ? { note: note.trim() } : {}),
        },
        createKey,
      );
      setFeedback(result.regrade);
      setSelected(result.regrade);
      resetCreateForm();
      setShowCreate(false);
      toast(
        "success",
        result.regrade.status === "APPROVED"
          ? "Stock regrade approved and posted."
          : "Regrade saved as pending administrator approval.",
      );
      await loadAll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        expire();
        return;
      }
      setFormError(errorText(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function openDetails(id: string) {
    setDetailLoading(true);
    setActionError("");
    try {
      const detail = await fetchRegrade(token, id);
      setSelected(detail);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        expire();
        return;
      }
      setActionError(errorText(err));
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleConfirmApprove() {
    if (!approveTarget) return;
    setApproving(true);
    setActionError("");
    try {
      const result = await approveRegradeRequest(token, approveTarget.id);
      setSelected(result.regrade);
      setFeedback(result.regrade);
      setApproveTarget(null);
      toast("success", "Regrade approved and posted.");
      await loadAll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        expire();
        return;
      }
      setActionError(errorText(err));
      setApproveTarget(null);
    } finally {
      setApproving(false);
    }
  }

  async function handleConfirmReject(event: FormEvent) {
    event.preventDefault();
    if (!rejectTarget) return;
    const reason = rejectReason.trim();
    if (!reason) {
      setRejectError("Rejection reason is required.");
      return;
    }
    setRejecting(true);
    setRejectError("");
    setActionError("");
    try {
      const updated = await rejectRegradeRequest(token, rejectTarget.id, reason);
      setSelected(updated);
      setFeedback(updated);
      setRejectTarget(null);
      setRejectReason("");
      toast("success", "Regrade request rejected.");
      await loadAll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        expire();
        return;
      }
      setRejectError(errorText(err));
    } finally {
      setRejecting(false);
    }
  }

  const pendingCount = isAdmin
    ? pendingQueue.length
    : regrades.filter((r) => r.status === "PENDING").length;
  const approvedCount = regrades.filter((r) => r.status === "APPROVED").length;
  const rejectedCount = regrades.filter((r) => r.status === "REJECTED").length;

  return (
    <div className="page">
      <PageHeader
        eyebrow="Damaged stock"
        title="Stock regrading & approval"
        description="Convert good stock to seconds or scrap with reason codes and administrator approval above 20 boxes, 100 kg, or ₹10,000."
        actions={
          canCreate ? (
            <button
              type="button"
              className="button-primary"
              onClick={() => {
                setShowCreate((prev) => !prev);
                setFormError("");
                setActionError("");
              }}
            >
              {showCreate ? "Close form" : "+ New regrade request"}
            </button>
          ) : undefined
        }
      />

      <div className="reservation-stats">
        <div className="panel">
          <span>Pending approval</span>
          <strong>{pendingCount}</strong>
        </div>
        <div className="panel">
          <span>Approved</span>
          <strong>{approvedCount}</strong>
        </div>
        <div className="panel">
          <span>Rejected</span>
          <strong>{rejectedCount}</strong>
        </div>
      </div>

      {feedback && (
        <div className="notice" role="status" style={{ marginBottom: 16 }}>
          {feedback.status === "APPROVED" ? (
            <div>
              <strong>
                Regrade approved and posted ({feedback.qty} {feedback.baseUnit} Good → {GRADE_LABEL[feedback.toGrade]}).
              </strong>{" "}
              <span>
                {feedback.boxQty !== null && `Boxes: ${feedback.boxQty} BOX · `}
                {feedback.kgQty !== null && `Weight: ${feedback.kgQty} KG · `}
                Original cost value: {formatMoney(feedback.costValue)}
                {feedback.movementId ? ` · Movement: ${feedback.movementId}` : ""}
              </span>
            </div>
          ) : feedback.status === "PENDING" ? (
            <div>
              <strong>Pending administrator approval required.</strong>{" "}
              <span>
                Request {feedback.id.slice(0, 8)} was saved as Pending because:{" "}
                {describeTriggeredLimits(feedback).join("; ") || "administrator review is required"}.{" "}
                {feedback.boxQty !== null && `Calculated: ${feedback.boxQty} BOX`}
                {feedback.boxQty !== null && feedback.kgQty !== null ? " · " : ""}
                {feedback.kgQty !== null && `Weight: ${feedback.kgQty} KG`}
                {` · Cost value: ${formatMoney(feedback.costValue)}`}
              </span>
            </div>
          ) : (
            <div>
              <strong>Regrade request rejected:</strong> {feedback.rejectionReason ?? "No reason provided"}
            </div>
          )}
        </div>
      )}

      {actionError && (
        <p role="alert" className="reservation-error">
          {actionError}
        </p>
      )}

      {canCreate && showCreate && (
        <section className="panel reservation-form-panel" aria-label="New regrade request">
          <div className="panel-header">
            <h2>New regrade request</h2>
            <p className="panel-note">
              Source grade is always Good. Requests exceeding 20 BOX, 100 KG, or ₹10,000 require administrator approval.
            </p>
          </div>

          {formError && (
            <p role="alert" className="reservation-error">
              {formError}
            </p>
          )}

          <form onSubmit={handleCreateSubmit} noValidate>
            <div className="reservation-form-grid">
              <SiteSelect
                label="Site"
                sites={creatableSites}
                value={siteId}
                onChange={(nextSite) => {
                  setSiteId(nextSite);
                  setLocationId("");
                }}
                required
              />

              <LocationSelect
                label="Location"
                locations={formLocations}
                value={locationId}
                onChange={setLocationId}
                emptyLabel="Site MAIN location"
              />

              <ItemSearchSelect
                label="Item"
                token={token}
                value={selectedItem}
                onChange={(picked) => {
                  setSelectedItem(picked);
                  setUnit(picked?.baseUnit ?? "");
                  setLengthMm(picked?.lengthMm != null ? String(picked.lengthMm) : "");
                  setPieces("");
                }}
                required
              />

              <label className="field">
                <span>Source grade</span>
                <input value="GOOD" readOnly aria-label="Source grade" />
              </label>

              <label className="field">
                <span>Destination grade</span>
                <select
                  value={toGrade}
                  onChange={(e) => setToGrade(e.target.value as RegradeTargetGrade)}
                  required
                >
                  <option value="SECONDS">Seconds</option>
                  <option value="SCRAP">Scrap</option>
                </select>
              </label>

              <label className="field">
                <span>Unit</span>
                <input
                  value={unit}
                  placeholder={selectedItem?.baseUnit ?? "e.g. BOX, KG"}
                  onChange={(e) => setUnit(e.target.value)}
                />
              </label>

              <label className="field">
                <span>Quantity</span>
                <input
                  type="number"
                  min="0.001"
                  step="0.001"
                  value={qty}
                  onChange={(e) => setQty(e.target.value)}
                  required
                />
              </label>

              {selectedItem?.tracksPieces && (
                <label className="field">
                  <span>Pieces</span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={pieces}
                    onChange={(e) => setPieces(e.target.value)}
                    required
                  />
                </label>
              )}

              <label className="field">
                <span>Length (mm)</span>
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={lengthMm}
                  placeholder="0 for standard stock"
                  onChange={(e) => setLengthMm(e.target.value)}
                />
              </label>

              <label className="field">
                <span>Reason code</span>
                <select
                  value={reasonCode}
                  onChange={(e) => setReasonCode(e.target.value as RegradeReasonCode | "")}
                  required
                >
                  <option value="">Choose a reason</option>
                  {REASON_OPTIONS.map((opt) => (
                    <option key={opt.code} value={opt.code}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="field" style={{ marginTop: 12 }}>
              <span>{reasonCode === "OTHER" ? "Note (required for Other)" : "Note (optional)"}</span>
              <textarea
                rows={2}
                value={note}
                required={reasonCode === "OTHER"}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Describe damage or condition"
              />
            </label>

            {selectedItem && (
              <div className="panel-inset" style={{ marginTop: 12, padding: 12 }}>
                {stockLoading ? (
                  <p className="muted">Loading available Good stock…</p>
                ) : stockError ? (
                  <p className="muted">Available stock unavailable: {stockError}</p>
                ) : stockPreview ? (
                  <div>
                    <strong>
                      Available Good stock ({stockPreview.item.baseUnit}):{" "}
                      {siteId
                        ? (siteGoodSummary?.good ?? "0")
                        : stockPreview.available}
                    </strong>
                    {siteId && goodBucketsForSite.length > 0 && (
                      <p className="panel-note" style={{ marginTop: 6 }}>
                        Buckets at selected site:{" "}
                        {goodBucketsForSite
                          .map(
                            (b) =>
                              `${b.locationCode}${b.lengthMm > 0 ? ` (${b.lengthMm} mm)` : ""}: ${b.qty} ${stockPreview.item.baseUnit}${
                                stockPreview.item.tracksPieces ? ` / ${b.pieces} pcs` : ""
                              }`,
                          )
                          .join(" · ")}
                      </p>
                    )}
                    {siteId && goodBucketsForSite.length === 0 && (
                      <p className="panel-note" style={{ marginTop: 6 }}>
                        No Good stock currently recorded at the selected site/location.
                      </p>
                    )}
                  </div>
                ) : null}
              </div>
            )}

            <div className="reservation-form-actions" style={{ marginTop: 16 }}>
              <button type="submit" className="button-primary" disabled={submitting}>
                {submitting ? "Submitting…" : "Submit regrade request"}
              </button>
              <button
                type="button"
                className="button-secondary"
                disabled={submitting}
                onClick={() => {
                  setShowCreate(false);
                  setFormError("");
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        </section>
      )}

      {isAdmin && pendingQueue.length > 0 && (
        <section className="panel" aria-label="Pending approvals">
          <div className="panel-header">
            <h2>Pending approvals ({pendingQueue.length})</h2>
            <p className="panel-note">
              Requests exceeding 20 BOX, 100 KG, or ₹10,000 require administrator decision before stock moves.
            </p>
          </div>
          <div className="table-scroll">
            <table className="item-table">
              <thead>
                <tr>
                  <th>Request</th>
                  <th>Requester</th>
                  <th>Site & location</th>
                  <th>Item & quantity</th>
                  <th>Target</th>
                  <th>Thresholds & cost</th>
                  <th>Reason & note</th>
                  <th>Requested</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {pendingQueue.map((reqItem) => (
                  <tr key={reqItem.id}>
                    <td data-label="Request" className="mono">
                      {reqItem.id.slice(0, 8)}
                    </td>
                    <td data-label="Requester">{reqItem.requestedByName}</td>
                    <td data-label="Site & location">
                      {reqItem.siteName} / {reqItem.locationCode}
                    </td>
                    <td data-label="Item & quantity">
                      <div>
                        <strong>{reqItem.itemCode}</strong> · {reqItem.itemName}
                      </div>
                      <div>
                        {reqItem.qty} {reqItem.baseUnit}
                        {reqItem.pieces !== null ? ` · ${reqItem.pieces} pcs` : ""}
                        {reqItem.lengthMm > 0 ? ` · ${reqItem.lengthMm} mm` : ""}
                      </div>
                    </td>
                    <td data-label="Target">{GRADE_LABEL[reqItem.toGrade]}</td>
                    <td data-label="Thresholds & cost">
                      <div>
                        {reqItem.boxQty !== null ? `${reqItem.boxQty} BOX` : "— BOX"} ·{" "}
                        {reqItem.kgQty !== null ? `${reqItem.kgQty} KG` : "— KG"}
                      </div>
                      <div>{formatMoney(reqItem.costValue)}</div>
                    </td>
                    <td data-label="Reason & note">
                      <div>{REASON_LABELS[reqItem.reasonCode] ?? reqItem.reasonCode}</div>
                      {reqItem.note && <div className="muted">{reqItem.note}</div>}
                    </td>
                    <td data-label="Requested">{formatDate(reqItem.createdAt)}</td>
                    <td data-label="Actions">
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                        <button
                          type="button"
                          className="button-primary button-small"
                          onClick={() => {
                            setApproveTarget(reqItem);
                            setRejectTarget(null);
                            setActionError("");
                          }}
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          className="button-secondary button-small"
                          onClick={() => {
                            setRejectTarget(reqItem);
                            setApproveTarget(null);
                            setRejectReason("");
                            setRejectError("");
                            setActionError("");
                          }}
                        >
                          Reject
                        </button>
                        <button
                          type="button"
                          className="button-secondary button-small"
                          onClick={() => void openDetails(reqItem.id)}
                        >
                          View
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {isAdmin && approveTarget && (
        <section className="panel regrade-dialog" role="dialog" aria-modal="true" aria-labelledby="approve-dialog-title">
          <h2 id="approve-dialog-title">Confirm administrator approval</h2>
          <p>
            Approve regrade <code>{approveTarget.id}</code> to move{" "}
            <strong>
              {approveTarget.qty} {approveTarget.baseUnit}
            </strong>{" "}
            of <strong>{approveTarget.itemCode} · {approveTarget.itemName}</strong> from Good to{" "}
            <strong>{GRADE_LABEL[approveTarget.toGrade]}</strong> at{" "}
            <strong>
              {approveTarget.siteName} / {approveTarget.locationCode}
            </strong>{" "}
            ({formatMoney(approveTarget.costValue)})?
          </p>
          <div style={{ display: "flex", gap: 12, marginTop: 12 }}>
            <button
              type="button"
              className="button-primary"
              disabled={approving}
              onClick={() => void handleConfirmApprove()}
            >
              {approving ? "Approving…" : "Confirm approval"}
            </button>
            <button
              type="button"
              className="button-secondary"
              disabled={approving}
              onClick={() => setApproveTarget(null)}
            >
              Cancel
            </button>
          </div>
        </section>
      )}

      {isAdmin && rejectTarget && (
        <section className="panel regrade-dialog" role="dialog" aria-modal="true" aria-labelledby="reject-dialog-title">
          <h2 id="reject-dialog-title">Reject regrade request</h2>
          <p>
            Reject request <code>{rejectTarget.id}</code> for{" "}
            <strong>
              {rejectTarget.qty} {rejectTarget.baseUnit}
            </strong>{" "}
            of <strong>{rejectTarget.itemCode}</strong>.
          </p>
          {rejectError && (
            <p role="alert" className="reservation-error">
              {rejectError}
            </p>
          )}
          <form onSubmit={handleConfirmReject} noValidate>
            <label className="field">
              <span>Rejection reason</span>
              <textarea
                rows={3}
                value={rejectReason}
                onChange={(e) => {
                  setRejectReason(e.target.value);
                  if (rejectError) setRejectError("");
                }}
                placeholder="Explain why this regrade is rejected"
                required
              />
            </label>
            <div style={{ display: "flex", gap: 12, marginTop: 12 }}>
              <button type="submit" className="button-primary" disabled={rejecting}>
                {rejecting ? "Rejecting…" : "Confirm rejection"}
              </button>
              <button
                type="button"
                className="button-secondary"
                disabled={rejecting}
                onClick={() => {
                  setRejectTarget(null);
                  setRejectReason("");
                  setRejectError("");
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        </section>
      )}

      <section className="panel">
        <div className="panel-header">
          <h2>Regrade requests</h2>
        </div>

        <div className="toolbar" style={{ flexWrap: "wrap", gap: 12, marginBottom: 16 }}>
          <label className="field">
            <span>Filter by status</span>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as RegradeStatus | "ALL")}
            >
              <option value="ALL">All statuses</option>
              <option value="PENDING">Pending</option>
              <option value="APPROVED">Approved</option>
              <option value="REJECTED">Rejected</option>
            </select>
          </label>

          <label className="field">
            <span>Filter by site</span>
            <select value={siteFilter} onChange={(e) => setSiteFilter(e.target.value)}>
              <option value="">All sites</option>
              {permittedSites
                .filter((s) => s.kind !== "TRANSIT")
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
            </select>
          </label>

          <div style={{ display: "flex", alignItems: "flex-end", gap: 8 }}>
            <ItemSearchSelect label="Filter by item" token={token} value={itemFilter} onChange={setItemFilter} />
            {itemFilter && (
              <button type="button" className="button-secondary" onClick={() => setItemFilter(null)}>
                Clear item
              </button>
            )}
          </div>
        </div>

        {loadProblem ? (
          <ErrorState problem={loadProblem} onRetry={() => void loadAll()} />
        ) : loading ? (
          <div className="table-skeleton" aria-label="Loading regrade requests">
            <Skeleton height="2.25rem" />
          </div>
        ) : regrades.length === 0 ? (
          <EmptyState icon={<LayersIcon />} title="No regrade requests">
            <p>No regrade requests match the current filters.</p>
          </EmptyState>
        ) : (
          <div className="table-scroll">
            <table className="item-table">
              <thead>
                <tr>
                  <th>Request ID</th>
                  <th>Item</th>
                  <th>Site & location</th>
                  <th>Grades</th>
                  <th>Quantity</th>
                  <th>BOX / KG</th>
                  <th>Cost value</th>
                  <th>Reason</th>
                  <th>Requested by</th>
                  <th>Date</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {regrades.map((reqItem) => {
                  const badge = STATUS_BADGE[reqItem.status];
                  return (
                    <tr key={reqItem.id}>
                      <td data-label="Request ID" className="mono">
                        {reqItem.id.slice(0, 8)}
                      </td>
                      <td data-label="Item">
                        <div>
                          <strong>{reqItem.itemCode}</strong> · {reqItem.itemName}
                        </div>
                      </td>
                      <td data-label="Site & location">
                        {reqItem.siteName} / {reqItem.locationCode}
                      </td>
                      <td data-label="Grades">
                        {GRADE_LABEL[reqItem.fromGrade]} → {GRADE_LABEL[reqItem.toGrade]}
                      </td>
                      <td data-label="Quantity">
                        <div>
                          {reqItem.qty} {reqItem.baseUnit}
                        </div>
                        {(reqItem.pieces !== null || reqItem.lengthMm > 0) && (
                          <div className="muted">
                            {reqItem.pieces !== null ? `${reqItem.pieces} pcs` : ""}
                            {reqItem.pieces !== null && reqItem.lengthMm > 0 ? " · " : ""}
                            {reqItem.lengthMm > 0 ? `${reqItem.lengthMm} mm` : ""}
                          </div>
                        )}
                      </td>
                      <td data-label="BOX / KG">
                        {reqItem.boxQty !== null ? `${reqItem.boxQty} BOX` : "—"} /{" "}
                        {reqItem.kgQty !== null ? `${reqItem.kgQty} KG` : "—"}
                      </td>
                      <td data-label="Cost value">{formatMoney(reqItem.costValue)}</td>
                      <td data-label="Reason">
                        <div>{REASON_LABELS[reqItem.reasonCode] ?? reqItem.reasonCode}</div>
                        {reqItem.note && <div className="muted">{reqItem.note}</div>}
                      </td>
                      <td data-label="Requested by">{reqItem.requestedByName}</td>
                      <td data-label="Date">{formatDate(reqItem.createdAt)}</td>
                      <td data-label="Status">
                        <span className={badge.className}>{badge.label}</span>
                      </td>
                      <td data-label="Action">
                        <button
                          type="button"
                          className="button-secondary button-small"
                          disabled={detailLoading}
                          onClick={() => void openDetails(reqItem.id)}
                        >
                          View
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selected && (
        <section className="panel transfer-detail" aria-label="Regrade request details">
          <div className="panel-header">
            <div>
              <h2>Regrade request details</h2>
              <p className="panel-note">
                <span className="mono">{selected.id}</span> ·{" "}
                <span className={STATUS_BADGE[selected.status].className}>{STATUS_BADGE[selected.status].label}</span>
              </p>
            </div>
            <button type="button" className="button-secondary" onClick={() => setSelected(null)}>
              Close
            </button>
          </div>

          <div className="transfer-detail-grid">
            <div>
              <span>Item</span>
              <strong>
                {selected.itemCode} · {selected.itemName}
              </strong>
            </div>
            <div>
              <span>Site & location</span>
              <strong>
                {selected.siteName} ({selected.siteCode}) / {selected.locationCode}
              </strong>
            </div>
            <div>
              <span>Grade change</span>
              <strong>
                {GRADE_LABEL[selected.fromGrade]} → {GRADE_LABEL[selected.toGrade]}
              </strong>
            </div>
            <div>
              <span>Quantity</span>
              <strong>
                {selected.qty} {selected.baseUnit}
                {selected.pieces !== null ? ` · ${selected.pieces} pcs` : ""}
                {selected.lengthMm > 0 ? ` · ${selected.lengthMm} mm` : ""}
              </strong>
            </div>
            <div>
              <span>Calculated BOX / KG</span>
              <strong>
                {selected.boxQty !== null ? `${selected.boxQty} BOX` : "N/A"} /{" "}
                {selected.kgQty !== null ? `${selected.kgQty} KG` : "N/A"}
              </strong>
            </div>
            <div>
              <span>Original GOOD cost value</span>
              <strong>{formatMoney(selected.costValue)}</strong>
            </div>
            <div>
              <span>Reason</span>
              <strong>{REASON_LABELS[selected.reasonCode] ?? selected.reasonCode}</strong>
            </div>
            <div>
              <span>Note</span>
              <strong>{selected.note ?? "—"}</strong>
            </div>
            <div>
              <span>Requested by</span>
              <strong>
                {selected.requestedByName} ({formatDate(selected.createdAt)})
              </strong>
            </div>
            {selected.approvedBy && (
              <div>
                <span>Approved by</span>
                <strong>
                  {selected.approvedByName ?? selected.approvedBy} ({formatDate(selected.approvedAt)})
                </strong>
              </div>
            )}
            {selected.rejectedBy && (
              <div>
                <span>Rejected by</span>
                <strong>
                  {selected.rejectedByName ?? selected.rejectedBy} ({formatDate(selected.rejectedAt)})
                </strong>
              </div>
            )}
            {selected.rejectionReason && (
              <div>
                <span>Rejection reason</span>
                <strong>{selected.rejectionReason}</strong>
              </div>
            )}
            {selected.movementId && (
              <div>
                <span>Linked movement ID</span>
                <strong className="mono">{selected.movementId}</strong>
              </div>
            )}
          </div>

          {isAdmin && selected.status === "PENDING" && (
            <div style={{ display: "flex", gap: 12, marginTop: 12 }}>
              <button
                type="button"
                className="button-primary"
                onClick={() => {
                  setApproveTarget(selected);
                  setRejectTarget(null);
                  setActionError("");
                }}
              >
                Approve
              </button>
              <button
                type="button"
                className="button-secondary"
                onClick={() => {
                  setRejectTarget(selected);
                  setApproveTarget(null);
                  setRejectReason("");
                  setRejectError("");
                  setActionError("");
                }}
              >
                Reject
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
