import { useEffect, useId, useRef, useState, type DragEvent, type RefObject } from "react";
import { useImportJob, type ImportJobState } from "../app/importJobContext";
import { ApiError, fetchReport as apiFetchReport, type ItemFileLoadResult } from "../lib/api";
import { formatCount as n } from "../lib/format";
import { AlertIcon, CheckIcon, DownloadIcon, FileIcon, UploadIcon } from "./icons";

/** Matches the API's limit (api/src/modules/loader/routes.ts). */
const MAX_BYTES = 10 * 1024 * 1024;

function sizeLabel(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Why a chosen file can't be sent, or null when it can. */
function checkFile(file: File): string | null {
  if (!file.name.toLowerCase().endsWith(".xlsx")) return "Choose the item file saved as an Excel workbook (.xlsx).";
  if (file.size === 0) return "That file is empty.";
  if (file.size > MAX_BYTES) return `That file is ${sizeLabel(file.size)}. The limit is 10 MB.`;
  return null;
}

function announcementFor(state: ImportJobState, file: File | null, fileError: string | null): string {
  if (state.kind === "loading") return "Loading items. This can take a minute.";
  if (state.kind === "done") {
    return state.result.saved.itemsCreated > 0
      ? `Items loaded: ${n(state.result.saved.itemsCreated)} new items.`
      : "Already loaded: nothing new to save.";
  }
  if (state.kind === "error") return state.message;
  if (fileError) return fileError;
  return file ? `${file.name} chosen.` : "";
}

const STEPS = ["Choose file", "Load", "Review"] as const;

function Steps({ current, failed }: { current: number; failed: boolean }) {
  return (
    <ol className="steps" aria-label="Steps">
      {STEPS.map((label, i) => {
        const status = i < current ? "done" : i === current ? (failed ? "failed" : "current") : "todo";
        return (
          <li key={label} className={`step step-${status}`} aria-current={i === current ? "step" : undefined}>
            <span className="step-dot" aria-hidden="true">
              {status === "done" ? <CheckIcon size={14} /> : status === "failed" ? <AlertIcon size={14} /> : i + 1}
            </span>
            <span className="step-label">{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Choose the client's item file and load it. The load itself runs in ImportJobProvider, so it
 * carries on (and its result stays) if the user opens another page meanwhile.
 */
export function ItemFileUpload({
  token,
  onSessionExpired,
  fetchReport = apiFetchReport,
}: {
  token: string;
  onSessionExpired: () => void;
  fetchReport?: typeof apiFetchReport;
}) {
  const { state, start, reset } = useImportJob();
  const inputId = useId();
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const resultHeadingRef = useRef<HTMLHeadingElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const loading = state.kind === "loading";

  // When a load finishes while this screen is open, move focus to the outcome (the Load
  // button was disabled, so focus was lost). Not when the screen opens on an old result.
  const seenKind = useRef(state.kind);
  useEffect(() => {
    if (seenKind.current === state.kind) return;
    seenKind.current = state.kind;
    if (state.kind === "done") resultHeadingRef.current?.focus();
    if (state.kind === "error") errorRef.current?.focus();
  }, [state.kind]);

  function choose(next: File | undefined) {
    if (!next || loading) return;
    setFile(next);
    setFileError(checkFile(next));
    setReportError(null);
    reset();
  }

  function onDrop(e: DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    setDragging(false);
    choose(e.dataTransfer.files[0]);
  }

  function load() {
    if (!file || fileError || loading) return;
    setReportError(null);
    start(file);
  }

  async function downloadReport(result: ItemFileLoadResult) {
    if (downloading) return;
    setDownloading(true);
    setReportError(null);
    try {
      const blob = await fetchReport(token, result.report);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `item-file-report-${result.fileSha256.slice(0, 12)}.csv`;
      document.body.append(a);
      a.click();
      a.remove();
      // Some browsers still read the file after click() returns, so free it a little later.
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSessionExpired();
        return;
      }
      setReportError("The report could not be downloaded. Try again.");
    } finally {
      setDownloading(false);
    }
  }

  const step = state.kind === "done" ? 2 : state.kind === "loading" || state.kind === "error" ? 1 : 0;
  // A result from an earlier visit still names its own file.
  const shownFile = file ?? (state.kind === "loading" || state.kind === "done" ? { name: state.fileName, size: 0 } : null);

  return (
    <section aria-label="Load the item file" className="panel upload-panel">
      <Steps current={step} failed={state.kind === "error"} />

      <label
        htmlFor={inputId}
        className={`dropzone${dragging ? " dropzone-active" : ""}${loading ? " dropzone-disabled" : ""}${
          shownFile && !fileError ? " dropzone-has-file" : ""
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          if (!loading) setDragging(true);
        }}
        onDragLeave={(e) => {
          // Moving over the icon or text inside the area is not leaving it.
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={onDrop}
      >
        <span className="dropzone-icon" aria-hidden="true">
          {shownFile ? <FileIcon size={26} /> : <UploadIcon size={26} />}
        </span>
        {shownFile ? (
          <span className="dropzone-file" id={`${inputId}-chosen`}>
            <strong>{shownFile.name}</strong>
            {shownFile.size > 0 && <span className="muted"> · {sizeLabel(shownFile.size)}</span>}
          </span>
        ) : (
          <span>
            <strong>Choose the item file</strong> <span className="muted">or drop it here</span>
          </span>
        )}
        <span className="dropzone-hint">
          {shownFile && !loading ? "Choose another file to replace it · " : ""}Excel workbook (.xlsx), up to 10 MB
        </span>
        <input
          id={inputId}
          className="visually-hidden"
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          disabled={loading}
          aria-label="Item file"
          aria-describedby={[shownFile && `${inputId}-chosen`, fileError && `${inputId}-error`].filter(Boolean).join(" ") || undefined}
          onChange={(e) => {
            choose(e.target.files?.[0]);
            // Let the same file be chosen again after a load.
            e.target.value = "";
          }}
        />
      </label>
      {fileError && (
        <p id={`${inputId}-error`} className="form-error">
          {fileError}
        </p>
      )}

      <div className="upload-actions">
        <button type="button" className="button-primary button-inline" onClick={load} disabled={!file || !!fileError || loading}>
          {loading ? <span className="spinner" aria-hidden="true" /> : <UploadIcon size={18} />}
          {loading ? "Loading items…" : "Load items"}
        </button>
        {loading && <p className="status-line">This can take a minute for the full file. You can open other pages meanwhile.</p>}
      </div>
      {loading && <div className="progress" aria-hidden="true" />}

      {state.kind === "error" && (
        <div className="callout callout-error" ref={errorRef} tabIndex={-1}>
          <AlertIcon size={20} />
          <div>
            <p className="form-error upload-error">{state.message}</p>
            {state.reference && (
              <p className="state-reference">
                Reference: <code>{state.reference}</code>
              </p>
            )}
          </div>
        </div>
      )}

      {state.kind === "done" && (
        <LoadResult
          result={state.result}
          fileName={state.fileName}
          onDownload={() => void downloadReport(state.result)}
          downloading={downloading}
          reportError={reportError}
          headingRef={resultHeadingRef}
        />
      )}

      <p className="visually-hidden" role="status">
        {announcementFor(state, file, fileError)}
      </p>
    </section>
  );
}

function LoadResult({
  result,
  fileName,
  onDownload,
  downloading,
  reportError,
  headingRef,
}: {
  result: ItemFileLoadResult;
  fileName: string;
  onDownload: () => void;
  downloading: boolean;
  reportError: string | null;
  headingRef: RefObject<HTMLHeadingElement>;
}) {
  const { summary, saved } = result;
  const reload = saved.itemsCreated === 0 && saved.itemsAlreadyThere > 0;
  return (
    <div className="load-result">
      <div className={`callout ${reload ? "callout-info" : "callout-success"}`}>
        <CheckIcon size={20} />
        <div>
          <h3 ref={headingRef} tabIndex={-1}>
            {reload ? "Already loaded: nothing new to save" : "Items loaded"}
          </h3>
          <p className="muted load-file">{fileName}</p>
        </div>
      </div>
      <dl className="stats">
        <div className="stat">
          <dt>Rows read</dt>
          <dd>{n(summary.rows)}</dd>
        </div>
        <div className="stat stat-strong">
          <dt>New items</dt>
          <dd>{n(saved.itemsCreated)}</dd>
        </div>
        <div className="stat">
          <dt>Already there</dt>
          <dd>{n(saved.itemsAlreadyThere)}</dd>
        </div>
        <div className="stat">
          <dt>Rows corrected</dt>
          <dd>{n(summary.corrected)}</dd>
        </div>
        <div className="stat">
          <dt>Rows skipped</dt>
          <dd>{n(summary.skipped)}</dd>
        </div>
      </dl>
      <ul className="load-details">
        <li>
          New groups {n(saved.categoriesCreated)}, brands {n(saved.brandsCreated)}, suppliers{" "}
          {n(saved.suppliersCreated)}, second units {n(saved.conversionsSaved)}.
        </li>
        <li>
          Opening stock is not loaded yet: {n(summary.quantitiesLoaded)} site quantities are ready and wait for
          the marked yard file; {n(summary.quantitiesHeld)} more are held for the client to confirm.
        </li>
      </ul>
      {saved.conversionsSkipped.length > 0 && (
        <details className="load-skipped">
          <summary>{n(saved.conversionsSkipped.length)} second units not saved</summary>
          <ul>
            {saved.conversionsSkipped.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </details>
      )}
      <button type="button" className="button-secondary" onClick={onDownload} disabled={downloading}>
        <DownloadIcon size={18} />
        {downloading ? "Downloading…" : "Download row report (CSV)"}
      </button>
      {reportError && (
        <p className="form-error" role="alert">
          {reportError}
        </p>
      )}
    </div>
  );
}
