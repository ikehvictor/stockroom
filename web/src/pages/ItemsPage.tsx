import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useLoad } from "../app/useLoad";
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, ItemsIcon, SearchIcon } from "../components/icons";
import { EmptyState, ErrorState, PageHeader, Skeleton } from "../components/ui";
import { fetchFacets, fetchItems, type ItemPage } from "../lib/api";
import { formatCount } from "../lib/format";

const PAGE_SIZE = 50;
/** The API accepts offsets up to 100,000. */
const MAX_PAGE = Math.floor(100_000 / PAGE_SIZE) + 1;

/** The item master: search, filter by group and brand, and page through. Filters live in the address. */
export function ItemsPage({ debounceMs = 300 }: { debounceMs?: number }) {
  const [params, setParams] = useSearchParams();
  const search = params.get("q") ?? "";
  const group = params.get("group") ?? "";
  const brand = params.get("brand") ?? "";
  const page = Math.min(MAX_PAGE, Math.max(1, Number.parseInt(params.get("page") ?? "1", 10) || 1));
  const [searchInput, setSearchInput] = useState(search);
  // When the address changes the search from outside the box (Back, the sidebar link, Clear),
  // show that search in the box instead of writing the old text back.
  const [shownSearch, setShownSearch] = useState(search);
  if (search !== shownSearch) {
    setShownSearch(search);
    if (searchInput.trim() !== search) setSearchInput(search);
  }
  const headingRef = useRef<HTMLDivElement>(null);

  // Changes one filter and goes back to page 1 (replace: typing shouldn't fill the history).
  const update = useCallback(
    (changes: Record<string, string>, replace = false) => {
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          for (const [key, value] of Object.entries(changes)) {
            if (value) next.set(key, value);
            else next.delete(key);
          }
          if (!("page" in changes)) next.delete("page");
          return next;
        },
        { replace },
      );
    },
    [setParams],
  );

  // Wait until typing pauses before searching.
  useEffect(() => {
    if (searchInput.trim() === search) return;
    const t = setTimeout(() => update({ q: searchInput.trim() }, true), debounceMs);
    return () => clearTimeout(t);
  }, [searchInput, search, update, debounceMs]);

  const facets = useLoad(fetchFacets, "the filters");
  const loadItems = useCallback(
    (token: string, signal: AbortSignal) =>
      fetchItems(
        token,
        {
          search: search || undefined,
          categoryId: group || undefined,
          brandId: brand || undefined,
          limit: PAGE_SIZE,
          offset: (page - 1) * PAGE_SIZE,
        },
        signal,
      ),
    [search, group, brand, page],
  );
  const { state, retry } = useLoad(loadItems, "the items");
  const data: ItemPage | undefined = state.kind === "ready" ? state.data : state.previous;
  const loading = state.kind === "loading";

  const filtered = Boolean(search || group || brand);
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;
  const first = data && data.total > 0 ? data.offset + 1 : 0;
  const last = data ? data.offset + data.items.length : 0;
  const categories = facets.state.kind === "ready" ? facets.state.data.categories : [];
  const brands = facets.state.kind === "ready" ? facets.state.data.brands : [];

  // A group or brand that no longer exists (an old link): drop it rather than show an empty list
  // with "All groups" selected.
  useEffect(() => {
    if (facets.state.kind !== "ready") return;
    const changes: Record<string, string> = {};
    if (group && !facets.state.data.categories.some((c) => c.id === group)) changes.group = "";
    if (brand && !facets.state.data.brands.some((b) => b.id === brand)) changes.brand = "";
    if (Object.keys(changes).length > 0) update(changes, true);
  }, [facets.state, group, brand, update]);

  // A page past the end (an old link, or items removed): go to the last page.
  useEffect(() => {
    if (state.kind !== "ready" || state.data.total === 0 || state.data.items.length > 0) return;
    const lastPage = Math.max(1, Math.ceil(state.data.total / PAGE_SIZE));
    if (lastPage < page) update({ page: lastPage > 1 ? String(lastPage) : "" }, true);
  }, [state, page, update]);

  function goTo(nextPage: number) {
    update({ page: nextPage > 1 ? String(nextPage) : "" });
    headingRef.current?.scrollIntoView?.({ block: "start" });
  }

  function clearFilters() {
    setSearchInput("");
    setParams(new URLSearchParams());
  }

  return (
    <>
      <div ref={headingRef}>
        <PageHeader
          eyebrow="Stock"
          title="Items"
          description={
            data && !filtered ? `${formatCount(data.total)} items in the item master.` : "Search and filter the item master."
          }
        />
      </div>

      <section className="panel table-panel" aria-label="Item list">
        <div className="toolbar">
          <div className="search-box">
            <SearchIcon size={18} className="search-box-icon" />
            <label htmlFor="item-search" className="visually-hidden">
              Search items
            </label>
            <input
              id="item-search"
              type="search"
              placeholder="Search by code or name"
              maxLength={100}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
          </div>
          <label className="select-field">
            <span className="visually-hidden">Group</span>
            <select value={group} onChange={(e) => update({ group: e.target.value })} disabled={categories.length === 0}>
              <option value="">All groups</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({formatCount(c.items)})
                </option>
              ))}
            </select>
          </label>
          <label className="select-field">
            <span className="visually-hidden">Brand</span>
            <select value={brand} onChange={(e) => update({ brand: e.target.value })} disabled={brands.length === 0}>
              <option value="">All brands</option>
              {brands.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({formatCount(b.items)})
                </option>
              ))}
            </select>
          </label>
          {filtered && (
            <button type="button" className="button-ghost button-small" onClick={clearFilters}>
              <CloseIcon size={16} />
              Clear
            </button>
          )}
        </div>

        {facets.state.kind === "error" && (
          <div className="panel-inset">
            <ErrorState problem={facets.state.problem} onRetry={facets.retry} compact />
          </div>
        )}

        {state.kind === "error" && (
          <div className="panel-inset">
            <ErrorState problem={state.problem} onRetry={retry} />
          </div>
        )}

        {data && (
          <p className="result-count" aria-live="polite">
            {data.total === 0
              ? "No items"
              : `Showing ${formatCount(first)}–${formatCount(last)} of ${formatCount(data.total)} items`}
            {loading && <span className="updating"> · Updating…</span>}
          </p>
        )}

        {!data && loading && (
          <div className="table-skeleton" aria-busy="true" aria-label="Loading items">
            {Array.from({ length: 8 }, (_, i) => (
              <div key={i} className="table-skeleton-row">
                <Skeleton width="5.5rem" />
                <Skeleton />
                <Skeleton width="6rem" />
                <Skeleton width="5rem" />
                <Skeleton width="2.5rem" />
              </div>
            ))}
          </div>
        )}

        {data && data.total === 0 && (
          <div className="panel-inset">
            {filtered ? (
              <EmptyState
                icon={<SearchIcon size={26} />}
                title="No items match"
                action={
                  <button type="button" className="button-secondary button-small" onClick={clearFilters}>
                    Clear search and filters
                  </button>
                }
              >
                {search ? `Nothing matches “${search}” with these filters.` : "No items in this group and brand."}
              </EmptyState>
            ) : (
              <EmptyState icon={<ItemsIcon size={26} />} title="No items yet">
                An Administrator adds items by loading the item file.
              </EmptyState>
            )}
          </div>
        )}

        {data && data.total > 0 && (
          <>
            <div className={`table-scroll${loading ? " is-updating" : ""}`}>
              <table className="item-table">
                <thead>
                  <tr>
                    <th scope="col">Code</th>
                    <th scope="col">Name</th>
                    <th scope="col">Group</th>
                    <th scope="col">Brand</th>
                    <th scope="col">Unit</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((item) => (
                    <tr key={item.id} className={item.active ? undefined : "inactive"}>
                      <td className="mono" data-label="Code">
                        {item.code}
                      </td>
                      <td data-label="Name">
                        <span className="item-name">
                          {item.name}
                          {item.sizeGrade ? <span className="muted"> · {item.sizeGrade}</span> : null}
                          {!item.active && <span className="badge">Inactive</span>}
                        </span>
                      </td>
                      <td data-label="Group">
                        <span className="pill">{item.category}</span>
                      </td>
                      <td data-label="Brand">{item.brand}</td>
                      <td data-label="Unit">
                        <span className="unit">{item.baseUnit}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <nav className="pager" aria-label="Item pages">
              <span className="pager-info">
                Page {formatCount(page)} of {formatCount(pages)}
              </span>
              <button
                type="button"
                className="button-secondary button-small"
                onClick={() => goTo(page - 1)}
                disabled={page <= 1}
              >
                <ChevronLeftIcon size={16} />
                Previous
              </button>
              <button
                type="button"
                className="button-secondary button-small"
                onClick={() => goTo(page + 1)}
                disabled={last >= data.total}
              >
                Next
                <ChevronRightIcon size={16} />
              </button>
            </nav>
          </>
        )}
      </section>
    </>
  );
}
