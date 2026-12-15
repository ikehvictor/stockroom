import { ApiError } from "./api";

export interface Problem {
  /** Short heading, e.g. "Can't reach StockRoom". */
  title: string;
  /** What happened and what to do, in plain words. */
  message: string;
  /** Whether trying again might work. */
  retryable: boolean;
  /** The server's reference for this request, to quote when reporting it. */
  reference?: string;
  /** The session is no longer accepted; the app signs the user out. */
  signedOut: boolean;
  /** The server could not be reached at all (offline, or it did not answer). */
  unreachable?: boolean;
}

/**
 * Turns any error into words for a person. `what` names the thing that failed,
 * e.g. "the items", so the title reads "Couldn't load the items".
 */
export function describeError(err: unknown, what = "this"): Problem {
  const base = { reference: err instanceof ApiError ? err.requestId : undefined, signedOut: false };
  if (!(err instanceof ApiError)) {
    return {
      ...base,
      title: `Couldn't load ${what}`,
      message: "Something unexpected went wrong in the app. Reload the page and try again.",
      retryable: true,
    };
  }
  if (err.status === 0) {
    return {
      ...base,
      unreachable: true,
      title: err.code === "timeout" ? "The server is taking too long" : "Can't reach StockRoom",
      message:
        err.code === "timeout"
          ? "It may be starting up. Wait a moment and try again."
          : "Check your internet connection, then try again.",
      retryable: true,
    };
  }
  if (err.status === 401) {
    return { ...base, title: "Your session ended", message: "Sign in again to continue.", retryable: false, signedOut: true };
  }
  if (err.status === 403) {
    return {
      ...base,
      title: "Not allowed",
      message: "Your role does not allow this. Ask an Administrator if you need it.",
      retryable: false,
    };
  }
  if (err.status === 404) {
    return { ...base, title: "Not found", message: "It may have been moved or removed.", retryable: false };
  }
  if (err.status === 429) {
    return { ...base, title: "Too many tries", message: "Wait a few minutes, then try again.", retryable: true };
  }
  if (err.status === 503) {
    return {
      ...base,
      title: "StockRoom is busy or starting up",
      message: "Try again in a minute.",
      retryable: true,
    };
  }
  if (err.status >= 500) {
    return {
      ...base,
      title: `Couldn't load ${what}`,
      message: "Something went wrong on the server. Try again; if it keeps happening, report the reference below.",
      retryable: true,
    };
  }
  // Other 4xx: the API's own message explains it.
  return { ...base, title: `Couldn't load ${what}`, message: err.message, retryable: false };
}
