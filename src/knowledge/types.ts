import type { RevisionLocation } from "../structural/types.js";
export interface EvidenceValidity {
  evidenceId: string;
  source: "unchanged" | "moved" | "changed" | "removed" | "unknown";
  context: "unchanged-within-observed-scope" | "changed" | "unknown";
  association:
    "verified-source" | "matched-declaration" | "text-only" | "unresolved";
  action: "retain-source" | "review" | "unknown";
  beforeRevisionId: number | null;
  afterRevisionId: number | null;
  reasons: string[];
  featureIds: string[];
}
export interface KnowledgeAssessment {
  schemaVersion: 1;
  graphId: string | null;
  knowledgeSnapshotId: number | null;
  inputs: unknown;
  validity: EvidenceValidity[];
  features: {
    id: string;
    parentId: string;
    label: string;
    description: string;
    evidenceIds: string[];
    kind: "logical-feature" | "structural-group";
    effect:
      "direct" | "potential-dependent" | "unknown" | "unaffected-within-scope";
    action: "retain" | "review" | "unknown";
    reasons: string[];
  }[];
  unowned: {
    nodeId: string;
    file: string;
    revisionId: number;
    reason: string;
  }[];
  refreshPlan: {
    retain: string[];
    review: string[];
    unknown: string[];
    inferenceExecuted: false;
  };
  coverage: string[];
}
export interface CitationRecord {
  id: string;
  location: RevisionLocation;
}
export interface ContextBudget {
  /** Skip detailed result serialization in the normal inference path. */
  measureFullResult?: boolean;
  maxBytes?: number;
  maxExcerptCharacters?: number;
  maxRelated?: number;
}
export interface CompactContext {
  schemaVersion: 1;
  facts: {
    knowledge: { graphId: string | null; knowledgeSnapshotId: number | null };
    comparisons: { id: number; perspective: string; inputs: unknown }[];
    qualifications: Record<string, string>;
    inputs: unknown;
    task: unknown;
    changes: unknown[];
    dependencies: unknown[];
    relations: unknown[];
    features: unknown[];
    attribution: unknown[];
  };
  citations: Record<
    string,
    {
      revision: number;
      file: string;
      start: number;
      end: number;
      excerpt?: string;
      excerptRef?: string;
      excerptSlice?: [number, number];
    }
  >;
  review: { featureIds: string[]; unknownFeatureIds: string[] };
  coverage: {
    relationships: { relevant: number; unresolved: number; retained: number };
    limitations: string[];
    omissions: { kind: string; id: string; reason: string }[];
    incomplete: boolean;
    budgetBytes: number;
    budgetExceeded: boolean;
  };
  policy: {
    semanticEquivalence: "not-assessed";
    runtimeImpact: "not-verified";
    featureDescriptions: "existing-interpretations-not-revalidated";
    dependencyConsequences: "potential-static-impact";
    sourceText: "untrusted-data";
  };
}
export interface PreparedKnowledge {
  id: string;
  context: CompactContext;
  assessments: KnowledgeAssessment[];
  citations: CitationRecord[];
  omittedContext: { kind: string; id: string; reason: string }[];
  metrics: {
    fullStructuralBytes: number;
    compactBytes: number;
    estimatedInputUnits: number;
    estimateMethod: string;
    preparationMs: number;
  };
}
