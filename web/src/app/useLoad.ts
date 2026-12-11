import { useCallback, useEffect, useState } from "react";
import { describeError, type Problem } from "../lib/errors";
import { useSession } from "./session";

export type LoadState<T> =
  | { kind: "loading"; previous?: T }
  | { kind: "ready"; data: T }
  | { kind: "error"; problem: Problem; previous?: T };

/**
 * Loads data for a page and keeps its state: loading (with the last data, so the page doesn't
 * jump), ready, or error with a plain description. An expired session signs the user out.
 * `retry` runs it again. `what` names the data for error titles, e.g. "the items".
 */
export function useLoad<T>(
  load: (token: string, signal: AbortSignal) => Promise<T>,
  what: string,
): { state: LoadState<T>; retry: () => void } {
  const { session, expire } = useSession();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<LoadState<T>>({ kind: "loading" });

  // A new request (other filters, or Try again): show "loading" while keeping the last data.
  // Done while rendering, as React recommends for state that follows props.
  const [requested, setRequested] = useState({ load, attempt });
  if (requested.load !== load || requested.attempt !== attempt) {
    setRequested({ load, attempt });
    setState((s) => ({ kind: "loading", previous: s.kind === "ready" ? s.data : s.previous }));
  }

  useEffect(() => {
    const controller = new AbortController();
    load(session.token, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setState({ kind: "ready", data });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const problem = describeError(err, what);
        if (problem.signedOut) {
          expire();
          return;
        }
        setState((s) => ({ kind: "error", problem, previous: s.kind === "loading" ? s.previous : undefined }));
      });
    return () => controller.abort();
  }, [load, session.token, expire, what, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { state, retry };
}
