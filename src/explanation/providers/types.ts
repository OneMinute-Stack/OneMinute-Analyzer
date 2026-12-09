import type {
  LocalInferenceProvider,
  StructuredRequest,
  StructuredResult,
} from "../../inference/types.js";

export type Stage = "unitAnalysis" | "consolidation";
export type Usage = StructuredResult["usage"] & {
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  uncachedInputTokens?: number;
  cacheWrite30mTokens?: number;
  cacheWrite12hTokens?: number;
  reasoningTokens?: number; // Already included in outputTokens, never billed twice.
};
export interface Provider extends Pick<
  LocalInferenceProvider,
  "getModelLimits"
> {
  id: string;
  location: "local" | "cloud";
  billingMode?: "chatgpt-plan" | "native-subscription";
  implementationVersion: string;
  settings: Record<string, unknown>; // Non-secret settings actually bound by the transport.
  enforcesTokenLimits: boolean;
  generate(
    request: StructuredRequest,
  ): Promise<StructuredResult & { usage: Usage }>;
}
export interface ModelSelection {
  providerId: string;
  model: string;
  revision: string;
}
export interface Prices {
  // Integer micro-USD per million tokens. Supplied explicitly; never looked up over the network.
  input: number;
  cachedInput: number;
  cacheWrite30m: number;
  cacheWrite12h: number;
  output: number;
  source: string;
  validUntil: string;
}
export interface PrepareInput {
  stage: Stage;
  messages: StructuredRequest["messages"];
  schema: StructuredRequest["schema"];
  evidenceIds: string[];
  findingIds: string[];
  promptVersion: string;
  schemaVersion: string;
  maxOutputTokens: number;
  prices?: Prices;
}
export interface Evidence {
  sourceId: string;
  file: string;
  startLine: number;
  endLine: number;
  text: string;
}
export interface Finding {
  scopeId: string;
  kind: "operation" | "responsibility" | "capability" | "challenge";
  text: string;
  evidenceIds: string[];
  supports: string[];
  challenges: { findingId: string; reason: string }[];
  unknowns: string[];
}
export interface Plan extends PrepareInput {
  tokenEstimate?: import("../../inference/tokens.js").TokenEstimate;
  selection: ModelSelection;
  provider: Omit<Provider, "generate" | "getModelLimits">;
  maxInputTokens: number;
  maximumMicroUSD: number;
}
export interface Stored<T> {
  id: string;
  recordVersion: 1;
  kind: string;
  data: T;
}
export interface Approval {
  decision: "approve";
  /** Explicit consent to plan/credit usage without an enforceable output-token cap. */
  chatgptPlanConsent?: boolean;
  approvedBy: string;
  planIds: string[];
  allowanceMicroUSD: number;
  maxRequests: number;
  expiresAt: string;
}
export interface Reservation {
  planId: string;
  approvalId?: string;
  reservedMicroUSD: number;
  startedAt: string;
}
export interface Completion {
  reservationId: string;
  planId: string;
  status: "completed" | "failed";
  result?: StructuredResult & { usage: Usage };
  error?:
    | "provider-failure"
    | "cancelled"
    | "timeout"
    | "invalid-response"
    | "limit-violation";
  providerError?: import('./error.js').ProviderFailure;
  chargedMicroUSD: number;
  costKnown: boolean;
  accountingViolation: boolean;
}
