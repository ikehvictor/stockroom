import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";

function jwt(): string {
  const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, "");
  return `${b64({ alg: "HS256" })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

const FACETS = {
  total: 2,
  inactive: 0,
  categories: [{ id: "c1", name: "Steel", items: 2 }],
  brands: [{ id: "b1", name: "Brand A", items: 2 }],
  units: [{ code: "KG", items: 2 }],
};
const ITEMS = {
  items: [{ id: "i", code: "ITM-00001", name: "TMT Bar 12mm", category: "Steel", brand: "Brand A", sizeGrade: null, baseUnit: "KG", active: true }],
  total: 1,
  limit: 50,
  offset: 0,
};

function signedInAs(role: string, name = "Test Admin") {
  sessionStorage.setItem(
    "stockroom.session",
    JSON.stringify({ token: jwt(), user: { id: "u", companyId: "c", name, login: "x", role, siteIds: [] } }),
  );
}

function api(overrides: Record<string, () => Response | Promise<Response>> = {}) {
  const fetchMock = vi.fn(async (url: string) => {
    for (const [part, answer] of Object.entries(overrides)) if (url.includes(part)) return answer();
    if (url.endsWith("/api/v1/health")) return json(200, { status: "ok", database: "up", redis: "up", time: "" });
    if (url.includes("/api/v1/items/facets")) return json(200, FACETS);
    if (url.includes("/api/v1/items")) return json(200, ITEMS);
    return json(404, { error: "not_found", message: "Nothing here", requestId: "r-404" });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("App", () => {
  beforeEach(() => {
    sessionStorage.clear();
    window.history.pushState({}, "", "/");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("signs in to the overview, moves between pages, and signs out", async () => {
    api({
      "/api/v1/auth/login": () =>
        json(200, {
          token: jwt(),
          user: { id: "u", companyId: "c", name: "Test Admin", login: "test-admin", role: "ADMINISTRATOR", siteIds: [] },
        }),
    });
    render(<App />);
    fireEvent.change(screen.getByLabelText("Login"), { target: { value: "test-admin" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "pw" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("heading", { level: 1, name: /, Test$/ })).toBeInTheDocument();
    expect(await screen.findByText("Items by group")).toBeInTheDocument();
    expect(sessionStorage.getItem("stockroom.session")).toContain("Test Admin");

    const nav = screen.getByRole("navigation", { name: "Main" });
    fireEvent.click(within(nav).getByRole("link", { name: "Items" }));
    expect(await screen.findByText("TMT Bar 12mm")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/items");
    expect(within(nav).getByRole("link", { name: "Items" })).toHaveAttribute("aria-current", "page");

    fireEvent.click(within(nav).getByRole("link", { name: "Load item file" }));
    expect(screen.getByRole("heading", { level: 1, name: "Load item file" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(sessionStorage.getItem("stockroom.session")).toBeNull();
  });

  it("hides the upload page from anyone but an Administrator", async () => {
    signedInAs("VIEWER", "Test Viewer");
    api();
    window.history.pushState({}, "", "/import");
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Not available for your role" })).toBeInTheDocument();
    expect(within(screen.getByRole("navigation", { name: "Main" })).queryByText("Load item file")).toBeNull();
  });

  it("shows a page-not-found screen for an unknown address", async () => {
    signedInAs("ADMINISTRATOR");
    api();
    window.history.pushState({}, "", "/no-such-page");
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
  });

  it("signs out with a notice when the API no longer accepts the session", async () => {
    signedInAs("ADMINISTRATOR");
    api({ "/api/v1/items/facets": () => json(401, { error: "unauthorized", message: "Sign in", requestId: "r1" }) });
    render(<App />);
    expect(await screen.findByText("Your session ended. Sign in again.")).toBeInTheDocument();
    expect(sessionStorage.getItem("stockroom.session")).toBeNull();
  });

  it("shows a server failure with its reference, and recovers on Try again", async () => {
    signedInAs("ADMINISTRATOR");
    let fail = true;
    api({
      "/api/v1/items/facets": () =>
        fail ? json(500, { error: "internal_error", message: "x", requestId: "ref-123" }) : json(200, FACETS),
    });
    render(<App />);
    expect(await screen.findByText("Couldn't load the overview")).toBeInTheDocument();
    expect(screen.getByText("ref-123")).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Items by group")).toBeInTheDocument();
  });

  it("keeps a running load when moving to another page, and tells the user when it ends", async () => {
    signedInAs("ADMINISTRATOR");
    let finish: (r: Response) => void = () => {};
    api({ "/api/v1/imports/item-file": () => new Promise<Response>((resolve) => (finish = resolve)) });
    window.history.pushState({}, "", "/import");
    render(<App />);
    fireEvent.change(await screen.findByLabelText("Item file"), {
      target: { files: [new File([new Uint8Array(10)], "items.xlsx")] },
    });
    fireEvent.click(screen.getByRole("button", { name: "Load items" }));
    fireEvent.click(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Items" }));
    expect(await screen.findByText("TMT Bar 12mm")).toBeInTheDocument();

    finish(
      json(200, {
        fileSha256: "a".repeat(64),
        summary: { rows: 1, loaded: 1, corrected: 0, skipped: 0, items: 1, quantitiesLoaded: 0, quantitiesHeld: 0 },
        saved: {
          itemsCreated: 1,
          itemsAlreadyThere: 0,
          categoriesCreated: 1,
          brandsCreated: 1,
          suppliersCreated: 0,
          unitsCreated: 0,
          conversionsSaved: 0,
          conversionsSkipped: [],
          openingStock: "held",
        },
        report: `/api/v1/imports/item-file/${"a".repeat(64)}/report`,
      }),
    );
    expect(await screen.findByText("Item file loaded: 1 new items.")).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Load item file" }));
    expect(await screen.findByRole("heading", { name: "Items loaded" })).toBeInTheDocument();
  });
  it("filters items by search, group and page, keeping the filters in the address", async () => {
    signedInAs("ADMINISTRATOR");
    const fetchMock = api({
      "/api/v1/items?": () => json(200, { ...ITEMS, total: 120 }),
    });
    window.history.pushState({}, "", "/items");
    render(<App />);
    expect(await screen.findByText("TMT Bar 12mm")).toBeInTheDocument();

    fireEvent.change(await screen.findByRole("combobox", { name: "Group" }), { target: { value: "c1" } });
    await screen.findByRole("button", { name: /Clear/ });
    expect(window.location.search).toContain("group=c1");
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("categoryId=c1"))).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText(/Page 2 of 3/);
    expect(window.location.search).toContain("page=2");
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("offset=50"))).toBe(true);

    fireEvent.change(screen.getByLabelText("Search items"), { target: { value: "tmt" } });
    await waitFor(() => expect(window.location.search).toContain("q=tmt"));
    expect(window.location.search).not.toContain("page=");

    fireEvent.click(screen.getByRole("button", { name: /Clear/ }));
    await waitFor(() => expect(window.location.search).toBe(""));
  });

  it("does not put a cleared search back when the sidebar link resets the page", async () => {
    signedInAs("ADMINISTRATOR");
    api();
    window.history.pushState({}, "", "/items?q=tmt");
    render(<App />);
    expect(await screen.findByLabelText("Search items")).toHaveValue("tmt");
    fireEvent.click(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Items" }));
    await waitFor(() => expect(screen.getByLabelText("Search items")).toHaveValue(""));
    await new Promise((r) => setTimeout(r, 400));
    expect(window.location.search).toBe("");
  });

  it("drops an unknown group and moves a page past the end back to the last page", async () => {
    signedInAs("ADMINISTRATOR");
    api({
      "/api/v1/items?": () => json(200, { items: [], total: 120, limit: 50, offset: 0 }),
    });
    window.history.pushState({}, "", "/items?page=9");
    const first = render(<App />);
    await waitFor(() => expect(window.location.search).toBe("?page=3"));
    first.unmount();

    window.history.pushState({}, "", "/items?group=gone");
    render(<App />);
    await waitFor(() => expect(window.location.search).toBe(""));
  });

  it("keeps focus inside the phone menu drawer while it is open", async () => {
    signedInAs("ADMINISTRATOR");
    api();
    render(<App />);
    await screen.findByText("Items by group");
    const menu = screen.getByRole("button", { name: "Open menu" });
    const pageArea = document.querySelector(".layout-main")!;

    fireEvent.click(menu);
    const drawer = screen.getByRole("dialog", { name: "Main menu" });
    expect(drawer).toHaveAttribute("aria-modal", "true");
    expect(pageArea).toHaveAttribute("inert");
    expect(document.querySelector(".skip-link")).toHaveAttribute("inert");
    expect(within(drawer).getByRole("link", { name: "Overview" })).toHaveFocus();

    // Tab from the last control wraps to the menu (close) button, and Shift+Tab wraps back.
    const signOut = within(drawer).getByRole("button", { name: "Sign out" });
    signOut.focus();
    fireEvent.keyDown(signOut, { key: "Tab" });
    expect(screen.getByRole("button", { name: "Close menu" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
    expect(signOut).toHaveFocus();

    // Focus that somehow lands behind the drawer is pulled back in on the next Tab.
    (document.querySelector("#main") as HTMLElement).focus();
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(screen.getByRole("button", { name: "Close menu" })).toHaveFocus();

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(pageArea).not.toHaveAttribute("inert");
    expect(screen.getByRole("button", { name: "Open menu" })).toHaveFocus();
  });

  it("frees the page when a link in the drawer opens another page", async () => {
    signedInAs("ADMINISTRATOR");
    api();
    render(<App />);
    await screen.findByText("Items by group");
    fireEvent.click(screen.getByRole("button", { name: "Open menu" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("link", { name: "Items" }));
    expect(await screen.findByText("TMT Bar 12mm")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector(".layout-main")).not.toHaveAttribute("inert");
    expect(document.querySelector("#main")).toHaveFocus();
  });
});
