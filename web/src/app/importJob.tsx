import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ImportJobContext, type ImportJobState } from "./importJobContext";
import { ApiError, uploadItemFile as apiUploadItemFile, type ItemFileLoadResult } from "../lib/api";

function messageFor(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 403) return "Only an Administrator can load the item file.";
    if (err.status === 413) return "That file is too large. The limit is 10 MB.";
    if (err.status === 400) return "That file is not an Excel workbook (.xlsx).";
    if (err.status === 422) return err.message;
    if (err.code === "timeout") return "The load is taking longer than expected. Check the item list in a few minutes; loading again is safe.";
    if (err.status >= 500) return "The server could not load the file just now. Try again in a few minutes; loading it twice is safe.";
  }
  return "The file could not be loaded. Check your connection and try again; loading it twice is safe.";
}

/**
 * Holds the item file load for the whole signed-in app, so it keeps running and its result
 * stays when the user opens another page. `onFinished` runs when a load ends (for a toast).
 */
export function ImportJobProvider({
  token,
  onSessionExpired,
  onFinished,
  uploadItemFile = apiUploadItemFile,
  children,
}: {
  token: string;
  onSessionExpired: () => void;
  onFinished?: (outcome: { ok: true; result: ItemFileLoadResult } | { ok: false; message: string }) => void;
  uploadItemFile?: typeof apiUploadItemFile;
  children: ReactNode;
}) {
  const [state, setState] = useState<ImportJobState>({ kind: "idle" });
  const controllerRef = useRef<AbortController | null>(null);
  const loadingRef = useRef(false);

  // Stop a running load when the signed-in app closes (sign out).
  useEffect(() => () => controllerRef.current?.abort(), []);

  const start = useCallback(
    (file: File) => {
      if (loadingRef.current) return;
      loadingRef.current = true;
      const controller = new AbortController();
      controllerRef.current = controller;
      setState({ kind: "loading", fileName: file.name });
      uploadItemFile(token, file, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          setState({ kind: "done", result, fileName: file.name });
          onFinished?.({ ok: true, result });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          if (err instanceof ApiError && err.status === 401) {
            onSessionExpired();
            return;
          }
          const message = messageFor(err);
          setState({ kind: "error", message, reference: err instanceof ApiError ? err.requestId : undefined });
          onFinished?.({ ok: false, message });
        })
        .finally(() => {
          loadingRef.current = false;
        });
    },
    [token, uploadItemFile, onSessionExpired, onFinished],
  );

  const reset = useCallback(() => {
    if (!loadingRef.current) setState({ kind: "idle" });
  }, []);

  const value = useMemo(() => ({ state, start, reset }), [state, start, reset]);
  return <ImportJobContext.Provider value={value}>{children}</ImportJobContext.Provider>;
}
