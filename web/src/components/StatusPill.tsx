import { useEffect, useState } from "react";
import { fetchHealth } from "../lib/api";

type Status = "checking" | "ok" | "degraded" | "offline";

const TEXT: Record<Status, string> = {
  checking: "Checking service…",
  ok: "All services running",
  degraded: "Some services are down",
  offline: "Can't reach the server",
};

/** A small badge on the sign-in page saying whether StockRoom's services are up. */
export function StatusPill({ load = fetchHealth }: { load?: typeof fetchHealth }) {
  const [status, setStatus] = useState<Status>("checking");

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal)
      .then((h) => setStatus(h.status === "ok" ? "ok" : "degraded"))
      .catch(() => {
        if (!controller.signal.aborted) setStatus("offline");
      });
    return () => controller.abort();
  }, [load]);

  return (
    <p className={`status-pill status-pill-${status}`} role="status">
      <span className="status-dot" aria-hidden="true" />
      {TEXT[status]}
    </p>
  );
}
