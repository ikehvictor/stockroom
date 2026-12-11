import { LoginForm } from "../components/LoginForm";
import { Wordmark } from "../components/Logo";
import { StatusPill } from "../components/StatusPill";
import type { Session } from "../lib/api";

export function LoginPage({ notice, onSignedIn }: { notice: string | null; onSignedIn: (s: Session) => void }) {
  return (
      <div className="login-page">
        <aside className="login-brand" aria-label="About StockRoom">
          <div className="login-brand-inner">
            <Wordmark />
            <div className="login-pitch">
              <p className="eyebrow">Kovai Build Mart</p>
              <p className="login-headline">Stock you can trust, from yard to showroom.</p>
              <ul className="login-points">
                <li>Every change is recorded with who made it and when.</li>
                <li>Steel by kilogram or bar, tiles by box or square metre.</li>
                <li>Good stock, seconds and scrap are always kept apart.</li>
              </ul>
            </div>
            <svg className="login-stack" viewBox="0 0 240 120" aria-hidden="true">
              <rect x="0" y="96" width="240" height="18" rx="3" />
              <rect x="18" y="74" width="204" height="18" rx="3" />
              <rect x="40" y="52" width="160" height="18" rx="3" />
              <rect x="66" y="30" width="108" height="18" rx="3" />
              <rect x="94" y="8" width="52" height="18" rx="3" />
            </svg>
          </div>
        </aside>
        <main className="login-main">
          <div className="login-panel">
            <div className="login-mobile-brand">
              <Wordmark />
              <p className="eyebrow login-mobile-client">Kovai Build Mart</p>
            </div>
            <h1 className="login-title">Sign in</h1>
            <p className="login-subtitle">Use the login your administrator gave you.</p>
            {notice && (
              <p className="notice" role="status">
                {notice}
              </p>
            )}
            <LoginForm onSignedIn={onSignedIn} />
            <p className="login-help">Forgot your password? Ask your administrator.</p>
            <StatusPill />
          </div>
        </main>
      </div>
    );
}
