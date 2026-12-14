import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertIcon, RefreshIcon } from "../components/icons";

/**
 * Catches a crash while drawing a page, so one broken screen shows a way out instead of a
 * blank page. `resetKey` (the page address) clears the error when the user goes elsewhere.
 */
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[web] a screen failed to draw", error, info.componentStack);
  }

  componentDidUpdate(previous: { resetKey?: string }) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="state state-error state-page" role="alert">
        <span className="state-icon" aria-hidden="true">
          <AlertIcon size={22} />
        </span>
        <div className="state-body">
          <p className="state-title">This screen ran into a problem</p>
          <p className="state-message">Nothing was changed. Reload the page; if it happens again, tell the team what you were doing.</p>
        </div>
        <button type="button" className="button-secondary button-small" onClick={() => window.location.reload()}>
          <RefreshIcon size={16} />
          Reload
        </button>
      </div>
    );
  }
}
