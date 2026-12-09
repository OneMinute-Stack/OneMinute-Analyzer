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
const text = (maxLength: number, minLength = 1) => ({
  type: "string",
  minLength,
  maxLength,
});
const id = { type: "string", pattern: "^[a-z][a-z0-9-]{2,79}$" };
const positive = {
  type: "integer",
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
};
const object = (
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) => ({ type: "object", properties, required, additionalProperties: false });
const array = (items: unknown, maxItems: number, minItems = 0) => ({
  type: "array",
  items,
  minItems,
  maxItems,
});
const source = object({
  file: text(512),
  fileHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
  startLine: positive,
  endLine: positive,
});
export const contributionSchema = object({
  idempotencyKey: text(160),
  baseSnapshotId: positive,
  expectedVersion: { anyOf: [positive, { type: "null" }] },
  change: {
    enum: [
      "new-feature",
      "behavior-changed",
      "ownership-corrected",
      "evidence-refreshed",
    ],
  },
  durableReason: text(500, 20),
  feature: object({ id, name: text(100), aliases: array(text(80), 12) }),
  claims: array(
    object(
      {
        id,
        kind: { enum: ["purpose", "responsibility", "behavior", "constraint"] },
        statement: text(700, 20),
        evidence: array(source, 6, 1),
        context: array(source, 6),
        role: {
          enum: [
            "entrypoint",
            "orchestrator",
            "policy",
            "storage",
            "transport",
            "presentation",
            "test",
          ],
        },
        relationship: object({
          targetFeatureId: id,
          mechanism: text(160),
          condition: text(200),
        }),
      },
      ["id", "kind", "statement", "evidence", "context"],
    ),
    12,
    1,
  ),
  provenance: object(
    { agent: text(100), sessionId: text(160), taskId: text(160) },
    ["agent", "sessionId"],
  ),
  learnedFrom: array(object({ featureId: id, version: positive }), 20),
});
const validate = new Ajv().compile<FeatureContribution>(contributionSchema);
export function validateContribution(
  value: unknown,
): asserts value is FeatureContribution {
  if (!validate(value))
    throw Error(
      "Invalid contribution: " + new Ajv().errorsText(validate.errors),
    );
  const c = value as FeatureContribution;
  if (!c.claims.some((x) => x.kind === "purpose"))
    throw Error("Durable features require a purpose claim");
  if (new Set(c.claims.map((x) => x.id)).size !== c.claims.length)
    throw Error("Duplicate claim IDs");
  if (new Set(c.claims.map((x) => x.statement.trim())).size !== c.claims.length)
    throw Error("Duplicate statements");
  for (const claim of c.claims) {
    if (claim.kind === "responsibility" && !claim.role)
      throw Error("Responsibility requires an implementation role");
    if (claim.kind !== "responsibility" && claim.role)
      throw Error("Only responsibilities have roles");
    if (claim.relationship && claim.kind !== "behavior")
      throw Error("Only behavior claims have relationships");
  }
}
