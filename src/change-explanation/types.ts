import type { StructuredResult } from "../inference/types.js";
export interface BehaviorExplanation {
  title: string;
  summary: { text: string; citations: string[] };
  changes: {
    changeId: string;
    previousBehavior: string;
    updatedBehavior: string;
    beforeCitations: string[];
    afterCitations: string[];
    featureIds: string[];
  }[];
  consequences: {
    text: string;
    citations: string[];
    relationshipIds: string[];
    qualification: "inferred-static-consequence";
  }[];
  concerns: { text: string; citations: string[] }[];
  annotations: { targetId: string; text: string; citations: string[] }[];
  inferredFlows: {
    text: string;
    citations: string[];
    qualification: "inferred-explanation-not-runtime-topology";
  }[];
  uncertainty: string[];
}
export interface ExplanationRecord {
  version: 1;
  title: string;
  summary: { part: number; text: string; citations: string[] }[];
  key: string;
  identity: unknown;
  model: { name: string; digest: string; provider: string };
  promptVersion: string;
  schemaVersion: string;
  status: "validated" | "incomplete" | "rejected";
  semanticCorrectness: "not-proven";
  parts: {
    index: number;
    contextReceiptId: string;
    inputs: unknown;
    status: "validated" | "rejected" | "not-requested";
    explanation: BehaviorExplanation | null;
    validationErrors: string[];
    planId: string | null;
    completion: unknown;
    supplied: unknown;
    topology: unknown;
    usage: StructuredResult["usage"];
    inferenceMs: number;
  }[];
  coverage: {
    limitations: string[];
    omittedParts: number;
    net: unknown;
    attribution: unknown;
  };
  usage: {
    requests: number;
    inputTokens: number | null;
    outputTokens: number | null;
  };
  metrics: { preparationMs: number; inferenceMs: number; peakRssBytes: number };
}
