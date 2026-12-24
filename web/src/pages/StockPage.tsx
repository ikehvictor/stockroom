import { useCallback, useEffect, useRef, useState } from "react";
import { useSession } from "../app/session";
import { ItemSearchSelect } from "../components/pickers";
import { PageHeader } from "../components/ui";
import { ApiError, fetchStock, type ItemSummary, type StockOnHand } from "../lib/api";

const GRADE_LABEL = { GOOD: "Good", SECONDS: "Seconds", SCRAP: "Scrap" } as const;

/** What one item has on hand: the total, each site, and each place inside the sites. */
export function StockPage() {
  const { session, expire } = useSession();
  const [item, setItem] = useState<ItemSummary | null>(null);
  const [stock, setStock] = useState<StockOnHand | null>(null);
  const [error, setError] = useState("");
  const itemId = item?.id ?? null;
  // Only the newest request may change the page; an older answer arriving late is dropped.
  const latest = useRef(0);

  /** Reads the figures again. Live updates can call this when the item's stock changes. */
  const reload = useCallback(
    async (signal?: AbortSignal) => {
      const request = ++latest.current;
      if (!itemId) return;
      const stale = () => signal?.aborted || request !== latest.current;
      try {
        const next = await fetchStock(session.token, itemId, signal);
        if (stale()) return;
        setStock(next);
        setError("");
      } catch (err) {
        if (stale()) return;
        if (err instanceof ApiError && err.status === 401) {
          expire();
          return;
        }
        setError(err instanceof ApiError ? err.message : "Stock could not be loaded. Please try again.");
      }
    },
    [itemId, session.token, expire],
  );

  useEffect(() => {
    const ctrl = new AbortController();
     
    void reload(ctrl.signal);
    return () => ctrl.abort();
  }, [reload]);

  // Never show one item's figures under another item's name.
  const shown = stock && stock.productId === itemId ? stock : null;

  return (
    <div className="page">
      <PageHeader
        eyebrow="Stock"
        title="Stock on hand"
        description="Good stock by site. Seconds and scrap are listed separately and never count as available."
      />

      <section className="panel">
        <div className="toolbar">
          <ItemSearchSelect
            label="Item"
            token={session.token}
            value={item}
            onChange={(next) => {
              setItem(next);
              setError("");
            }}
          />
          <button type="button" className="button-secondary" disabled={!item} onClick={() => void reload()}>
            Refresh
          </button>
        </div>
        {error && (
          <p role="alert" className="reservation-error">
            {error}
          </p>
        )}
        {!item && <p>Search for an item by code or name to see its stock.</p>}
        {item && !shown && !error && <p>Loading stock…</p>}
      </section>

      {shown && (
        <>
          <div className="reservation-stats">
            <div className="panel">
              <span>Available ({shown.item.baseUnit})</span>
              <strong>{shown.available}</strong>
            </div>
            <div className="panel">
              <span>In transit</span>
              <strong>{shown.inTransit}</strong>
            </div>
            <div className="panel">
              <span>Seconds / scrap</span>
              <strong>
                {shown.seconds} / {shown.scrap}
              </strong>
            </div>
          </div>

          {shown.hiddenBuckets > 0 && (
            <p role="note">
              Some stock is left out of these figures because you have an open count over it. It shows again once the
              count is decided.
            </p>
          )}

          <section className="panel">
            <div className="panel-header">
              <h2>By site and location</h2>
            </div>
            {shown.buckets.length === 0 ? (
              <p>No stock of this item at any site.</p>
            ) : (
              <div className="table-scroll">
                <table className="item-table">
                  <thead>
                    <tr>
                      <th>Site</th>
                      <th>Location</th>
                      <th>Grade</th>
                      <th>Length</th>
                      <th>Quantity</th>
                      {shown.item.tracksPieces && <th>Pieces</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {shown.buckets.map((b) => (
                      <tr key={`${b.locationId}-${b.grade}-${b.lengthMm}`}>
                        <td data-label="Site">{b.siteName}</td>
                        <td data-label="Location">{b.locationCode}</td>
                        <td data-label="Grade">{GRADE_LABEL[b.grade]}</td>
                        <td data-label="Length">{b.lengthMm > 0 ? `${b.lengthMm} mm` : "—"}</td>
                        <td data-label="Quantity">
                          {b.qty} {shown.item.baseUnit}
                        </td>
                        {shown.item.tracksPieces && <td data-label="Pieces">{b.pieces}</td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
