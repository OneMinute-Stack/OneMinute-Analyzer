import ts from "typescript";
import { SourceSnapshot } from "../source-snapshot.js";
import { analyzeSnapshot } from "../analyzer.js";
import { buildSnapshotEvidence } from "../evidence.js";
import type {
  RevisionLocation,
  StructuralNode,
  StructuralEdge,
  AnalysisOptions,
} from "./types.js";
import { digest, fingerprints, syntaxHash } from "./syntax.js";
export interface RevisionSource {
  revisionId: number;
  path: string;
  text: string;
  hash: string;
}
export async function extract(
  sources: RevisionSource[],
  side: "before" | "after",
  options: AnalysisOptions = {},
) {
  options.signal?.throwIfAborted();
  if (
    sources.length > (options.maxFiles ?? 20000) ||
    sources.reduce((s, f) => s + Buffer.byteLength(f.text), 0) >
      (options.maxBytes ?? 100_000_000)
  )
    throw Error("Historical analysis resource limit exceeded");
  const input = new SourceSnapshot(
    new Map(sources.map((s) => [s.path, s.text])),
  );
  const evidence = await buildSnapshotEvidence(input),
    analysis = await analyzeSnapshot(input);
  const nodes: StructuralNode[] = [],
    edges: StructuralEdge[] = [];
  const refs = new Map(sources.map((s) => [s.path, s]));
  const occurrences = new Map<string, string>();
  const forms: {
    form: "import" | "export";
    hash: string;
    location: RevisionLocation;
  }[] = [];
  const calls: { hash: string; location: RevisionLocation }[] = [];
  const location = (e: any): RevisionLocation => ({
    id: e.id,
    file: e.file,
    startLine: e.startLine,
    endLine: e.endLine,
    startOffset: e.startOffset,
    endOffset: e.endOffset,
    contentHash: e.contentHash,
    fileHash: e.fileHash,
    revisionId: refs.get(e.file)!.revisionId,
  });
  for (const e of [...evidence.index.files, ...evidence.index.symbols])
    occurrences.set(
      e.id,
      `${side}:revision:${refs.get(e.file)!.revisionId}:${e.id}`,
    );
  const syntaxNodes = new Map<string, ts.Node>();
  for (const f of analysis.files) {
    const source = input.parse(f.id, refs.get(f.id)!.text);
    const loc = (n: ts.Node): RevisionLocation => {
      const start = n.getStart(source),
        end = n.end;
      return {
        id: `range:${digest(f.id + ":" + start + ":" + end)}`,
        revisionId: refs.get(f.id)!.revisionId,
        file: f.id,
        fileHash: refs.get(f.id)!.hash,
        contentHash: digest(source.text.slice(start, end)),
        startOffset: start,
        endOffset: end,
        startLine: source.getLineAndCharacterOfPosition(start).line + 1,
        endLine:
          source.getLineAndCharacterOfPosition(Math.max(start, end - 1)).line +
          1,
      };
    };
    const walk = (n: ts.Node) => {
      syntaxNodes.set(
        `${f.id}:${ts.isSourceFile(n) ? 0 : n.getStart(source)}:${n.end}`,
        n,
      );
      if (ts.isCallExpression(n) || ts.isNewExpression(n))
        calls.push({ hash: syntaxHash(n, source), location: loc(n) });
      if (ts.isImportDeclaration(n) || ts.isImportEqualsDeclaration(n))
        forms.push({
          form: "import",
          hash: syntaxHash(n, source),
          location: loc(n),
        });
      if (ts.isExportDeclaration(n) || ts.isExportAssignment(n))
        forms.push({
          form: "export",
          hash: syntaxHash(n, source),
          location: loc(n),
        });
      ts.forEachChild(n, walk);
    };
    walk(source);
  }
  for (const e of [...evidence.index.files, ...evidence.index.symbols]) {
    const source = input.parse(e.file, refs.get(e.file)!.text),
      node =
        e.kind === "file"
          ? source
          : syntaxNodes.get(`${e.file}:${e.startOffset}:${e.endOffset}`)!;
    const owner = analysis.files.find((f) => f.id === e.file)!;
    nodes.push({
      id: occurrences.get(e.id)!,
      evidenceId: e.id,
      side,
      kind: e.kind,
      name: e.kind === "file" ? e.file : e.name,
      parentId:
        e.kind === "file" ? null : (occurrences.get(e.parentId) ?? null),
      location: location(e),
      packageId: owner.packageId,
      moduleId: owner.moduleId,
      fingerprints: fingerprints(node, source),
    });
  }
  for (const e of [...evidence.index.calls, ...evidence.index.references])
    edges.push({
      id: `${side}:revision:${refs.get(e.file)!.revisionId}:${e.id}`,
      side,
      kind: e.kind === "reference" ? "resolved-reference" : e.relationship,
      source: occurrences.get(
        e.kind === "reference" ? e.containerId : (e.callerId ?? e.containerId),
      )!,
      target: e.targetId ? (occurrences.get(e.targetId) ?? null) : null,
      resolution: e.resolution,
      qualification:
        e.resolution === "resolved"
          ? "Static source relationship; runtime impact not verified"
          : (e.reason ?? "Unresolved"),
      location: location(e),
    });
  for (const f of analysis.files)
    for (const imp of f.imports) {
      const source = nodes.find(
        (n) => n.kind === "file" && n.location.file === f.id,
      )!;
      const form = forms.find(
        (x) =>
          x.location.file === f.id &&
          x.location.startLine === imp.line &&
          x.form === "import",
      );
      edges.push({
        id: `${side}:import:${digest(JSON.stringify([f.id, imp]))}`,
        side,
        kind: "imports",
        source: source.id,
        target: imp.target
          ? (nodes.find(
              (n) => n.kind === "file" && n.location.file === imp.target,
            )?.id ?? null)
          : null,
        resolution: imp.kind === "local" ? "resolved" : "unresolved",
        qualification:
          imp.kind === "external"
            ? "External declaration; historical dependency implementation unavailable"
            : "Static import dependency",
        location: form?.location ?? source.location,
        label: imp.specifier,
      });
    }
  return {
    input,
    nodes,
    edges,
    forms,
    calls,
    analysis,
    evidence,
    diagnostics: evidence.index.warnings,
  };
}
export type Extracted = Awaited<ReturnType<typeof extract>>;
