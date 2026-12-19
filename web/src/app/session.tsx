import { createContext, useContext } from "react";
import type { Session } from "../lib/api";

export interface SessionValue {
  session: Session;
  /** Sign out because the user asked to. */
  signOut: () => void;
  /** Sign out because the API no longer accepts the token. */
  expire: () => void;
}

export const SessionContext = createContext<SessionValue | null>(null);

/** The signed-in user. Only used inside the signed-in app, where a session always exists. */
export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession is used outside the signed-in app");
  return value;
}
