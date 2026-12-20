
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useSession } from "../app/session";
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
  fetchItems,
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
  itemId: string;
  locationId: string;
  grade: StockGrade;
  lengthMm: string;
  countedQty: string;
  countedPieces: string;
};

const emptyLine = (): LineDraft => ({
  itemId: "",
  locationId: "",
  grade: "GOOD",
  lengthMm: "",
  countedQty: "",
  countedPieces: "",
});

export function CountsPage() {
  const { session } = useSession();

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

  const [items, setItems] = useState<ItemSummary[]>([]);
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
        const [itemResult, facetResult] = await Promise.all([
          fetchItems(session.token, { limit: 200 }),
          fetchFacets(session.token),
        ]);

        if (!active) return;

        setItems(itemResult.items.filter((item) => item.active));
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

  const selectedItem = items.find((item) => item.id === lineDraft.itemId);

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

  const selectedSiteName = (siteId: string) =>
    session.user.sites.find((site) => site.id === siteId)?.name ?? siteId;

  const selectedLocationName = (locationId: string | null) =>
    locations.find((location) => location.id === locationId)?.code ??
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
                  {session.user.sites.map((site) => (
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
          <div className="table-wrap">
            <table>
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
                    <td>{count.id}</td>
                    <td>{selectedSiteName(count.siteId)}</td>
                    <td>
                      {count.scope === "LOCATION"
                        ? "Location"
                        : "Category"}
                    </td>
                    <td>
                      <span
                        className={`transfer-status status-${count.status.toLowerCase()}`}
                      >
                        {count.status}
                      </span>
                    </td>
                    <td>{formatDate(count.createdAt)}</td>
                    <td>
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
                  <label>
                    Item
                    <select
                      required
                      value={lineDraft.itemId}
                      disabled={catalogLoading}
                      onChange={(event) => {
                        const item = items.find(
                          (entry) => entry.id === event.target.value,
                        );
                        setLineDraft((current) => ({
                          ...current,
                          itemId: event.target.value,
                          lengthMm:
                            item?.lengthMm != null
                              ? String(item.lengthMm)
                              : "",
                        }));
                      }}
                    >
                      <option value="">
                        {catalogLoading ? "Loading items..." : "Select item"}
                      </option>
                      {items
                        .filter(
                          (item) =>
                            currentCount.scope !== "CATEGORY" ||
                            categories.some(
                              (category) =>
                                category.id === currentCount.categoryId &&
                                category.name === item.category,
                            ),
                        )
                        .map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.code} - {item.name}
                          </option>
                        ))}
                    </select>
                  </label>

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
            <div className="table-wrap">
              <table>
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
                      <td>
                        {items.find((item) => item.id === line.itemId)?.code ??
                          line.itemId}
                      </td>
                      <td>{selectedLocationName(line.locationId)}</td>
                      <td>{line.grade}</td>
                      <td>{line.lengthMm ?? "—"}</td>
                      <td>{formatQty(line.countedQty)}</td>
                      <td>{line.countedPieces ?? "—"}</td>
                      {selected.view === "review" && (
                        <>
                          <td>{formatQty(line.expectedQty)}</td>
                          <td>{formatQty(line.varianceQty)}</td>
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
                <span>Total expected quantity</span>
                <strong>{formatQty(selected.totals.expectedQty)}</strong>
              </div>
              <div>
                <span>Total counted quantity</span>
                <strong>{formatQty(selected.totals.countedQty)}</strong>
              </div>
              <div>
                <span>Total variance</span>
                <strong>{formatQty(selected.totals.varianceQty)}</strong>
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

            {currentCount.status === "APPROVED" && (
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
