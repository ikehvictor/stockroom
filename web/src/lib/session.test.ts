import { beforeEach, describe, expect, it } from "vitest";
import type { Session } from "./api";
import { clearSession, isExpired, loadSession, saveSession } from "./session";

function token(expSecondsFromNow: number): string {
  const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${b64({ alg: "HS256" })}.${b64({ exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })}.sig`;
}

const session = (t: string): Session => ({
  token: t,
  user: { id: "u", companyId: "c", name: "N", login: "l", role: "VIEWER", siteIds: [],sites: [] },
});

describe("session storage", () => {
  beforeEach(() => sessionStorage.clear());

  it("keeps a valid session for the tab", () => {
    saveSession(session(token(3600)));
    expect(loadSession()?.user.name).toBe("N");
    clearSession();
    expect(loadSession()).toBeNull();
  });

  it("drops an expired or unreadable token", () => {
    saveSession(session(token(-10)));
    expect(loadSession()).toBeNull();
    expect(isExpired("not-a-jwt")).toBe(true);
    sessionStorage.setItem("stockroom.session", "{bad json");
    expect(loadSession()).toBeNull();
  });

  it("never uses localStorage", () => {
    localStorage.clear();
    saveSession(session(token(3600)));
    expect(localStorage.length).toBe(0);
  });
});
