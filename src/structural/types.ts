import type { EvidenceLocation, SymbolKind } from "../evidence-types.js";
import type { ChangeDiff } from "../changes/types.js";
export interface RevisionLocation extends EvidenceLocation {
  revisionId: number;
}
export interface StructuralNode {
  id: string;
  evidenceId: string;
  side: "before" | "after";
  kind: SymbolKind | "file" | "dependency";
  name: string;
  parentId: string | null;
  location: RevisionLocation;
  packageId: string | null;
  moduleId: string | null;
  fingerprints: {
    exact: string;
    syntax: string;
    signature: string;
    body: string | null;
    parameters: string;
    generics: string;
    modifiers: string;
  };
}
export interface StructuralMatch {
  before: string;
  after: string;
  status: "matched" | "candidate" | "ambiguous";
  basis: string;
}
export interface StructuralChange {
  kind: "added" | "removed" | "modified";
  before: string | null;
  after: string | null;
  facets: string[];
}
export interface StructuralEdge {
  id: string;
  side: "before" | "after";
  kind: string;
  source: string;
  target: string | null;
  resolution: "resolved" | "unresolved";
  qualification: string;
  location: RevisionLocation;
  label?: string;
}
export interface Coverage {
  status: "complete-within-scope" | "partial";
  limitations: string[];
  diagnostics: string[];
}
export interface StructuralResult {
  schemaVersion: 1;
  versions: { parser: string; extractor: string; matcher: string };
  inputs: {
    beforeRevisionId: number | null;
    afterRevisionId: number | null;
    changeId: number | null;
    beforeSnapshotId: number | null;
    afterSnapshotId: number | null;
  };
  semanticEquivalence: "not-assessed";
  runtimeImpact: "not-verified";
  classification: string;
  nodes: StructuralNode[];
  matches: StructuralMatch[];
  changes: StructuralChange[];
  edges: StructuralEdge[];
  relationshipChanges: { kind: "added" | "removed"; edgeId: string }[];
  dependencyChanges: {
    name: string;
    section: string;
    before: string | null;
    after: string | null;
  }[];
  callChanges: { kind: "added" | "removed"; location: RevisionLocation }[];
  declarationChanges: {
    kind: "added" | "removed";
    form: "import" | "export";
    location: RevisionLocation;
  }[];
  exactDiff:
    | ChangeDiff
    | {
        previousContent: string | null;
        currentContent: string | null;
        hunks: unknown[];
        diffStatus: string;
      };
  attribution: unknown[];
  coverage: Coverage;
  impact?: {
    before: import("./impact.js").ImpactResult;
    after: import("./impact.js").ImpactResult;
  };
}
export interface AnalysisOptions {
  signal?: AbortSignal;
  maxFiles?: number;
  maxBytes?: number;
  maxImpactNodes?: number;
  maxImpactDepth?: number;
}

export interface TaskStructuralResult {
  schemaVersion: 1;
  task: unknown;
  associationWatermark: number;
  associations: unknown[];
  transitions: StructuralResult[];
  net: {
    status: "available" | "unavailable";
    reason: string | null;
    beforeSnapshotId: number | null;
    afterSnapshotId: number | null;
    comparisons: StructuralResult[];
    scopeChanges: unknown[];
  };
  semanticEquivalence: "not-assessed";
  runtimeImpact: "not-verified";
  coverage: Coverage;
}
