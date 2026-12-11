import { Ajv } from "ajv";
import type { CitationRecord } from "./types.js";
export interface SourceReference {
  file: string;
  fileHash: string;
  startLine: number;
  endLine: number;
}
export interface FeatureClaim {
  id: string;
  kind: "purpose" | "responsibility" | "behavior" | "constraint";
  statement: string;
  evidence: SourceReference[];
  context: SourceReference[];
  role?:
    | "entrypoint"
    | "orchestrator"
    | "policy"
    | "storage"
    | "transport"
    | "presentation"
    | "test";
  relationship?: {
    targetFeatureId: string;
    mechanism: string;
    condition: string;
  };
}
export interface FeatureContribution {
  idempotencyKey: string;
  baseSnapshotId: number;
  expectedVersion: number | null;
  change:
    | "new-feature"
    | "behavior-changed"
    | "ownership-corrected"
    | "evidence-refreshed";
  durableReason: string;
  feature: { id: string; name: string; aliases: string[] };
  claims: FeatureClaim[];
  provenance: { agent: string; sessionId: string; taskId?: string };
  learnedFrom: { featureId: string; version: number }[];
}
export type SavedClaim = Omit<FeatureClaim, "evidence" | "context"> & {
  evidence: CitationRecord[];
  context: CitationRecord[];
};
export interface FeatureRecord {
  feature: FeatureContribution["feature"];
  version: number;
  baseSnapshotId: number;
  claims: SavedClaim[];
  contribution: Omit<FeatureContribution, "feature" | "claims">;
  createdAt: string;
  contentHash: string;
}
/** A single optional observation; evidence identifies the source version actually read. */
export interface NoteContribution {
  /** Optional human-readable discovery name; the opaque note ID remains stable. */
  name?: string;
  statement: string;
  evidence: SourceReference[];
  context?: SourceReference[];
  /** Opaque token returned by retrieval; prevents overwriting a concurrent correction. */
  replaces?: string;
}
const source = {
  type: "object",
  additionalProperties: false,
  properties: {
    file: { type: "string", minLength: 1, maxLength: 512 },
    fileHash: {
      type: "string",
      pattern: "^[a-f0-9]{64}$",
      description:
        "Hash of the file version already observed, as returned by OMA or computed during source inspection.",
    },
    startLine: { type: "integer", minimum: 1, maximum: 10000000 },
    endLine: { type: "integer", minimum: 1, maximum: 10000000 },
  },
  required: ["file", "fileHash", "startLine", "endLine"],
};
export const contributionSchema = {
  type: "object" as const,
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, maxLength: 100, description: "Optional memorable name, e.g. browser/command-ordering. Omit to use the statement as its label." },
    statement: { type: "string", minLength: 1, maxLength: 1400 },
    evidence: { type: "array", items: source, minItems: 1, maxItems: 6 },
    context: {
      type: "array",
      items: source,
      maxItems: 6,
      description: "Other source inputs on which this statement depends.",
    },
    replaces: {
      type: "string",
      pattern: "^[a-z][a-z0-9-]{2,79}@[1-9][0-9]*$",
      description:
        "Use the returned updateToken only when correcting an existing note.",
    },
  },
  required: ["statement", "evidence"],
};
const ajv = new Ajv();
const validate = ajv.compile<NoteContribution>(contributionSchema);
export function validateContribution(
  value: unknown,
): asserts value is NoteContribution {
  if (!validate(value))
    throw Error("Invalid note: " + ajv.errorsText(validate.errors));
  if (!value.statement.trim()) throw Error("Empty note");
  if (value.name !== undefined && !value.name.trim()) throw Error("Empty note name");
}
