import { createContext, useContext } from "react";

export type Tone = "success" | "error";

export const ToastContext = createContext<(tone: Tone, text: string) => void>(() => {});

/** Short notes in the corner that close themselves, e.g. "2,890 items loaded". */
export function useToast() {
  return useContext(ToastContext);
}
