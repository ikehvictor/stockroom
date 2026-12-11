import { useEffect, useState } from "react";
import { OfflineIcon } from "../components/icons";

/** A bar across the top while the device has no connection. */
export function OfflineBanner() {
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);
  if (online) return null;
  return (
    <div className="offline-banner" role="alert">
      <OfflineIcon size={18} />
      You are offline. Changes can't be saved until the connection is back.
    </div>
  );
}
