import { useEffect, useRef, useState, type ReactNode } from "react";
import { NavLink, useLocation } from "react-router-dom";
import { CloseIcon, ItemsIcon, MenuIcon, OverviewIcon, SignOutIcon, UploadIcon, LayersIcon } from "../components/icons";
import { Wordmark } from "../components/Logo";
import type { UserRole } from "../lib/api";
import { ROLE_LABELS } from "../lib/roles";
import { ErrorBoundary } from "./ErrorBoundary";
import { OfflineBanner } from "./OfflineBanner";
import { useSession } from "./session";

interface NavEntry {
  to: string;
  label: string;
  icon: ReactNode;
  end?: boolean;
  adminOnly?: boolean;
  /** Only these roles see the entry; the API enforces the same rules. */
  roles?: UserRole[];
}

const STOCK_MOVERS: UserRole[] = ["ADMINISTRATOR", "YARD_SUPERVISOR", "SHOWROOM_MANAGER"];

const NAV: Array<{ heading: string; entries: NavEntry[] }> = [
  {
    heading: "Stock",
    entries: [
      { to: "/", label: "Overview", icon: <OverviewIcon />, end: true },
      { to: "/items", label: "Items", icon: <ItemsIcon /> },
      { to: "/stock", label: "Stock on hand", icon: <LayersIcon /> },
      {
        to: "/receiving",
        label: "Receiving",
        icon: <LayersIcon />,
        roles: ["ADMINISTRATOR", "PURCHASE", "YARD_SUPERVISOR", "SHOWROOM_MANAGER"],
      },
      { to: "/reservations", label: "Reservations", icon: <LayersIcon />, roles: STOCK_MOVERS },
      { to: "/transfers", label: "Transfers", icon: <LayersIcon />, roles: STOCK_MOVERS },
      {
        to: "/counts",
        label: "Stock counts",
        icon: <LayersIcon />,
        roles: ["ADMINISTRATOR", "YARD_SUPERVISOR", "SHOWROOM_MANAGER", "SHOWROOM_STAFF"],
      },
      {
        to: "/regrades",
        label: "Regrades",
        icon: <LayersIcon />,
        roles: ["ADMINISTRATOR", "YARD_SUPERVISOR", "SHOWROOM_MANAGER", "VIEWER"],
      },
    ],
  },
  {
    heading: "Administration",
    entries: [{ to: "/import", label: "Load item file", icon: <UploadIcon />, adminOnly: true }],
  },
];

/** The width at which the sidebar becomes a drawer; matches the 860px breakpoint in index.css. */
const DRAWER_QUERY = "(max-width: 860px)";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : "")).toUpperCase() || "?";
}

/** The signed-in frame: sidebar navigation (a drawer on phones), offline notice, and the page. */
export function AppLayout({ children }: { children: ReactNode }) {
  const { session, signOut } = useSession();
  const location = useLocation();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const layoutMainRef = useRef<HTMLDivElement>(null);
  const skipLinkRef = useRef<HTMLAnchorElement>(null);
  const isAdmin = session.user.role === "ADMINISTRATOR";

  // A new page: close the drawer and move focus to the page, as a full page load would
  // (not on the first page, where focus starts at the top anyway).
  const [shownPath, setShownPath] = useState(location.pathname);
  if (shownPath !== location.pathname) {
    setShownPath(location.pathname);
    setDrawerOpen(false);
  }
  const firstPage = useRef(true);
  useEffect(() => {
    if (firstPage.current) {
      firstPage.current = false;
      return;
    }
    mainRef.current?.focus({ preventScroll: true });
  }, [location.pathname]);

  // While the drawer is open it acts as a modal: the page behind it can't be reached
  // (inert hides it from Tab and screen readers), focus moves to the first link,
  // Tab cycles between the menu button and the drawer, and Escape closes it.
  useEffect(() => {
    if (!drawerOpen) return;
    const behind = [layoutMainRef.current, skipLinkRef.current];
    for (const el of behind) el?.setAttribute("inert", "");

    const focusables = () => [
      ...(menuButtonRef.current ? [menuButtonRef.current] : []),
      ...Array.from(sidebarRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []),
    ];
    focusables()[1]?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDrawerOpen(false);
        menuButtonRef.current?.focus();
        return;
      }
      if (e.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const inside = active !== null && items.includes(active);
      if (e.shiftKey && (active === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      for (const el of behind) el?.removeAttribute("inert");
    };
  }, [drawerOpen]);

  // Widening the window past the phone layout turns the drawer back into a sidebar: close it,
  // so the page isn't left unreachable behind a drawer that is no longer shown as one.
  useEffect(() => {
    if (!drawerOpen || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(DRAWER_QUERY);
    const onChange = () => {
      if (!query.matches) setDrawerOpen(false);
    };
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, [drawerOpen]);

  const sections = NAV.map((s) => ({ ...s, entries: s.entries.filter((e) => (!e.adminOnly || isAdmin) && (!e.roles || e.roles.includes(session.user.role))) })).filter(
    (s) => s.entries.length > 0,
  );

  return (
    <div className={`layout${drawerOpen ? " layout-drawer-open" : ""}`}>
      <a ref={skipLinkRef} className="skip-link" href="#main">
        Skip to content
      </a>

      <header className="mobile-bar">
        <button
          ref={menuButtonRef}
          type="button"
          className="icon-button"
          aria-label={drawerOpen ? "Close menu" : "Open menu"}
          aria-expanded={drawerOpen}
          aria-controls="sidebar"
          onClick={() => setDrawerOpen((open) => !open)}
        >
          {drawerOpen ? <CloseIcon /> : <MenuIcon />}
        </button>
        <Wordmark />
        <span className="avatar avatar-small" aria-hidden="true">
          {initials(session.user.name)}
        </span>
      </header>

      <div className="scrim" aria-hidden="true" onClick={() => setDrawerOpen(false)} />

      <aside
        ref={sidebarRef}
        id="sidebar"
        className="sidebar"
        aria-label="Main menu"
        role={drawerOpen ? "dialog" : undefined}
        aria-modal={drawerOpen ? true : undefined}
      >
        <div className="sidebar-brand">
          <Wordmark />
          <span className="sidebar-client">Kovai Build Mart</span>
        </div>
        <nav className="sidebar-nav" aria-label="Main">
          {sections.map((section) => (
            <div key={section.heading} className="nav-section">
              <p className="nav-heading">{section.heading}</p>
              <ul>
                {section.entries.map((entry) => (
                  <li key={entry.to}>
                    <NavLink to={entry.to} end={entry.end} className="nav-link">
                      {entry.icon}
                      <span>{entry.label}</span>
                    </NavLink>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
        <div className="sidebar-user">
          <span className="avatar" aria-hidden="true">
            {initials(session.user.name)}
          </span>
          <span className="sidebar-user-text">
            <span className="sidebar-user-name">{session.user.name}</span>
            <span className="sidebar-user-role">{ROLE_LABELS[session.user.role] ?? session.user.role}</span>
          </span>
          <button type="button" className="icon-button sidebar-signout" onClick={signOut} aria-label="Sign out" title="Sign out">
            <SignOutIcon />
          </button>
        </div>
      </aside>

      <div ref={layoutMainRef} className="layout-main">
        <OfflineBanner />
        <main id="main" ref={mainRef} tabIndex={-1} className="page">
          <ErrorBoundary resetKey={location.pathname}>{children}</ErrorBoundary>
        </main>
      </div>
    </div>
  );
}
