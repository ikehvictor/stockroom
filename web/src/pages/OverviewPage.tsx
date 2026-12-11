import { useCallback } from "react";
import { Link } from "react-router-dom";
import { useSession } from "../app/session";
import { useLoad } from "../app/useLoad";
import { ArrowRightIcon, InfoIcon, ItemsIcon, LayersIcon, RulerIcon, TagIcon, UploadIcon } from "../components/icons";
import { EmptyState, ErrorState, PageHeader, Skeleton, StatCard } from "../components/ui";
import { fetchFacets, fetchHealth, type Health, type ItemFacets } from "../lib/api";
import { formatCount } from "../lib/format";

function greeting(now = new Date()): string {
  const hour = now.getHours();
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

/** Horizontal bars for the largest groups; each bar opens the item list filtered to it. */
function GroupBars({ facets }: { facets: ItemFacets }) {
  const top = facets.categories.slice(0, 8);
  const max = Math.max(1, ...top.map((c) => c.items));
  return (
    <ul className="bars">
      {top.map((c) => (
        <li key={c.id}>
          <Link to={`/items?group=${encodeURIComponent(c.id)}`} className="bar-row">
            <span className="bar-label">{c.name}</span>
            <span className="bar-track" aria-hidden="true">
              <span className="bar-fill" style={{ width: `${Math.max(2, (c.items / max) * 100)}%` }} />
            </span>
            <span className="bar-value">
              {formatCount(c.items)}
              <span className="visually-hidden"> items</span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function SystemStatus() {
  const { state, retry } = useLoad(useCallback((_t: string, signal: AbortSignal) => fetchHealth(signal), []), "the status");
  const health: Health | undefined = state.kind === "ready" ? state.data : undefined;
  const rows: Array<[string, "up" | "down" | undefined]> = [
    ["Server", health ? "up" : undefined],
    ["Database", health?.database],
    ["Live updates (Redis)", health?.redis],
  ];
  return (
    <section className="panel" aria-labelledby="status-heading">
      <div className="panel-header">
        <h2 id="status-heading">System status</h2>
      </div>
      {state.kind === "error" ? (
        <ErrorState problem={state.problem} onRetry={retry} compact />
      ) : (
        <ul className="health-list">
          {rows.map(([label, value]) => (
            <li key={label}>
              <span>{label}</span>
              {value === undefined ? (
                <Skeleton width="3.5rem" />
              ) : (
                <span className={`health-badge health-${value}`}>{value === "up" ? "Running" : "Down"}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function OverviewPage() {
  const { session } = useSession();
  const isAdmin = session.user.role === "ADMINISTRATOR";
  const { state, retry } = useLoad(fetchFacets, "the overview");
  const facets = state.kind === "ready" ? state.data : state.previous;
  const loading = !facets && state.kind === "loading";
  const firstName = session.user.name.split(/\s+/)[0] ?? session.user.name;
  const empty = facets?.total === 0;

  return (
    <>
      <PageHeader
        eyebrow="Overview"
        title={`${greeting()}, ${firstName}`}
        description="The item master at a glance. Stock levels appear here once opening stock is loaded."
        actions={
          isAdmin ? (
            <Link to="/import" className="button-primary button-inline">
              <UploadIcon size={18} />
              Load item file
            </Link>
          ) : undefined
        }
      />

      {state.kind === "error" && !facets && <ErrorState problem={state.problem} onRetry={retry} />}

      {state.kind !== "error" || facets ? (
        <>
          <div className="stat-grid">
            <StatCard
              label="Items"
              icon={<ItemsIcon size={18} />}
              loading={loading}
              value={facets ? formatCount(facets.total) : null}
              hint={facets ? (facets.inactive > 0 ? `${formatCount(facets.inactive)} inactive` : "All active") : undefined}
            />
            <StatCard label="Groups" icon={<LayersIcon size={18} />} loading={loading} value={facets ? formatCount(facets.categories.length) : null} />
            <StatCard label="Brands" icon={<TagIcon size={18} />} loading={loading} value={facets ? formatCount(facets.brands.length) : null} />
            <StatCard label="Units in use" icon={<RulerIcon size={18} />} loading={loading} value={facets ? formatCount(facets.units.length) : null} />
          </div>

          {empty ? (
            <EmptyState
              icon={<ItemsIcon size={28} />}
              title="No items yet"
              action={
                isAdmin ? (
                  <Link to="/import" className="button-primary button-inline">
                    <UploadIcon size={18} />
                    Load the item file
                  </Link>
                ) : undefined
              }
            >
              {isAdmin
                ? "Start by loading the client's item master. Every row is checked and reported."
                : "An Administrator adds items by loading the item file."}
            </EmptyState>
          ) : (
            <div className="overview-grid">
              <section className="panel panel-wide" aria-labelledby="groups-heading">
                <div className="panel-header">
                  <h2 id="groups-heading">Items by group</h2>
                  <Link to="/items" className="panel-link">
                    All items <ArrowRightIcon size={16} />
                  </Link>
                </div>
                {facets ? (
                  <GroupBars facets={facets} />
                ) : (
                  <div className="bars-skeleton">
                    {Array.from({ length: 6 }, (_, i) => (
                      <Skeleton key={i} height="1.25rem" />
                    ))}
                  </div>
                )}
              </section>

              <section className="panel" aria-labelledby="brands-heading">
                <div className="panel-header">
                  <h2 id="brands-heading">Top brands</h2>
                </div>
                {facets ? (
                  <ol className="rank-list">
                    {facets.brands.slice(0, 6).map((b) => (
                      <li key={b.id}>
                        <Link to={`/items?brand=${encodeURIComponent(b.id)}`}>{b.name}</Link>
                        <span className="rank-value">{formatCount(b.items)}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <div className="bars-skeleton">
                    {Array.from({ length: 5 }, (_, i) => (
                      <Skeleton key={i} />
                    ))}
                  </div>
                )}
              </section>

              <section className="panel" aria-labelledby="units-heading">
                <div className="panel-header">
                  <h2 id="units-heading">Base units</h2>
                </div>
                {facets ? (
                  <ul className="chip-list">
                    {facets.units.map((u) => (
                      <li key={u.code} className="chip">
                        <span className="chip-code">{u.code}</span>
                        {formatCount(u.items)}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <Skeleton height="2rem" />
                )}
              </section>

              <SystemStatus />

              <section className="panel panel-note" aria-labelledby="opening-heading">
                <div className="panel-header">
                  <h2 id="opening-heading">
                    <InfoIcon size={18} /> Opening stock
                  </h2>
                </div>
                <p>
                  Not loaded yet. The yard in-charge is marking each steel row in kilograms or bundles; stock is
                  loaded once that file arrives, so no quantity is guessed.
                </p>
              </section>
            </div>
          )}
        </>
      ) : null}
    </>
  );
}
