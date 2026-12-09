import { createHash } from "node:crypto";
import type { ProjectExplanation } from "../explanation/types.js";
import type { StructuralResult, StructuralNode } from "../structural/types.js";
import { ChangeJournal } from "../changes/store.js";
import { SnapshotReader } from "../changes/snapshots.js";
import type { EvidenceValidity, KnowledgeAssessment } from "./types.js";
export const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function assessKnowledge(
  journal: ChangeJournal,
  graph: ProjectExplanation | null,
  result: StructuralResult,
  knowledgeSnapshotId?: number,
): KnowledgeAssessment {
  const coverage = [
    ...result.coverage.limitations,
    ...result.coverage.diagnostics,
  ];
  const assessment: KnowledgeAssessment = {
    schemaVersion: 1,
    knowledgeSnapshotId: knowledgeSnapshotId ?? null,
    graphId: graph ? hash(JSON.stringify(graph)) : null,
    inputs: result.inputs,
    validity: [],
    features: [],
    unowned: [],
    refreshPlan: {
      retain: [],
      review: [],
      unknown: [],
      inferenceExecuted: false,
    },
    coverage,
  };
  if (!graph)
    coverage.push(
      "Existing project knowledge unavailable; feature ownership is unknown",
    );
  if (graph?.status !== "ready")
    coverage.push("Existing knowledge is incomplete or unavailable");
  if (graph) coverage.push(...graph.unresolved);
  const snapshot = new SnapshotReader(journal);
  const before = result.inputs.beforeSnapshotId
    ? snapshot.inspectSnapshot(result.inputs.beforeSnapshotId)
    : null;
  const after = result.inputs.afterSnapshotId
    ? snapshot.inspectSnapshot(result.inputs.afterSnapshotId)
    : null;
  const anchor = knowledgeSnapshotId
    ? snapshot.inspectSnapshot(knowledgeSnapshotId)
    : null;
  const at = (side: "before" | "after", file: string) => {
    const snap = side === "before" ? before : after;
    if (snap)
      return (
        snap.files.find((f) => f.path === file) ?? {
          path: file,
          revisionId: null,
          status: "deleted" as const,
        }
      );
    const id =
      side === "before"
        ? result.inputs.beforeRevisionId
        : result.inputs.afterRevisionId;
    if (id !== null && journal.revision(id).path === file)
      return { path: file, revisionId: id, status: "present" as const };
    return null;
  };
  const texts = new Map<number, string>();
  const text = (id: number) => {
    let value = texts.get(id);
    if (value === undefined) {
      value = journal.content(id).toString("utf8");
      texts.set(id, value);
    }
    return value;
  };
  const nodes = (side: "before" | "after", file: string) =>
    result.nodes.filter(
      (n) => n.side === side && n.location.file === file && n.kind !== "file",
    );
  const affected = new Set(
    [
      ...(result.impact?.before.dependents ?? []),
      ...(result.impact?.after.dependents ?? []),
    ].map((x) => x.nodeId),
  );
  const direct = new Set(
    result.changes
      .filter((c) => c.facets.some((f) => f !== "exact"))
      .flatMap((c) => [c.before, c.after])
      .filter((x): x is string => !!x),
  );
  const edges = result.relationshipChanges
    .map((c) => result.edges.find((e) => e.id === c.edgeId))
    .filter((e) => !!e);
  for (const e of graph?.evidence ?? []) {
    const old = at("before", e.file);
    let next = at("after", e.file);
    const rename =
      result.inputs.changeId === null
        ? null
        : journal.change(result.inputs.changeId);
    const observedMove =
      next?.status === "deleted" &&
      rename?.type === "renamed" &&
      rename.renameBasis === "same-identity-and-content" &&
      rename.previousPath === e.file &&
      rename.previousRevisionId === result.inputs.beforeRevisionId &&
      rename.currentRevisionId === result.inputs.afterRevisionId;
    if (observedMove) next = at("after", rename.path);
    const movedTargets = result.matches
      .filter(
        (m) =>
          m.status === "matched" &&
          result.nodes.some(
            (n) =>
              n.id === m.before &&
              n.location.file === e.file &&
              n.location.fileHash === e.fileHash &&
              (n.evidenceId === e.sourceId ||
                n.location.contentHash === e.contentHash),
          ),
      )
      .map((m) => result.nodes.find((n) => n.id === m.after))
      .filter((n): n is StructuralNode => !!n);
    const movedPaths = [...new Set(movedTargets.map((n) => n.location.file))];
    if (
      next?.status === "deleted" &&
      movedPaths.length === 1 &&
      movedPaths[0] !== e.file
    )
      next = at("after", movedPaths[0]);
    const row: EvidenceValidity = {
      evidenceId: e.id,
      source: "unknown",
      context: "unknown",
      association: "unresolved",
      action: "unknown",
      beforeRevisionId: old?.revisionId ?? null,
      afterRevisionId: next?.revisionId ?? null,
      reasons: [],
      featureIds: graph!.nodes
        .filter((f) => f.evidenceIds.includes(e.id))
        .map((f) => f.id),
    };
    const valid = !!e.text && hash(e.text) === e.contentHash;
    let support: StructuralNode[] = [];
    if (!valid)
      row.reasons.push(
        "Original citation text/hash unavailable or inconsistent",
      );
    else if (
      !next ||
      next.status === "excluded" ||
      next.status === "unavailable"
    )
      row.reasons.push("Target source scope or availability is insufficient");
    else if (next.status === "deleted") {
      // Absence proves removal only when a captured old source validates the citation.
      if (
        old?.status === "present" &&
        old.revisionId &&
        journal.revision(old.revisionId).hash === e.fileHash
      ) {
        row.source = "removed";
        row.association = "verified-source";
      } else
        row.reasons.push(
          "Missing target cannot establish original declaration removal",
        );
    } else if (next.revisionId) {
      const content = text(next.revisionId),
        first = content.indexOf(e.text),
        unique = first >= 0 && content.indexOf(e.text, first + 1) < 0;
      const oldNodes = nodes("before", e.file).filter(
        (n) =>
          n.evidenceId === e.sourceId ||
          n.location.contentHash === e.contentHash,
      );
      const provenOld = oldNodes.filter(
        (n) => n.location.fileHash === e.fileHash,
      );
      const links = result.matches.filter(
        (m) =>
          m.status === "matched" && provenOld.some((n) => n.id === m.before),
      );
      support = result.nodes.filter((n) => links.some((m) => m.after === n.id));
      if (journal.revision(next.revisionId).hash === e.fileHash && first >= 0) {
        row.source = next.path === e.file ? "unchanged" : "moved";
        row.association =
          next.path === e.file || observedMove
            ? "verified-source"
            : "matched-declaration";
        if (next.path !== e.file)
          row.reasons.push(
            "Source moved through qualified journal evidence; symbol continuity is not asserted",
          );
      } else if (support.length === 1) {
        row.source = unique
          ? content.slice(0, first).split("\n").length === e.startLine
            ? "unchanged"
            : "moved"
          : "changed";
        row.association = "matched-declaration";
      } else if (unique) {
        row.source =
          content.slice(0, first).split("\n").length === e.startLine
            ? "unchanged"
            : "moved";
        row.association = "text-only";
        row.reasons.push(
          "Unique excerpt locates source text but does not prove declaration continuity",
        );
      } else if (
        provenOld.some((n) =>
          result.changes.some((c) => c.kind === "removed" && c.before === n.id),
        )
      ) {
        row.source = "removed";
        row.association = "matched-declaration";
      } else if (
        old?.revisionId &&
        journal.revision(old.revisionId).hash === e.fileHash
      ) {
        row.source = "changed";
        row.association = "verified-source";
        row.reasons.push(
          "Supporting range changed; declaration continuity unresolved",
        );
      } else
        row.reasons.push(
          "Cannot confidently reassociate original evidence to target implementation",
        );
      if (!support.length)
        support = nodes("after", e.file).filter(
          (n) =>
            n.evidenceId === e.sourceId && n.location.fileHash === e.fileHash,
        );
    }
    const citedNodes = [
      ...support,
      ...nodes("before", e.file).filter(
        (n) =>
          n.evidenceId === e.sourceId && n.location.fileHash === e.fileHash,
      ),
    ];
    if (
      citedNodes.some((n) => affected.has(n.id)) ||
      edges.some((edge) => edge!.location.file === e.file)
    ) {
      row.context = "changed";
      row.reasons.push(
        "Changed dependency context or potential static dependency impact",
      );
    } else if (
      anchor &&
      anchor.id === before?.id &&
      anchor.files.some(
        (f) =>
          f.path === e.file &&
          f.status === "present" &&
          f.revisionId &&
          journal.revision(f.revisionId).hash === e.fileHash,
      ) &&
      after
    ) {
      row.context = "unchanged-within-observed-scope";
      row.reasons.push(
        "No changed captured relationship found; external and unresolved behavior remain unverified",
      );
    } else
      row.reasons.push(
        "Original semantic resolution context is not bound to the comparison baseline",
      );
    if (citedNodes.some((n) => direct.has(n.id)))
      row.reasons.push("Directly modified supporting declaration");
    row.action =
      row.source === "changed" ||
      row.source === "removed" ||
      row.context === "changed"
        ? "review"
        : row.source === "unknown" || row.association === "text-only"
          ? "unknown"
          : "retain-source";
    assessment.validity.push(row);
  }
  for (const f of graph?.nodes ?? []) {
    const rows = assessment.validity.filter((v) =>
      f.evidenceIds.includes(v.evidenceId),
    );
    const missing = f.evidenceIds.some(
      (id) => !rows.some((r) => r.evidenceId === id),
    );
    const directChange = rows.some(
      (v) =>
        ["changed", "removed"].includes(v.source) ||
        v.reasons.includes("Directly modified supporting declaration"),
    );
    const dependent = rows.some((v) => v.context === "changed");
    const unknown =
      missing ||
      !rows.length ||
      rows.some((v) => v.action === "unknown" || v.context === "unknown");
    const action =
      directChange || dependent ? "review" : unknown ? "unknown" : "retain";
    assessment.features.push({
      id: f.id,
      parentId: f.parentId,
      label: f.label,
      description: f.description,
      evidenceIds: f.evidenceIds,
      kind: f.grouping ? "structural-group" : "logical-feature",
      effect: directChange
        ? "direct"
        : dependent
          ? "potential-dependent"
          : unknown
            ? "unknown"
            : "unaffected-within-scope",
      action,
      reasons: [
        ...new Set(rows.flatMap((r) => r.reasons)),
        ...(missing ? ["Missing cited evidence"] : []),
      ],
    });
    assessment.refreshPlan[action].push(f.id);
  }
  // Existing hierarchy is evidence for review routing, not a new inferred dependency.
  for (const feature of assessment.features.filter(
    (f) => f.action === "review",
  )) {
    const seen = new Set<string>([feature.id]);
    let parent = assessment.features.find((f) => f.id === feature.parentId);
    while (parent && !seen.has(parent.id)) {
      seen.add(parent.id);
      if (parent.action !== "review") {
        parent.action = "review";
        parent.effect = "potential-dependent";
        parent.reasons.push(
          "Existing child feature requires review: " + feature.id,
        );
      }
      parent = assessment.features.find((f) => f.id === parent!.parentId);
    }
  }
  assessment.refreshPlan = {
    retain: [],
    review: [],
    unknown: [],
    inferenceExecuted: false,
  };
  for (const f of assessment.features)
    assessment.refreshPlan[f.action].push(f.id);
  for (const c of result.changes) {
    const n = result.nodes.find((n) => n.id === (c.after ?? c.before));
    if (!n || n.kind === "file") continue;
    const owned = assessment.validity.some(
      (v) =>
        v.featureIds.length &&
        (v.association === "matched-declaration" ||
          v.association === "verified-source") &&
        graph!.evidence.some(
          (e) =>
            e.id === v.evidenceId &&
            (result.nodes.some(
              (o) =>
                o.id === n.id &&
                o.side === "before" &&
                o.evidenceId === e.sourceId &&
                o.location.fileHash === e.fileHash,
            ) ||
              result.matches.some(
                (m) =>
                  m.status === "matched" &&
                  m.after === n.id &&
                  result.nodes.some(
                    (o) =>
                      o.id === m.before &&
                      o.evidenceId === e.sourceId &&
                      o.location.fileHash === e.fileHash,
                  ),
              )),
        ),
    );
    if (!owned)
      assessment.unowned.push({
        nodeId: n.id,
        file: n.location.file,
        revisionId: n.location.revisionId,
        reason: "No verified existing semantic ownership for this occurrence",
      });
  }
  return assessment;
}
