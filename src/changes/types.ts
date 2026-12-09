export type ChangeType = "created" | "modified" | "deleted" | "renamed";
export type ObservationReason =
  "startup" | "manual" | "filesystem" | "periodic" | "recovery";
export interface Revision {
  id: number;
  path: string;
  hash: string;
  previousRevisionId: number | null;
  observedAt: string;
}
export interface Change {
  id: number;
  path: string;
  previousPath: string | null;
  type: ChangeType;
  previousRevisionId: number | null;
  currentRevisionId: number | null;
  observedAt: string;
  reason: ObservationReason;
  attribution: "unknown";
  renameBasis: "same-identity-and-content" | null;
}
/** Each token includes its original terminator. Coordinates are one-based;
 * a zero-count side denotes an insertion point, including EOF. */
export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  removed: string[];
  added: string[];
}
export interface ChangeDiff extends Change {
  previousContent: string | null;
  currentContent: string | null;
  addedLines: number | null;
  removedLines: number | null;
  hunks: DiffHunk[];
  diffStatus: "exact" | "binary" | "limited";
  algorithm: "jsdiff-8.0.4-exact-line-tokens-v1";
}
export interface ScanResult {
  observationId: number;
  baselineCreated: boolean;
  changes: Change[];
  warnings: string[];
  files: number;
  captured: number;
  durationMs: number;
}
export interface EventAdapter {
  start(
    root: string,
    onHint: (relativePath?: string) => void,
    onError: (error: Error) => void,
  ): Promise<void>;
  close(): Promise<void>;
}
export interface TrackingOptions {
  /** Local disk only. Defaults to <root>/.oneminute/changes.sqlite. */
  databasePath?: string;
  maxFileBytes?: number;
  settleMs?: number;
  /** Optional full reconciliation interval. Disabled by default; 0 also disables. */
  reconcileMs?: number;
  adapter?: EventAdapter;
  onChanges?: (changes: Change[]) => void;
  onWarning?: (message: string) => void;
}
