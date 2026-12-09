import ts from "typescript";
import { dependencyImpact } from "./impact.js";
import { ChangeJournal } from "../changes/store.js";
import { SnapshotReader } from "../changes/snapshots.js";
import { decodeText, exactDiff } from "../changes/diff.js";
import { extract, type Extracted, type RevisionSource } from "./extract.js";
import {
  matchNodes,
  multisetDifference,
  compareRelationships,
} from "./compare.js";
import { digest, textClassification } from "./syntax.js";
import type {
  AnalysisOptions,
  StructuralResult,
  TaskStructuralResult,
} from "./types.js";
export interface RevisionComparison {
  beforeRevisionId: number | null;
  afterRevisionId: number | null;
  beforeSnapshotId?: number;
  afterSnapshotId?: number;
}
export class StructuralIntelligence {
  readonly snapshots: SnapshotReader;
  private cache = new Map<string, Promise<Extracted>>();
  constructor(readonly journal: ChangeJournal) {
    this.snapshots = new SnapshotReader(journal);
  }
  /** Release reusable parsed context when a downstream consumer no longer needs it. */
  clearCache() { this.cache.clear(); }
  inspectSnapshot(id: number) {
    return this.snapshots.inspectSnapshot(id);
  }
  private source(id: number | null): RevisionSource | null {
    if (id === null) return null;
    const r = this.journal.revision(id),
      text = decodeText(this.journal.content(id));
    return text === null
      ? null
      : { revisionId: id, path: r.path, text, hash: r.hash };
  }
  private async extractSnapshot(
    id: number,
    side: "before" | "after",
    options: AnalysisOptions = {},
  ) {
    const snapshot = this.snapshots.inspectSnapshot(id);
    const eligible = snapshot.files.filter(
      (e) => e.status === "present" && e.revisionId !== null,
    );
    if (eligible.length > (options.maxFiles ?? 20000))
      throw Error("Historical file count limit exceeded");
    let bytes = 0;
    const size = this.journal.db.prepare(
      "SELECT b.bytes FROM revisions r JOIN blobs b ON b.hash=r.hash WHERE r.id=?",
    );
    for (const entry of eligible) {
      bytes += (size.get(entry.revisionId) as { bytes: number }).bytes;
      if (bytes > (options.maxBytes ?? 100_000_000))
        throw Error(
          "Historical source byte limit exceeded before decompression",
        );
    }
    const sources = eligible
      .map((e) => this.source(e.revisionId!))
      .filter((e): e is RevisionSource => !!e);
    return this.analyze(sources, side, options);
  }
  private analyze(
    sources: RevisionSource[],
    side: "before" | "after",
    options: AnalysisOptions,
  ) {
    options.signal?.throwIfAborted();
    const key = JSON.stringify([
      side,
      sources.map((s) => [s.path, s.revisionId, s.hash]),
      options.maxFiles,
      options.maxBytes,
    ]);
    let result = this.cache.get(key);
    if (result) return result;
    result = extract(sources, side, options);
    if (
      sources.reduce((n, s) => n + Buffer.byteLength(s.text), 0) < 16_000_000
    ) {
      this.cache.set(key, result);
      if (this.cache.size > 4)
        this.cache.delete(this.cache.keys().next().value!);
      result.catch(() => this.cache.delete(key));
    }
    return result;
  }
  async compareChange(
    changeId: number,
    options: AnalysisOptions = {},
  ): Promise<StructuralResult> {
    const change = this.journal.change(changeId);
    let observation: any;
    if (
      this.journal.db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='observation_changes'")
        .get()
    )
      observation = this.journal.db
        .prepare(
          "SELECT o.id,o.parentId FROM observation_changes c JOIN observations o ON o.id=c.observationId WHERE c.changeId=?",
        )
        .get(changeId);
    const result = await this.compareRevisions(
      {
        beforeRevisionId: change.previousRevisionId,
        afterRevisionId: change.currentRevisionId,
        beforeSnapshotId: observation?.parentId ?? undefined,
        afterSnapshotId: observation?.id,
      },
      options,
    );
    result.inputs.changeId = changeId;
    result.exactDiff = this.journal.diff(changeId);
    if (
      this.journal.db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='agent_associations'")
        .get()
    )
      result.attribution = this.journal.db
        .prepare(
          "SELECT * FROM agent_associations WHERE changeId=? ORDER BY id",
        )
        .all(changeId);
    return result;
  }
  async compareRevisions(
    input: RevisionComparison,
    options: AnalysisOptions = {},
  ): Promise<StructuralResult> {
    options.signal?.throwIfAborted();
    const before = this.source(input.beforeRevisionId),
      after = this.source(input.afterRevisionId);
    if (input.beforeRevisionId === null && input.afterRevisionId === null)
      throw Error("At least one revision is required");
    const result: StructuralResult = {
      schemaVersion: 1,
      versions: {
        parser: ts.version,
        extractor: "oma-structural-1",
        matcher: "conservative-1",
      },
      inputs: {
        ...input,
        changeId: null,
        beforeSnapshotId: input.beforeSnapshotId ?? null,
        afterSnapshotId: input.afterSnapshotId ?? null,
      },
      semanticEquivalence: "not-assessed",
      runtimeImpact: "not-verified",
      classification: "unsupported-language",
      nodes: [],
      matches: [],
      changes: [],
      edges: [],
      relationshipChanges: [],
      dependencyChanges: [],
      callChanges: [],
      declarationChanges: [],
      attribution: [],
      coverage: { status: "partial", limitations: [], diagnostics: [] },
      exactDiff: {
        previousContent: before?.text ?? null,
        currentContent: after?.text ?? null,
        hunks: exactDiff(before?.text ?? "", after?.text ?? "")?.hunks ?? [],
        diffStatus:
          (input.beforeRevisionId !== null && !before) ||
          (input.afterRevisionId !== null && !after)
            ? "binary"
            : exactDiff(before?.text ?? "", after?.text ?? "")
              ? "exact"
              : "limited",
      },
    };
    if (
      (input.beforeRevisionId !== null && !before) ||
      (input.afterRevisionId !== null && !after)
    ) {
      result.classification = "unsupported-encoding";
      result.coverage.limitations.push("Binary or non-UTF8 revision");
      return structuredClone(result);
    }
    for (const [source, side] of [
      [before, "before"],
      [after, "after"],
    ] as const)
      if (source)
        result.nodes.push({
          id: `${side}:revision:${source.revisionId}:file`,
          evidenceId: `file:${source.path}`,
          side,
          kind: "file",
          name: source.path,
          parentId: null,
          packageId: null,
          moduleId: null,
          location: {
            id: `revision:${source.revisionId}`,
            revisionId: source.revisionId,
            file: source.path,
            fileHash: source.hash,
            contentHash: source.hash,
            startOffset: 0,
            endOffset: source.text.length,
            startLine: 1,
            endLine: source.text.length
              ? source.text.slice(0, -1).split("\n").length
              : 1,
          },
          fingerprints: {
            exact: source.hash,
            syntax: "not-parsed",
            signature: "not-parsed",
            body: null,
            parameters: "not-parsed",
            generics: "not-parsed",
            modifiers: "not-parsed",
          },
        });
    const file = after?.path ?? before!.path;
    if (file.endsWith("package.json")) {
      try {
        const a = JSON.parse(before?.text ?? "{}"),
          b = JSON.parse(after?.text ?? "{}");
        for (const manifest of [a, b]) {
          if (
            !manifest ||
            typeof manifest !== "object" ||
            Array.isArray(manifest)
          )
            throw Error("Invalid manifest object");
          for (const section of [
            "dependencies",
            "devDependencies",
            "peerDependencies",
            "optionalDependencies",
          ]) {
            const entries = manifest[section];
            if (
              entries !== undefined &&
              (!entries ||
                typeof entries !== "object" ||
                Array.isArray(entries) ||
                Object.values(entries).some(
                  (value) => typeof value !== "string",
                ))
            )
              throw Error("Invalid dependency declarations");
          }
        }
        for (const section of [
          "dependencies",
          "devDependencies",
          "peerDependencies",
          "optionalDependencies",
        ])
          for (const name of [
            ...new Set([
              ...Object.keys(a[section] ?? {}),
              ...Object.keys(b[section] ?? {}),
            ]),
          ].sort()) {
            const old = a[section]?.[name] ?? null,
              next = b[section]?.[name] ?? null;
            if (old !== next)
              result.dependencyChanges.push({
                name,
                section,
                before: old,
                after: next,
              });
          }
        result.classification = "manifest";
      } catch {
        result.coverage.diagnostics.push("Invalid historical manifest");
        result.classification = "unavailable";
      }
      for (const [source, side, snapshotId] of [
        [before, "before", input.beforeSnapshotId],
        [after, "after", input.afterSnapshotId],
      ] as const) {
        if (!source) continue;
        const fileNode = result.nodes.find(
          (n) => n.side === side && n.kind === "file",
        )!;
        let data: any;
        try {
          data = JSON.parse(source.text);
        } catch {
          continue;
        }
        const graph =
          snapshotId !== undefined
            ? await this.extractSnapshot(snapshotId, side, options)
            : null;
        const manifestOwner = graph?.analysis.packages.find(
          (p) => p.manifest === source.path,
        )?.id;
        fileNode.packageId = manifestOwner ?? null;
        const sideNodes = [fileNode, ...(graph?.nodes ?? [])],
          sideEdges = [...(graph?.edges ?? [])];
        const seeds: string[] = [];
        for (const section of [
          "dependencies",
          "devDependencies",
          "peerDependencies",
          "optionalDependencies",
        ])
          for (const [name, specifier] of Object.entries(data[section] ?? {})) {
            if (typeof specifier !== "string") {
              result.coverage.diagnostics.push(
                `Invalid dependency declaration: ${section}/${name}`,
              );
              continue;
            }
            const node = {
              ...fileNode,
              id: `${side}:revision:${source.revisionId}:dependency:${section}:${name}`,
              kind: "dependency" as const,
              name: `${name}@${specifier}`,
              parentId: fileNode.id,
            };
            sideNodes.push(node);
            result.nodes.push(node);
            sideEdges.push({
              id: `${node.id}:declares`,
              side,
              kind: "manifest-dependency",
              source: fileNode.id,
              target: node.id,
              resolution: "resolved" as const,
              qualification:
                "Manifest declaration only, not installed runtime dependency",
              location: fileNode.location,
              label: name,
            });
            for (const e of graph?.edges ?? [])
              if (
                e.kind === "imports" &&
                manifestOwner !== undefined &&
                graph?.nodes.find((n) => n.id === e.source)?.packageId ===
                  manifestOwner &&
                (e.label === name || e.label?.startsWith(name + "/"))
              )
                sideEdges.push({
                  ...e,
                  id: `${e.id}:${node.id}`,
                  target: node.id,
                  resolution: "resolved",
                  kind: "uses-declared-dependency",
                  qualification:
                    "Import specifier matches manifest declaration; runtime usage not verified",
                });
            if (
              result.dependencyChanges.some(
                (c) => c.name === name && c.section === section,
              )
            )
              seeds.push(node.id);
          }
        result.edges.push(...sideEdges);
        for (const node of sideNodes)
          if (!result.nodes.some((n) => n.id === node.id))
            result.nodes.push(node);
        result.impact ??= {
          before: dependencyImpact([], [], [], "before", options),
          after: dependencyImpact([], [], [], "after", options),
        };
        result.impact[side] = dependencyImpact(
          sideNodes,
          sideEdges,
          seeds,
          side,
          options,
        );
      }
      result.relationshipChanges = result.edges
        .filter(
          (e) =>
            e.kind === "manifest-dependency" &&
            result.dependencyChanges.some((d) => d.name === e.label),
        )
        .map((e) => ({
          kind: e.side === "before" ? "removed" : "added",
          edgeId: e.id,
        }));
      result.coverage.limitations.push(
        "Manifest declarations only; installed dependency versions and runtime impact are not established",
      );
      return structuredClone(result);
    }
    if (!/\.[cm]?[jt]sx?$/.test(file)) {
      result.coverage.limitations.push(
        "Exact file diff only; language has no structural adapter",
      );
      return structuredClone(result);
    }
    const load = async (
      id: number | undefined,
      source: RevisionSource | null,
      side: "before" | "after",
    ) => {
      if (id !== undefined) {
        const snapshot = this.inspectSnapshot(id);
        if (
          !source &&
          snapshot.files.some(
            (f) =>
              f.path === (before?.path ?? after?.path) &&
              f.status === "present",
          )
        )
          throw Error("Absent revision conflicts with supplied snapshot");
        if (
          source &&
          !snapshot.files.some(
            (f) =>
              f.path === source.path &&
              f.revisionId === source.revisionId &&
              f.status === "present",
          )
        )
          throw Error("Revision does not belong to supplied snapshot");
        result.coverage.limitations.push(
          ...snapshot.coverage.excluded.map(
            (scope) => `Excluded historical scope: ${scope}`,
          ),
        );
        result.coverage.limitations.push(
          ...snapshot.coverage.unavailable.map(
            (f) => `Unavailable historical scope: ${f}`,
          ),
        );
        return this.extractSnapshot(id, side, options);
      }
      result.coverage.limitations.push(
        `${side}: historical project context unavailable; file-local analysis only`,
      );
      return this.analyze(source ? [source] : [], side, options);
    };
    const a = await load(input.beforeSnapshotId, before, "before"),
      b = await load(input.afterSnapshotId, after, "after");
    const old = a.nodes.filter((n) => n.location.file === before?.path),
      next = b.nodes.filter((n) => n.location.file === after?.path);
    // Verify a contiguous observed lineage. Matching equal content or path alone is insufficient after deletion.
    const intermediate: number[] = [];
    let lineage = !!before && !!after && before.path === after.path;
    if (lineage && before!.revisionId !== after!.revisionId) {
      let cursor: number | null = after!.revisionId;
      const seen = new Set<number>();
      let reached = false;
      while (cursor !== null && !seen.has(cursor) && seen.size < 1000) {
        if (cursor === before!.revisionId) {
          reached = true;
          break;
        }
        seen.add(cursor);
        const revision = this.journal.revision(cursor);
        const link = this.journal.db
          .prepare(
            "SELECT 1 FROM changes WHERE path=? AND currentRevisionId=? AND previousRevisionId IS ? AND type IN ('modified','renamed')",
          )
          .get(revision.path, cursor, revision.previousRevisionId);
        if (!link) break;
        if (cursor !== after!.revisionId) intermediate.push(cursor);
        cursor = revision.previousRevisionId;
      }
      lineage = reached;
    }
    if (old.length + next.length > 10000)
      throw Error("Declaration comparison limit exceeded");
    const matched = matchNodes(old, next, lineage);
    if (!lineage && before && after)
      result.coverage.limitations.push(
        "Continuous observed file lineage is not established; symbol continuity withheld",
      );
    for (const revisionId of intermediate) {
      const source = this.source(revisionId);
      if (!source) continue;
      const middle = await this.analyze([source], "before", options);
      for (const match of matched.matches.filter(
        (m) => m.status === "matched",
      )) {
        const prior = old.find((n) => n.id === match.before)!;
        if (prior.kind === "file") continue;
        const candidates = middle.nodes.filter(
          (n) => n.kind === prior.kind && n.name === prior.name,
        );
        if (
          candidates.length !== 1 ||
          candidates[0].evidenceId !== prior.evidenceId ||
          middle.diagnostics.some((d) =>
            d.startsWith("Evidence syntax diagnostic"),
          )
        ) {
          match.status = "candidate";
          match.basis =
            "Intermediate observed absence, ambiguity or invalid syntax; continuity withheld";
          matched.changes = matched.changes.filter(
            (c) => !(c.before === match.before && c.after === match.after),
          );
          matched.changes.push(
            {
              kind: "removed",
              before: match.before,
              after: null,
              facets: ["lifetime-or-coverage-gap"],
            },
            {
              kind: "added",
              before: null,
              after: match.after,
              facets: ["lifetime-or-coverage-gap"],
            },
          );
        }
      }
    }
    result.nodes = [...old, ...next];
    result.matches = matched.matches;
    result.changes = matched.changes;
    const af = before ? a.input.parse(before.path, before.text) : null,
      bf = after ? b.input.parse(after.path, after.text) : null;
    result.classification =
      af && bf
        ? textClassification(before!.text, after!.text, af, bf)
        : before
          ? "removed"
          : "added";
    result.coverage.diagnostics = [...a.diagnostics, ...b.diagnostics];
    if (
      result.coverage.diagnostics.some((d) =>
        d.startsWith("Evidence syntax diagnostic"),
      )
    ) {
      result.coverage.limitations.push(
        "Invalid syntax: declaration matching and change classification are partial",
      );
      result.matches = result.matches.map((m) => ({
        ...m,
        status: "candidate",
        basis: "Parser recovery: continuity not established",
      }));
      result.classification = "unavailable";
    }
    const relation = compareRelationships(a, b, result.matches);
    result.edges = [...a.edges, ...b.edges];
    // Include graph endpoint nodes, even when their source files were not directly modified.
    const endpoints = new Set(
      result.edges.flatMap((e) => [e.source, ...(e.target ? [e.target] : [])]),
    );
    for (const n of [...a.nodes, ...b.nodes])
      if (endpoints.has(n.id) && !result.nodes.some((x) => x.id === n.id))
        result.nodes.push(n);
    result.relationshipChanges = [
      ...relation.removed.map((e) => ({
        kind: "removed" as const,
        edgeId: e.id,
      })),
      ...relation.added.map((e) => ({ kind: "added" as const, edgeId: e.id })),
    ];
    const call = multisetDifference(
      a.calls.filter((c) => c.location.file === before?.path),
      b.calls.filter((c) => c.location.file === after?.path),
      (c) => c.hash,
    );
    result.callChanges = [
      ...call.removed.map((c) => ({
        kind: "removed" as const,
        location: c.location,
      })),
      ...call.added.map((c) => ({
        kind: "added" as const,
        location: c.location,
      })),
    ];
    const forms = multisetDifference(
      a.forms.filter((c) => c.location.file === before?.path),
      b.forms.filter((c) => c.location.file === after?.path),
      (c) => c.form + ":" + c.hash,
    );
    result.declarationChanges = [
      ...forms.removed.map((c) => ({
        kind: "removed" as const,
        form: c.form,
        location: c.location,
      })),
      ...forms.added.map((c) => ({
        kind: "added" as const,
        form: c.form,
        location: c.location,
      })),
    ];
    if (result.classification === "unavailable") {
      result.changes = [];
      result.relationshipChanges = [];
      result.callChanges = [];
      result.declarationChanges = [];
      result.coverage.limitations.push(
        "Structural deltas withheld for invalid parser input; exact file diff remains available",
      );
    }
    const meaningful = result.changes.filter(
      (c) => c.kind !== "modified" || c.facets.some((f) => f !== "exact"),
    );
    result.impact = {
      before: dependencyImpact(
        a.nodes,
        a.edges,
        meaningful.flatMap((c) => (c.before ? [c.before] : [])),
        "before",
        options,
        result.relationshipChanges
          .filter((e) => e.kind === "removed")
          .map((e) => e.edgeId),
      ),
      after: dependencyImpact(
        b.nodes,
        b.edges,
        meaningful.flatMap((c) => (c.after ? [c.after] : [])),
        "after",
        options,
        result.relationshipChanges
          .filter((e) => e.kind === "added")
          .map((e) => e.edgeId),
      ),
    };
    result.coverage.limitations.push(
      "Graph context and relationship deltas can include unchanged files; file-operation attribution does not establish authorship of context effects",
    );
    result.coverage.limitations.push(
      "Static resolution is conservative; external dependencies and runtime dispatch are not reconstructed",
    );
    result.coverage.limitations = [...new Set(result.coverage.limitations)];
    return structuredClone(result);
  }
  async analyzeTask(
    taskId: string,
    options: AnalysisOptions & {
      perspective?: "transitions" | "net" | "both";
    } = {},
  ): Promise<TaskStructuralResult> {
    options.signal?.throwIfAborted();
    const db = this.journal.db;
    if (
      !db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_tasks'").get()
    )
      throw Error("Task history unavailable");
    const captured = db.transaction(() => {
      const task = db
        .prepare("SELECT * FROM agent_tasks WHERE id=?")
        .get(taskId) as any;
      if (!task) throw Error("Unknown task");
      const associations = db
        .prepare("SELECT * FROM agent_associations WHERE taskId=? ORDER BY id")
        .all(taskId) as any[];
      const links = db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='event_snapshots'")
        .get()
        ? (db
            .prepare(
              "SELECT * FROM event_snapshots WHERE eventId=? OR eventId=?",
            )
            .all(task.startEventId, task.endEventId) as any[])
        : [];
      return { task, associations, links };
    })();
    const { task, associations, links } = captured;
    const start = links.find((l) => l.eventId === task.startEventId),
      end = links.find((l) => l.eventId === task.endEventId);
    const result: TaskStructuralResult = {
      schemaVersion: 1,
      task: { ...task, goalOutcome: "unverified" },
      associationWatermark: Math.max(0, ...associations.map((a) => a.id)),
      associations,
      transitions: [],
      net: {
        status: "unavailable",
        reason: "Reliable boundary snapshots are required",
        beforeSnapshotId: start?.observationId ?? null,
        afterSnapshotId: end?.observationId ?? null,
        comparisons: [],
        scopeChanges: [],
      },
      semanticEquivalence: "not-assessed",
      runtimeImpact: "not-verified",
      coverage: {
        status: "partial",
        limitations: [
          "Task-window changes are not necessarily agent-authored; original associations are retained",
        ],
        diagnostics: [],
      },
    };
    if (options.perspective !== "net")
      for (const id of [...new Set(associations.map((a) => a.changeId))].sort(
        (a, b) => a - b,
      )) {
        options.signal?.throwIfAborted();
        const comparison = await this.compareChange(id, options);
        comparison.attribution = associations.filter((a) => a.changeId === id);
        result.transitions.push(comparison);
      }
    if (options.perspective === "transitions") {
      result.net.reason = "Net perspective not requested";
      return result;
    }
    if (
      task.state === "active" ||
      !["synchronized","observed"].includes(task.boundaryQuality) ||
      !start ||
      !end ||
      !["synchronized","observed"].includes(start.quality) ||
      !["synchronized","observed"].includes(end.quality)
    )
      return result;
    if(task.boundaryQuality==='observed')result.coverage.limitations.push('Snapshots were captured asynchronously when native Codex session events were observed; capture timing does not guarantee an exact execution boundary.');
    const a = this.inspectSnapshot(start.observationId),
      b = this.inspectSnapshot(end.observationId);
    if (
      !a.full ||
      !b.full ||
      a.coverage.unavailable.length ||
      b.coverage.unavailable.length ||
      a.files.some((f) => f.status === "unavailable") ||
      b.files.some((f) => f.status === "unavailable")
    ) {
      result.net.reason =
        "Boundary observation is partial or includes unavailable inputs";
      return result;
    }
    const before = new Map(a.files.map((f) => [f.path, f])),
      after = new Map(b.files.map((f) => [f.path, f]));
    const contextBefore = await this.extractSnapshot(a.id, "before", options),
      contextAfter = await this.extractSnapshot(b.id, "after", options);
    for (const file of [
      ...new Set([...before.keys(), ...after.keys()]),
    ].sort()) {
      options.signal?.throwIfAborted();
      const old = before.get(file),
        next = after.get(file);
      if (old?.status === "excluded" || next?.status === "excluded") {
        if (old?.status !== next?.status)
          result.net.scopeChanges.push({
            file,
            before: old ?? null,
            after: next ?? null,
          });
        continue;
      }
      const oldId = old?.status === "present" ? old.revisionId : null,
        newId = next?.status === "present" ? next.revisionId : null;
      if (oldId === null && newId === null) continue;
      const ownerBefore = contextBefore.analysis.files.find(
          (f) => f.id === file,
        ),
        ownerAfter = contextAfter.analysis.files.find((f) => f.id === file);
      const ownership =
        ownerBefore?.moduleId !== ownerAfter?.moduleId ||
        ownerBefore?.packageId !== ownerAfter?.packageId;
      const resolveKey = (ctx: Extracted) =>
        JSON.stringify(
          ctx.edges
            .filter((e) => e.location.file === file)
            .map((e) => [
              e.kind,
              e.label,
              e.resolution,
              e.target
                ? ctx.nodes.find((n) => n.id === e.target)?.evidenceId
                : null,
            ]),
        );
      const resolution = resolveKey(contextBefore) !== resolveKey(contextAfter);
      if (oldId === newId && !ownership && !resolution) continue;
      // Content reverts have distinct revision occurrences; compare endpoints, not summed transitions.
      const comparison = await this.compareRevisions(
        {
          beforeRevisionId: oldId,
          afterRevisionId: newId,
          beforeSnapshotId: a.id,
          afterSnapshotId: b.id,
        },
        options,
      );
      comparison.attribution = associations.filter((x) => {
        const change = this.journal.change(x.changeId);
        return change.path === file || change.previousPath === file;
      });
      if (
        comparison.classification !== "unchanged" ||
        comparison.changes.length ||
        comparison.relationshipChanges.length ||
        comparison.dependencyChanges.length
      )
        result.net.comparisons.push(comparison);
    }
    result.net.status = "available";
    result.net.reason = null;
    result.coverage.limitations.push(
      "Net compares observed boundary states, not an atomic filesystem snapshot or an agent-only patch",
    );
    return result;
  }
}
