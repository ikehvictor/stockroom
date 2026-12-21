
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useSession } from "../app/session";
import { ItemSearchSelect } from "../components/pickers";
import { useItemNames, useLocations, useSites } from "../lib/lookups";
import {
  ApiError,
  fetchCounts,
  fetchCount,
  createCount,
  addCountLines,
  submitCount,
  approveCount,
  rejectCount,
  postCount,
  fetchLocations,
  fetchFacets,
  type CountSummary,
  type CountDetail,
  type CountScope,
  type CountStatus,
  type CountLineInput,
  type ItemSummary,
  type StockGrade,
  type StockLocation,
} from "../lib/api";

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong. Please try again.";
}

function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}

function formatQty(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return Number(value).toLocaleString(undefined, { maximumFractionDigits: 3 });
}

type LineDraft = {
  item: ItemSummary | null;
  itemId: string;
  locationId: string;
  grade: StockGrade;
  lengthMm: string;
  countedQty: string;
  countedPieces: string;
};

const emptyLine = (): LineDraft => ({
  item: null,
  itemId: "",
  locationId: "",
  grade: "GOOD",
  lengthMm: "",
  countedQty: "",
  countedPieces: "",
});

export function CountsPage() {
  const { session } = useSession();
  const { sites: companySites, siteName } = useSites(session.token);
  // An Administrator may count anywhere; everyone else at their own sites.
  const countSites =
    session.user.role === "ADMINISTRATOR" ? companySites.filter((s) => s.kind !== "TRANSIT") : session.user.sites;

  const [counts, setCounts] = useState<CountSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const [filter, setFilter] = useState<CountStatus | "ALL">("ALL");
  const [selected, setSelected] = useState<CountDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [showCreate, setShowCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createForm, setCreateForm] = useState<{
    siteId: string;
    scope: CountScope;
    locationId: string;
    categoryId: string;
  }>({
    siteId: session.user.sites[0]?.id ?? "",
    scope: "LOCATION",
    locationId: "",
    categoryId: "",
  });

  const [locations, setLocations] = useState<StockLocation[]>([]);
  const [categories, setCategories] = useState<Array<{ id: string; name: string }>>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);

  const [lineDraft, setLineDraft] = useState<LineDraft>(emptyLine());
  const [savingLine, setSavingLine] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [approving, setApproving] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [posting, setPosting] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [showRejectForm, setShowRejectForm] = useState(false);

    // Reload counts after create, submit, approve, reject or post actions.
  const loadCounts = useCallback(async () => {
    try {
      const result = await fetchCounts(session.token);
      setCounts(result);
      setError("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [session.token]);

  // Initial count loading.
  useEffect(() => {
    let active = true;

    async function loadInitialCounts() {
      try {
        const result = await fetchCounts(session.token);

        if (active) {
          setCounts(result);
          setError("");
        }
      } catch (err) {
        if (active) {
          setError(errorMessage(err));
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    }

    void loadInitialCounts();

    return () => {
      active = false;
    };
  }, [session.token]);

  // Load catalogue data used by the count creation and entry forms.
  useEffect(() => {
    let active = true;

    async function loadCatalog() {
      setCatalogLoading(true);

      try {
        const facetResult = await fetchFacets(session.token);

        if (!active) return;

        setCategories(facetResult.categories);
      } catch (err) {
        if (active) {
          setError(errorMessage(err));
        }
      } finally {
        if (active) {
          setCatalogLoading(false);
        }
      }
    }

    void loadCatalog();

    return () => {
      active = false;
    };
  }, [session.token]);

  // Refresh locations whenever the selected site changes.
  useEffect(() => {
    let active = true;

    async function loadSiteLocations() {
      if (!createForm.siteId) {
        setLocations([]);
        return;
      }

      try {
        const result = await fetchLocations(session.token, createForm.siteId);
        if (active) setLocations(result);
      } catch (err) {
        if (active) setError(errorMessage(err));
      }
    }

    void loadSiteLocations();
    return () => {
      active = false;
    };
  }, [session.token, createForm.siteId]);

  async function openDetails(id: string) {
    setDetailLoading(true);
    setError("");
    setSuccess("");
    setShowRejectForm(false);
    setRejectReason("");

    try {
      const result = await fetchCount(session.token, id);
      setSelected(result);

      const defaultLocation =
        result.count.scope === "LOCATION"
          ? result.count.locationId ?? ""
          : "";

      setLineDraft({
        ...emptyLine(),
        locationId: defaultLocation,
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCreating(true);
    setError("");
    setSuccess("");

    try {
      const input = {
        siteId: createForm.siteId,
        scope: createForm.scope,
        ...(createForm.scope === "LOCATION"
          ? { locationId: createForm.locationId }
          : { categoryId: createForm.categoryId }),
      };

      const created = await createCount(session.token, input);
      setShowCreate(false);
      setCreateForm((current) => ({
        ...current,
        locationId: "",
        categoryId: "",
      }));
      await loadCounts();
      await openDetails(created.id);
      setSuccess("Count created. You can now enter counted stock.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCreating(false);
    }
  }

  const selectedItem = lineDraft.item;

  async function handleAddLine(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;

    const input: CountLineInput = {
      itemId: lineDraft.itemId,
      locationId: lineDraft.locationId,
      grade: lineDraft.grade,
      countedQty: Number(lineDraft.countedQty),
      ...(lineDraft.lengthMm
        ? { lengthMm: Number(lineDraft.lengthMm) }
        : {}),
      ...(selectedItem?.tracksPieces
        ? { countedPieces: Number(lineDraft.countedPieces) }
        : {}),
    };

    setSavingLine(true);
    setError("");
    setSuccess("");

    try {
      await addCountLines(session.token, selected.count.id, [input]);
      await openDetails(selected.count.id);
      await loadCounts();
      setSuccess("Count line saved.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSavingLine(false);
    }
  }

  async function handleSubmitCount() {
    if (!selected) return;

    setSubmitting(true);
    setError("");
    setSuccess("");

    try {
      await submitCount(session.token, selected.count.id);
      await openDetails(selected.count.id);
      await loadCounts();
      setSuccess("Count submitted for review.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleApprove() {
    if (!selected) return;

    setApproving(true);
    setError("");
    setSuccess("");

    try {
      await approveCount(session.token, selected.count.id);
      await openDetails(selected.count.id);
      await loadCounts();
      setSuccess("Count approved.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setApproving(false);
    }
  }

  async function handleReject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !rejectReason.trim()) return;

    setRejecting(true);
    setError("");
    setSuccess("");

    try {
      await rejectCount(session.token, selected.count.id, rejectReason.trim());
      setShowRejectForm(false);
      setRejectReason("");
      await openDetails(selected.count.id);
      await loadCounts();
      setSuccess("Count rejected.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setRejecting(false);
    }
  }

  async function handlePost() {
    if (!selected) return;

    setPosting(true);
    setError("");
    setSuccess("");

    try {
      await postCount(session.token, selected.count.id);
      await openDetails(selected.count.id);
      await loadCounts();
      setSuccess("Count posting completed.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPosting(false);
    }
  }

  const visibleCounts = counts.filter(
    (count) => filter === "ALL" || count.status === filter,
  );

  const currentCount = selected?.count;
  const detailLocations = useLocations(session.token, currentCount?.siteId ?? "");
  const itemName = useItemNames(session.token, selected?.lines.map((l) => l.itemId) ?? []);
  const isOwnCount = currentCount?.countedBy === session.user.id;
  const canEnterLines =
    selected?.view === "counter" &&
    currentCount?.status === "OPEN" &&
    isOwnCount;

  const canSubmit =
    canEnterLines && selected.lines.length > 0;

  const canReview =
    selected?.view === "review" &&
    currentCount?.status === "SUBMITTED" &&
    !isOwnCount;

  const selectedSiteName = (siteId: string) => siteName(siteId);

  const selectedLocationName = (locationId: string | null) =>
    detailLocations.find((location) => location.id === locationId)?.code ??
    locationId ??
    "—";

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>Stock Counts</h1>
          <p>Record physical stock and review inventory differences.</p>
        </div>

        <button
          className="button-primary"
          onClick={() => setShowCreate((value) => !value)}
        >
          {showCreate ? "Cancel" : "+ New stock count"}
        </button>
      </header>

      {error && <p className="reservation-error">{error}</p>}
      {success && <p className="panel-note" role="status">{success}</p>}

      {showCreate && (
        <section className="panel" style={{ marginBottom: 20 }}>
          <div className="panel-header">
            <div>
              <h2>Create stock count</h2>
              <p className="panel-note">
                Choose the site and the area of stock to count.
              </p>
            </div>
          </div>

          <form onSubmit={handleCreate}>
            <div className="reservation-form-grid">
              <label>
                Site
                <select
                  required
                  value={createForm.siteId}
                  onChange={(event) =>
                    setCreateForm((current) => ({
                      ...current,
                      siteId: event.target.value,
                      locationId: "",
                    }))
                  }
                >
                  <option value="">Select site</option>
                  {countSites.map((site) => (
                    <option key={site.id} value={site.id}>
                      {site.name} ({site.code})
                    </option>
                  ))}
                </select>
              </label>

              <label>
                Count scope
                <select
                  value={createForm.scope}
                  onChange={(event) =>
                    setCreateForm((current) => ({
                      ...current,
                      scope: event.target.value as CountScope,
                      locationId: "",
                      categoryId: "",
                    }))
                  }
                >
                  <option value="LOCATION">Single location</option>
                  <option value="CATEGORY">Item category</option>
                </select>
              </label>

              {createForm.scope === "LOCATION" ? (
                <label>
                  Location
                  <select
                    required
                    value={createForm.locationId}
                    onChange={(event) =>
                      setCreateForm((current) => ({
                        ...current,
                        locationId: event.target.value,
                      }))
                    }
                  >
                    <option value="">Select location</option>
                    {locations.map((location) => (
                      <option key={location.id} value={location.id}>
                        {location.code}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <label>
                  Category
                  <select
                    required
                    value={createForm.categoryId}
                    onChange={(event) =>
                      setCreateForm((current) => ({
                        ...current,
                        categoryId: event.target.value,
                      }))
                    }
                  >
                    <option value="">Select category</option>
                    {categories.map((category) => (
                      <option key={category.id} value={category.id}>
                        {category.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>

            <button
              type="submit"
              className="button-primary"
              disabled={
                creating ||
                catalogLoading ||
                !createForm.siteId ||
                (createForm.scope === "LOCATION"
                  ? !createForm.locationId
                  : !createForm.categoryId)
              }
              style={{ marginTop: 16 }}
            >
              {creating ? "Creating..." : "Create count"}
            </button>
          </form>
        </section>
      )}

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Count register</h2>
            <p className="panel-note">
              Counts available to your account.
            </p>
          </div>

          <select
            value={filter}
            onChange={(event) =>
              setFilter(event.target.value as CountStatus | "ALL")
            }
          >
            <option value="ALL">All statuses</option>
            <option value="OPEN">Open</option>
            <option value="SUBMITTED">Submitted</option>
            <option value="APPROVED">Approved</option>
            <option value="REJECTED">Rejected</option>
            <option value="POSTED">Posted</option>
          </select>
        </div>

        {loading ? (
          <p>Loading stock counts...</p>
        ) : visibleCounts.length === 0 ? (
          <p>No stock counts found.</p>
        ) : (
          <div className="table-scroll">
            <table className="item-table">
              <thead>
                <tr>
                  <th>Count ID</th>
                  <th>Site</th>
                  <th>Scope</th>
                  <th>Status</th>
                  <th>Created</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {visibleCounts.map((count) => (
                  <tr key={count.id}>
                    <td data-label="Count ID">{count.id}</td>
                    <td data-label="Site">{selectedSiteName(count.siteId)}</td>
                    <td data-label="Scope">
                      {count.scope === "LOCATION"
                        ? "Location"
                        : "Category"}
                    </td>
                    <td data-label="Status">
                      <span
                        className={`transfer-status status-${count.status.toLowerCase()}`}
                      >
                        {count.status}
                      </span>
                    </td>
                    <td data-label="Created">{formatDate(count.createdAt)}</td>
                    <td data-label="Action">
                      <button
                        className="button-secondary"
                        onClick={() => void openDetails(count.id)}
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

      {selected && currentCount && (
        <section className="panel transfer-detail">
          <div className="panel-header">
            <div>
              <h2>Count details</h2>
              <p className="panel-note">
                {selectedSiteName(currentCount.siteId)} ·{" "}
                {currentCount.scope} · {currentCount.status}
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
              <span>Count ID</span>
              <strong>{currentCount.id}</strong>
            </div>
            <div>
              <span>Counted by</span>
              <strong>
                {isOwnCount ? session.user.name : currentCount.countedBy}
              </strong>
            </div>
            <div>
              <span>Created</span>
              <strong>{formatDate(currentCount.createdAt)}</strong>
            </div>
            <div>
              <span>Submitted</span>
              <strong>{formatDate(currentCount.submittedAt)}</strong>
            </div>
            {currentCount.rejectionReason && (
              <div>
                <span>Rejection reason</span>
                <strong>{currentCount.rejectionReason}</strong>
              </div>
            )}
          </div>

          {canEnterLines && (
            <section style={{ marginBottom: 24 }}>
              <h3>Enter counted stock</h3>
              <p className="panel-note">
                Enter the physical quantity. Expected stock is not shown in
                the counter view.
              </p>

              <form onSubmit={handleAddLine}>
                <div className="reservation-form-grid">
                  <ItemSearchSelect
                    label="Item"
                    token={session.token}
                    value={lineDraft.item}
                    onChange={(item) =>
                      setLineDraft((current) => ({
                        ...current,
                        item,
                        itemId: item?.id ?? "",
                        lengthMm: item?.lengthMm != null ? String(item.lengthMm) : "",
                      }))
                    }
                    required
                  />

                  <label>
                    Location
                    <select
                      required
                      value={lineDraft.locationId}
                      disabled={currentCount.scope === "LOCATION"}
                      onChange={(event) =>
                        setLineDraft((current) => ({
                          ...current,
                          locationId: event.target.value,
                        }))
                      }
                    >
                      <option value="">Select location</option>
                      {locations.map((location) => (
                        <option key={location.id} value={location.id}>
                          {location.code}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label>
                    Grade
                    <select
                      value={lineDraft.grade}
                      onChange={(event) =>
                        setLineDraft((current) => ({
                          ...current,
                          grade: event.target.value as StockGrade,
                        }))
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
                      min="0"
                      step="1"
                      value={lineDraft.lengthMm}
                      onChange={(event) =>
                        setLineDraft((current) => ({
                          ...current,
                          lengthMm: event.target.value,
                        }))
                      }
                    />
                  </label>

                  <label>
                    Counted quantity
                    <input
                      required
                      type="number"
                      min="0"
                      step="0.001"
                      value={lineDraft.countedQty}
                      onChange={(event) =>
                        setLineDraft((current) => ({
                          ...current,
                          countedQty: event.target.value,
                        }))
                      }
                    />
                  </label>

                  {selectedItem?.tracksPieces && (
                    <label>
                      Counted pieces
                      <input
                        required
                        type="number"
                        min="0"
                        step="1"
                        value={lineDraft.countedPieces}
                        onChange={(event) =>
                          setLineDraft((current) => ({
                            ...current,
                            countedPieces: event.target.value,
                          }))
                        }
                      />
                    </label>
                  )}
                </div>

                <button
                  type="submit"
                  className="button-primary"
                  disabled={
                    savingLine ||
                    !lineDraft.itemId ||
                    !lineDraft.locationId ||
                    lineDraft.countedQty === "" ||
                    (selectedItem?.tracksPieces &&
                      lineDraft.countedPieces === "")
                  }
                  style={{ marginTop: 16 }}
                >
                  {savingLine ? "Saving..." : "Add count line"}
                </button>
              </form>
            </section>
          )}

          <h3>Count lines</h3>

          {selected.lines.length === 0 ? (
            <p>No count lines have been entered.</p>
          ) : (
            <div className="table-scroll">
              <table className="item-table">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th>Location</th>
                    <th>Grade</th>
                    <th>Length</th>
                    <th>Counted qty</th>
                    <th>Pieces</th>
                    {selected.view === "review" && (
                      <>
                        <th>Expected qty</th>
                        <th>Variance</th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {selected.lines.map((line) => (
                    <tr key={line.id}>
                      <td data-label="Item">
                        {itemName(line.itemId)}
                      </td>
                      <td data-label="Location">{selectedLocationName(line.locationId)}</td>
                      <td data-label="Grade">{line.grade}</td>
                      <td data-label="Length">{line.lengthMm ?? "—"}</td>
                      <td data-label="Counted qty">{formatQty(line.countedQty)}</td>
                      <td data-label="Pieces">{line.countedPieces ?? "—"}</td>
                      {selected.view === "review" && (
                        <>
                          <td data-label="Expected qty">{formatQty(line.expectedQty)}</td>
                          <td data-label="Variance">{formatQty(line.varianceQty)}</td>
                        </>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {selected.view === "review" && (
            <div className="transfer-detail-grid" style={{ marginTop: 20 }}>
              <div>
                <span>Lines counted</span>
                <strong>{selected.totals.lines}</strong>
              </div>
              <div>
                <span>Lines with a difference</span>
                <strong>{selected.totals.linesWithVariance}</strong>
              </div>
            </div>
          )}

          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 20 }}>
            {canSubmit && (
              <button
                className="button-primary"
                onClick={() => void handleSubmitCount()}
                disabled={submitting}
              >
                {submitting ? "Submitting..." : "Submit for review"}
              </button>
            )}

            {canReview && (
              <>
                <button
                  className="button-primary"
                  onClick={() => void handleApprove()}
                  disabled={approving || rejecting}
                >
                  {approving ? "Approving..." : "Approve count"}
                </button>

                <button
                  className="button-secondary"
                  onClick={() => setShowRejectForm((value) => !value)}
                  disabled={approving || rejecting}
                >
                  Reject count
                </button>
              </>
            )}

            {currentCount.status === "APPROVED" && selected.view === "review" && !isOwnCount && (
              <button
                className="button-primary"
                onClick={() => void handlePost()}
                disabled={posting}
              >
                {posting ? "Posting..." : "Post count adjustment"}
              </button>
            )}
          </div>

          {showRejectForm && canReview && (
            <form
              onSubmit={handleReject}
              className="panel"
              style={{ marginTop: 16 }}
            >
              <label>
                Reason for rejection
                <textarea
                  required
                  rows={3}
                  value={rejectReason}
                  onChange={(event) => setRejectReason(event.target.value)}
                  placeholder="Explain why this count needs correction."
                />
              </label>
              <button
                type="submit"
                className="button-primary"
                disabled={rejecting || !rejectReason.trim()}
                style={{ marginTop: 12 }}
              >
                {rejecting ? "Rejecting..." : "Confirm rejection"}
              </button>
            </form>
          )}
        </section>
      )}
    </div>
  );
}
