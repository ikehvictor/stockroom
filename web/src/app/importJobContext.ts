import { createContext, useContext } from "react";
import type { ItemFileLoadResult } from "../lib/api";

export type ImportJobState =
  | { kind: "idle" }
  | { kind: "loading"; fileName: string }
  | { kind: "done"; result: ItemFileLoadResult; fileName: string }
  | { kind: "error"; message: string; reference?: string };

export interface ImportJob {
  state: ImportJobState;
  start: (file: File) => void;
  /** Forget the last result, e.g. when a new file is chosen. */
  reset: () => void;
}

export const ImportJobContext = createContext<ImportJob | null>(null);

export function useImportJob(): ImportJob {
  const job = useContext(ImportJobContext);
  if (!job) throw new Error("useImportJob is used outside ImportJobProvider");
  return job;
}
