// Explicitly curated fixture interpretations in the existing graph contract. No inference.
export function fixtureKnowledge(journal, nodes, specifications) {
  const evidence = [],
    features = [];
  for (const [name, label, description] of specifications) {
    const n = nodes.find(
      (n) => n.side === "before" && n.name === name && n.kind !== "file",
    );
    if (!n) continue;
    const l = n.location,
      id = "fixture-evidence-" + name;
    evidence.push({
      id,
      file: l.file,
      startLine: l.startLine,
      endLine: l.endLine,
      contentHash: l.contentHash,
      fileHash: l.fileHash,
      text: journal
        .content(l.revisionId)
        .toString("utf8")
        .slice(l.startOffset, l.endOffset),
      sourceId: n.evidenceId,
      basis: "implementation",
    });
    features.push({
      id: "fixture-feature-" + name,
      parentId: "fixture-application",
      childIds: [],
      level: "minor",
      role: "primary",
      label,
      description,
      evidenceIds: [id],
      findingIds: [],
      files: [l.file],
      symbolIds: [n.evidenceId],
      basis: "implementation",
      uncertainty: [
        "Developer-curated test interpretation; not model-generated acceptance",
      ],
    });
  }
  return {
    schemaVersion: 1,
    status: "partial",
    application: {
      id: "fixture-application",
      name: "Fixture knowledge",
      purpose: "Explicit fixture interpretations for testing validity",
      evidenceIds: [],
      childIds: features.map((f) => f.id),
    },
    nodes: features,
    edges: [],
    evidence,
    unresolved: [
      "Partial developer-curated fixture knowledge; no inference executed",
    ],
    coverage: {
      indexedFiles: 0,
      totalUnits: 0,
      analyzedUnits: 0,
      suppliedCharacters: 0,
      indexedCharacters: 0,
      pendingUnits: [],
      unrepresentedFindingIds: [],
      omittedEvidenceIds: [],
      runtimeVerified: false,
    },
    provenance: {
      projectRoot: "fixture",
      snapshot: "fixture",
      runDirectory: "",
      recordsPath: "",
      stages: {},
      interpretation: "automated-model-interpretation",
    },
    usage: {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      chargedOrReservedMicroUSD: 0,
    },
  };
}
