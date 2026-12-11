import type { ReactNode } from "react";
import type { Problem } from "../lib/errors";
import { AlertIcon, OfflineIcon, RefreshIcon } from "./icons";

/** Title row of every page: a small eyebrow, the heading, a line of help, and actions on the right. */
export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div className="page-header-text">
        {eyebrow && <p className="eyebrow">{eyebrow}</p>}
        <h1 className="page-title">{title}</h1>
        {description && <p className="page-description">{description}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}

/** A failed load: what happened, a Try again button when it may work, and the reference to quote. */
export function ErrorState({ problem, onRetry, compact = false }: { problem: Problem; onRetry?: () => void; compact?: boolean }) {
  const offline = problem.unreachable === true;
  return (
    <div className={`state state-error${compact ? " state-compact" : ""}`} role="alert">
      <span className="state-icon" aria-hidden="true">
        {offline ? <OfflineIcon size={22} /> : <AlertIcon size={22} />}
      </span>
      <div className="state-body">
        <p className="state-title">{problem.title}</p>
        <p className="state-message">{problem.message}</p>
        {problem.reference && (
          <p className="state-reference">
            Reference: <code>{problem.reference}</code>
          </p>
        )}
      </div>
      {problem.retryable && onRetry && (
        <button type="button" className="button-secondary button-small" onClick={onRetry}>
          <RefreshIcon size={16} />
          Try again
        </button>
      )}
    </div>
  );
}

/** Nothing to show yet, with a hint and an optional next step. */
export function EmptyState({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="state state-empty">
      {icon && (
        <span className="state-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <div className="state-body">
        <p className="state-title">{title}</p>
        {children && <div className="state-message">{children}</div>}
        {action && <div className="state-action">{action}</div>}
      </div>
    </div>
  );
}

/** Grey bars in the shape of the content while it loads. */
export function Skeleton({ width = "100%", height = "1rem" }: { width?: string; height?: string }) {
  return <span className="skeleton" style={{ width, height }} aria-hidden="true" />;
}

export function StatCard({
  label,
  value,
  icon,
  hint,
  loading = false,
}: {
  label: string;
  value: ReactNode;
  icon?: ReactNode;
  hint?: ReactNode;
  loading?: boolean;
}) {
  return (
    <div className="stat-card">
      <div className="stat-card-top">
        <span className="stat-card-label">{label}</span>
        {icon && (
          <span className="stat-card-icon" aria-hidden="true">
            {icon}
          </span>
        )}
      </div>
      <div className="stat-card-value">{loading ? <Skeleton width="4.5rem" height="1.75rem" /> : value}</div>
      {hint && <div className="stat-card-hint">{hint}</div>}
    </div>
  );
}
