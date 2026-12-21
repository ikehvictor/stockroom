import { useEffect, useMemo, useState } from "react";
import { fetchItems, fetchLocations, fetchSites, type ItemSummary, type SessionSite, type StockLocation } from "./api";

/** The company's sites, loaded once per screen. */
export function useSites(token: string): { sites: SessionSite[]; siteName: (id: string | null | undefined) => string } {
  const [sites, setSites] = useState<SessionSite[]>([]);
  useEffect(() => {
    const ctrl = new AbortController();
    fetchSites(token, ctrl.signal).then(setSites, () => undefined);
    return () => ctrl.abort();
  }, [token]);
  const byId = useMemo(() => new Map(sites.map((s) => [s.id, s])), [sites]);
  return {
    sites,
    siteName: (id) => (id ? (byId.get(id)?.name ?? "Unknown site") : "—"),
  };
}

/** The locations of one site, reloaded when the site changes. */
export function useLocations(token: string, siteId: string): StockLocation[] {
  const [loaded, setLoaded] = useState<{ siteId: string; locations: StockLocation[] }>({ siteId: "", locations: [] });
  useEffect(() => {
    if (!siteId) return;
    const ctrl = new AbortController();
    fetchLocations(token, siteId, ctrl.signal).then((locations) => setLoaded({ siteId, locations }), () => undefined);
    return () => ctrl.abort();
  }, [token, siteId]);
  return loaded.siteId === siteId ? loaded.locations : [];
}

/** The items on a transfer or reservation, looked up in one request. */
export function useItemLookup(token: string, ids: string[]): Map<string, ItemSummary> {
  const key = [...new Set(ids)].sort().join(",");
  const [items, setItems] = useState<Map<string, ItemSummary>>(new Map());
  useEffect(() => {
    if (!key) return;
    const ctrl = new AbortController();
    fetchItems(token, { ids: key.split(",").slice(0, 100), limit: 100 }, ctrl.signal).then(
      (page) => setItems(new Map(page.items.map((i) => [i.id, i]))),
      () => undefined,
    );
    return () => ctrl.abort();
  }, [token, key]);
  return items;
}

/** Names for the items on a transfer or reservation. */
export function useItemNames(token: string, ids: string[]): (id: string) => string {
  const items = useItemLookup(token, ids);
  return (id) => {
    const item = items.get(id);
    return item ? `${item.code} · ${item.name}` : "Loading…";
  };
}
