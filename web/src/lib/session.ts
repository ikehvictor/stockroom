import type { Session } from "./api";

// Design section 7: the token lives in memory and sessionStorage (cleared when the tab closes),
// never in localStorage.
const KEY = "stockroom.session";

export function loadSession(storage: Storage = window.sessionStorage): Session | null {
  try {
    const raw = storage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Session>;
    if (typeof parsed.token !== "string" || !parsed.user || typeof parsed.user.name !== "string") return null;
    if (isExpired(parsed.token)) {
      storage.removeItem(KEY);
      return null;
    }
    return parsed as Session;
  } catch {
    return null;
  }
}

export function saveSession(session: Session, storage: Storage = window.sessionStorage): void {
  storage.setItem(KEY, JSON.stringify(session));
}

export function clearSession(storage: Storage = window.sessionStorage): void {
  storage.removeItem(KEY);
}

/** Reads the token's exp claim (not verified: the API verifies). Unreadable tokens count as expired. */
export function isExpired(token: string, nowMs: number = Date.now()): boolean {
  try {
    const payload = token.split(".")[1];
    if (!payload) return true;
    const json = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { exp?: number };
    return typeof json.exp !== "number" || json.exp * 1000 <= nowMs;
  } catch {
    return true;
  }
}
