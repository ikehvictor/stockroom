import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { ToastContext, type Tone } from "./toastContext";
import { AlertIcon, CheckIcon, CloseIcon } from "../components/icons";

interface Toast {
  id: number;
  tone: Tone;
  text: string;
}

export function ToastProvider({ children, durationMs = 6000 }: { children: ReactNode; durationMs?: number }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => setToasts((all) => all.filter((t) => t.id !== id)), []);
  const show = useCallback(
    (tone: Tone, text: string) => {
      const id = nextId.current++;
      setToasts((all) => [...all.slice(-2), { id, tone, text }]);
      setTimeout(() => dismiss(id), durationMs);
    },
    [dismiss, durationMs],
  );
  const value = useMemo(() => show, [show]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.tone}`}>
            <span className="toast-icon" aria-hidden="true">
              {t.tone === "success" ? <CheckIcon size={18} /> : <AlertIcon size={18} />}
            </span>
            <span className="toast-text">{t.text}</span>
            <button type="button" className="icon-button" onClick={() => dismiss(t.id)} aria-label="Dismiss">
              <CloseIcon size={16} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
