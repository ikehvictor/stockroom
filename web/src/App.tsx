import { useCallback, useMemo, useState, type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { AppLayout } from "./app/AppLayout";
import { ImportJobProvider } from "./app/importJob";
import { SessionContext, useSession } from "./app/session";
import { useToast } from "./app/toastContext";
import { ToastProvider } from "./app/toasts";
import type { Session } from "./lib/api";
import { formatCount } from "./lib/format";
import { clearSession, loadSession, saveSession } from "./lib/session";
import { ImportPage } from "./pages/ImportPage";
import { ItemsPage } from "./pages/ItemsPage";
import { LoginPage } from "./pages/LoginPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { OverviewPage } from "./pages/OverviewPage";
import { ReservationsPage } from "./pages/ReservationsPage";
import { ReceivingPage } from "./pages/ReceivingPage";
import { StockPage } from "./pages/StockPage";
import { TransfersPage } from "./pages/TransfersPage";
import { CountsPage } from "./pages/CountsPage";
import { RegradesPage } from "./pages/RegradesPage";

function AdminOnly({ children }: { children: ReactNode }) {
  const { session } = useSession();
  return session.user.role === "ADMINISTRATOR" ? children : <NotFoundPage forbidden />;
}

/** The signed-in app: item file loads that outlive a page, notifications, layout and pages. */
function SignedInApp() {
  const { session, expire } = useSession();
  const toast = useToast();
  const onFinished = useCallback(
    (outcome: { ok: true; result: { saved: { itemsCreated: number } } } | { ok: false; message: string }) => {
      if (!outcome.ok) toast("error", "The item file could not be loaded. Open Load item file for details.");
      else if (outcome.result.saved.itemsCreated > 0)
        toast("success", `Item file loaded: ${formatCount(outcome.result.saved.itemsCreated)} new items.`);
      else toast("success", "Item file checked: nothing new to save.");
    },
    [toast],
  );
  return (
    <ImportJobProvider token={session.token} onSessionExpired={expire} onFinished={onFinished}>
      <AppLayout>
        <Routes>
          <Route path="/" element={<OverviewPage />} />
          <Route path="/items" element={<ItemsPage />} />
          <Route path="/stock" element={<StockPage />} />
          <Route path="/receiving" element={<ReceivingPage />} />
          <Route path="/reservations" element={<ReservationsPage />} />
          <Route path="/transfers" element={<TransfersPage />} />
          <Route path="/counts" element={<CountsPage />} />
          <Route path="/regrades" element={<RegradesPage />} />
          <Route
            path="/import"
            element={
              <AdminOnly>
                <ImportPage />
              </AdminOnly>
            }
          />
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </AppLayout>
    </ImportJobProvider>
  );
}

export default function App() {
  const [session, setSession] = useState<Session | null>(() => loadSession());
  const [notice, setNotice] = useState<string | null>(null);

  const signIn = useCallback((s: Session) => {
    saveSession(s);
    setNotice(null);
    setSession(s);
  }, []);

  const signOut = useCallback(() => {
    clearSession();
    setSession(null);
  }, []);

  const expire = useCallback(() => {
    clearSession();
    setSession(null);
    setNotice("Your session ended. Sign in again.");
  }, []);

  const value = useMemo(() => (session ? { session, signOut, expire } : null), [session, signOut, expire]);

  return (
    <BrowserRouter>
      {value ? (
        <SessionContext.Provider value={value}>
          <ToastProvider>
            <SignedInApp />
          </ToastProvider>
        </SessionContext.Provider>
      ) : (
        <LoginPage notice={notice} onSignedIn={signIn} />
      )}
    </BrowserRouter>
  );
}
