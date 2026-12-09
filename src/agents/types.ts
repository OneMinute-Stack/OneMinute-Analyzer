export type Provider = "codex" | "claude";
export type EventKind =
  | "session-start"
  | "session-end"
  | "task-start"
  | "task-completed"
  | "task-failed"
  | "task-interrupted"
  | "tool-start"
  | "tool-completed"
  | "tool-failed"
  | "unknown";
export interface Capabilities {
  profile: "codex-0.164" | "codex-native" | "codex-session-log" | "claude-legacy" | "claude-modern" | "unsupported";
  taskBoundaries: boolean;
  providerTurnIds: boolean;
  toolIds: boolean;
  verification: "runtime" | "documented" | "unsupported";
  diagnostics: string[];
  runtimeVerifiedEvents: string[];
}
export interface AgentEvent {
  schemaVersion: 1;
  id: string; // Delivery occurrence, not a fabricated provider event identifier.
  provider: Provider;
  installationId: string;
  providerVersion: string;
  sessionId: string | null;
  turnId: string | null;
  toolId: string | null;
  kind: EventKind;
  nativeEvent: string;
  source?: "codex-session-log";
  outcome: "succeeded" | "failed" | "interrupted" | "unknown";
  occurredAt: string;
  deadline: number;
  tool: string | null;
  files: { path: string; expectedAfterHash: string | null }[];
  prompt: { retained: false; present: boolean; title?: string };
  capabilities: Capabilities;
}
export type BoundaryQuality =
  "synchronized" | "observed" | "late" | "missing" | "conflicting";
export interface AgentTask {
  schemaVersion: 1;
  id: string;
  installationId: string;
  sessionId: string | null;
  turnId: string | null;
  startEventId: string;
  endEventId: string | null;
  startCursor: number;
  endCursor: number | null;
  state: "active" | "completed" | "failed" | "interrupted" | "incomplete";
  boundaryQuality: BoundaryQuality;
  goalOutcome: "unverified";
}
export interface TaskChangeAssociation {
  schemaVersion: 1;
  taskId: string;
  changeId: number;
  previousRevisionId: number | null;
  currentRevisionId: number | null;
  attribution: "unknown" | "confirmed-operation" | "ambiguous" | "conflicting";
  evidenceEventIds: string[];
  basis: string;
}
export interface Installation {
  schemaVersion: 1;
  omaSetupVersion?: string;
  id: string;
  provider: Provider;
  version: string;
  root: string;
  settingsPath: string;
  command: string;
  events: string[];
  capabilities: Capabilities;
  secret: string;
  /** Explicit local retention of a short prompt prefix only. */
  retainPromptTitle?: boolean;
}
