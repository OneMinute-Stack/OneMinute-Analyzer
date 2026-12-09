// Draft-07 is supported by the existing Ajv dependency. No runtime model or schema service.
const string = { type: "string" };
const integer = { type: "integer", minimum: 0 };
const nullable = (value: unknown) => ({ anyOf: [value, { type: "null" }] });
const array = (items: unknown) => ({ type: "array", items });
const object = (
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) => ({ type: "object", additionalProperties: false, properties, required });
const location = object({
  id: string,
  file: string,
  startLine: { type: "integer", minimum: 1 },
  endLine: { type: "integer", minimum: 1 },
  startOffset: integer,
  endOffset: integer,
  contentHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
  fileHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
  revisionId: { type: "integer", minimum: 1 },
});
const impact = object({
  side: { enum: ["before", "after"] },
  directlyModified: array(string),
  directlyModifiedDependencies: array(string),
  dependents: array(
    object({
      nodeId: string,
      depth: integer,
      path: array(string),
      qualification: { const: "potential-static-impact" },
    }),
  ),
  unresolvedEdgeIds: array(string),
  truncated: { type: "boolean" },
  runtimeImpact: { const: "not-verified" },
});
export const structuralResultSchema = {
  $schema: "http://json-schema.org/draft-07/schema#",
  $id: "urn:oma:structural-result:1",
  ...object(
    {
      schemaVersion: { const: 1 },
      versions: object({ parser: string, extractor: string, matcher: string }),
      inputs: object({
        beforeRevisionId: nullable(integer),
        afterRevisionId: nullable(integer),
        changeId: nullable(integer),
        beforeSnapshotId: nullable(integer),
        afterSnapshotId: nullable(integer),
      }),
      semanticEquivalence: { const: "not-assessed" },
      runtimeImpact: { const: "not-verified" },
      classification: string,
      nodes: array(
        object({
          id: string,
          evidenceId: string,
          side: { enum: ["before", "after"] },
          kind: {
            enum: [
              "file",
              "function",
              "class",
              "method",
              "constructor",
              "getter",
              "setter",
              "interface",
              "type-alias",
              "variable",
              "property",
              "dependency",
            ],
          },
          name: string,
          parentId: nullable(string),
          location,
          packageId: nullable(string),
          moduleId: nullable(string),
          fingerprints: object({
            exact: string,
            syntax: string,
            signature: string,
            body: nullable(string),
            parameters: string,
            generics: string,
            modifiers: string,
          }),
        }),
      ),
      matches: array(
        object({
          before: string,
          after: string,
          status: { enum: ["matched", "candidate", "ambiguous"] },
          basis: string,
        }),
      ),
      changes: array(
        object({
          kind: { enum: ["added", "removed", "modified"] },
          before: nullable(string),
          after: nullable(string),
          facets: array(string),
        }),
      ),
      edges: array(
        object(
          {
            id: string,
            side: { enum: ["before", "after"] },
            kind: string,
            source: string,
            target: nullable(string),
            resolution: { enum: ["resolved", "unresolved"] },
            qualification: string,
            location,
            label: string,
          },
          [
            "id",
            "side",
            "kind",
            "source",
            "target",
            "resolution",
            "qualification",
            "location",
          ],
        ),
      ),
      relationshipChanges: array(
        object({ kind: { enum: ["added", "removed"] }, edgeId: string }),
      ),
      dependencyChanges: array(
        object({
          name: string,
          section: string,
          before: nullable(string),
          after: nullable(string),
        }),
      ),
      callChanges: array(
        object({ kind: { enum: ["added", "removed"] }, location }),
      ),
      declarationChanges: array(
        object({
          kind: { enum: ["added", "removed"] },
          form: { enum: ["import", "export"] },
          location,
        }),
      ),
      exactDiff: {
        type: "object",
        required: ["previousContent", "currentContent", "hunks", "diffStatus"],
        properties: {
          previousContent: nullable(string),
          currentContent: nullable(string),
          hunks: array({ type: "object" }),
          diffStatus: { enum: ["exact", "limited", "binary"] },
        },
      },
      attribution: array({ type: "object" }),
      coverage: object({
        status: { enum: ["complete-within-scope", "partial"] },
        limitations: array(string),
        diagnostics: array(string),
      }),
      impact: object({ before: impact, after: impact }),
    },
    [
      "schemaVersion",
      "versions",
      "inputs",
      "semanticEquivalence",
      "runtimeImpact",
      "classification",
      "nodes",
      "matches",
      "changes",
      "edges",
      "relationshipChanges",
      "dependencyChanges",
      "callChanges",
      "declarationChanges",
      "exactDiff",
      "attribution",
      "coverage",
    ],
  ),
};
