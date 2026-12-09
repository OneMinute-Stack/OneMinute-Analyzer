import type { LocalInferenceProvider } from "../inference/types.js";
import type { Provider, ModelSelection, Prices } from "./providers/types.js";

export interface ExplainProjectOptions {
  /** Optional installed-model tokenizer, supplied locally. No downloads or network calls. */
  tokenizer?: { id: string; count: (text: string) => number };
  /** Installed local model. No download or automatic model selection. */
  model?: string;
  provider?: LocalInferenceProvider;
  consolidationModel?: string;
  inference?: {
    providers: Provider[];
    defaultLocal: ModelSelection;
    stages?: Partial<Record<"unitAnalysis" | "consolidation", ModelSelection>>;
    prices?: Partial<Record<"unitAnalysis" | "consolidation", Prices>>;
    approvals?: Record<string, string>;
  };
  budget?: Partial<{
    requests: number;
    input: number;
    output: number;
    units: number;
    seconds: number;
    context: number;
  }>;
  /** Bounded verification uses the existing resolver, opt-in. */
  httpCandidates?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (event: { stage: string; detail?: string }) => void;
}
export interface GraphCitation {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  contentHash: string;
  fileHash: string;
  text: string;
  sourceId: string;
  basis: "implementation" | "documentation";
}
export interface ModuleNode {
  /** Explicitly distinguishes fallback structural groups from inferred product modules. */
  grouping?: "source-ownership" | "investigation-scope";
  id: string;
  parentId: string;
  childIds: string[];
  level: "major" | "minor";
  role: "primary" | "supporting" | "uncertain";
  label: string;
  description: string;
  evidenceIds: string[];
  findingIds: string[];
  files: string[];
  symbolIds: string[];
  basis: "implementation" | "documentation" | "mixed";
  uncertainty: string[];
}
export interface ModuleEdge {
  id: string;
  source: string;
  target: string;
  level: "major" | "minor";
  kind: string;
  direction: "source-to-target" | "association";
  qualification: string;
  evidenceIds: string[];
  relationshipIds: string[];
  count: number;
}
/** Source relationships survive even when semantic responsibility cannot be attributed. */
export interface GraphSourceRelationship {
  id: string;
  sourceSymbolId: string;
  targetSymbolId: string;
  kind: string;
  qualification: string;
  originalEvidence: unknown[];
  evidenceIds: string[];
  sourceNodeIds: string[];
  targetNodeIds: string[];
  edgeIds: string[];
  status: "drawn" | "internal" | "unattributed";
  reason: string;
}
export interface ProjectExplanation {
  schemaVersion: 1;
  status: "ready" | "partial" | "blocked" | "cancelled";
  application: {
    id: string;
    name: string;
    purpose: string;
    evidenceIds: string[];
    childIds: string[];
  };
  nodes: ModuleNode[];
  edges: ModuleEdge[];
  sourceRelationships?: GraphSourceRelationship[];
  evidence: GraphCitation[];
  unresolved: string[];
  findingAccounting?: {
    findingId: string;
    status: "represented" | "unresolved" | "retained-context";
    nodeIds: string[];
    evidenceIds: string[];
    reason: string;
  }[];
  contradictions?: {
    id: string;
    statement: string;
    nodeId?: string;
    disposition: "resolved" | "challenged";
    reason: string;
    evidenceIds: string[];
    findingIds: string[];
    replacement?: string;
  }[];
  coverage: {
    indexedFiles: number;
    totalUnits: number;
    analyzedUnits: number;
    suppliedCharacters: number;
    indexedCharacters: number;
    pendingUnits: { id: string; status: string; files: string[] }[];
    unrepresentedFindingIds: string[];
    omittedEvidenceIds: string[];
    runtimeVerified: false;
  };
  provenance: {
    strategy?: "direct" | "hierarchical";
    projectionVersion?: string;
    interpretationPath?: string;
    sourceSelectionPath?: string;
    projectRoot: string;
    snapshot: string;
    runDirectory: string;
    graphPlanId?: string;
    graphReservationId?: string;
    stages: Record<string, ModelSelection>;
    /** Exact records and full retained capability inventory, relative to project. */
    recordsPath: string;
    inventoryPath?: string;
    interpretation: "automated-model-interpretation";
  };
  usage: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    chargedOrReservedMicroUSD: number;
  };
}
export type {
  Provider as ExplanationProvider,
  ModelSelection as ExplanationModelSelection,
} from "./providers/types.js";
