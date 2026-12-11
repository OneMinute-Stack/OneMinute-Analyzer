import { typescriptProvider, structuralProvider } from "./providers.js";
import { captureFile } from "../changes/capture.js";
import { inventoryProject } from "../inventory.js";
import type { NativeParseCache } from "../project-engine/parse-cache.js";
import type { EvidenceIndex } from "../evidence-types.js";
import type { GraphNode, GraphEdge } from "../project-engine/graph.js";
import { hash, location, verifiedExcerpt } from "./locations.js";
import { frameworkAdapters, frameworkRevision } from "./frameworks.js";
import type { ProviderOutput, SemanticResolver } from "./types.js";
export interface ExtractionOptions {
  semanticResolvers?: SemanticResolver[];
}
/** Resolver versions must identify both rules and the immutable external index content. */
export const extractionRevision = (options: ExtractionOptions = {}) =>
  hash(
    JSON.stringify([
      "providers-1",
      frameworkRevision(),
      ...(options.semanticResolvers ?? []).map((r) => [
        r.id,
        r.version,
        r.inputs ?? [],
      ]),
    ]),
  );
export async function extractProject(
  root: string,
  cache?: NativeParseCache,
  options: ExtractionOptions = {},
) {
  const typed = await typescriptProvider.extract(root, cache),
    structural = await structuralProvider(root, cache);
  const nodes: GraphNode[] = [],
    edges: GraphEdge[] = [],
    sources: ProviderOutput["sources"] = [],
    files = new Map<string, string>(),
    warnings: string[] = [];
  const evidence: EvidenceIndex = {
    version: 1,
    files: [],
    symbols: [],
    calls: [],
    references: [],
    warnings,
    relations: [],
  };
  for (const provider of [typed, structural.output]) {
    const ids = new Map(
      provider.nodes.map((n, i) => [n.id, `n${nodes.length + i}`]),
    );
    // Source-sized collections must not become function arguments (V8 has a
    // much smaller argument limit than the supported evidence inventory).
    for (const n of provider.nodes) nodes.push({ ...n, id: ids.get(n.id)! });
    for (const e of provider.edges)
      edges.push({
        ...e,
        from: ids.get(e.from)!,
        to: ids.get(e.to)!,
      });
    for (const s of provider.sources)
      sources.push({ ...s, nodeId: ids.get(s.nodeId)! });
    const byId = new Map(provider.sources.map((s) => [s.nodeId, s]));
    for (const node of provider.nodes)
      if (node.kind === "file") files.set(node.file, byId.get(node.id)!.text);
    for (const key of ["files", "symbols", "calls", "references"] as const)
      for (const item of provider.index[key])
        (evidence[key] as any[]).push({ ...item });
    for (const warning of provider.warnings) warnings.push(warning);
  }
  // Declared bridge inputs are captured once and fingerprinted by the shared file policy.
  const inventory = await inventoryProject(root, {
    profile: "analyzer",
    maxFiles: 20001,
  });
  if (inventory.limited || inventory.unavailable.length)
    throw Error("Contract inventory incomplete");
  const semanticInputs = new Set(
    (options.semanticResolvers ?? []).flatMap((r) => [...(r.inputs ?? [])]),
  );
  for (const file of inventory.files.filter(
    (f) =>
      !files.has(f) &&
      (frameworkAdapters.some((a) => a.captures(f)) || semanticInputs.has(f)),
  )) {
    const text = (await captureFile(root, file, 2_000_000)).bytes.toString(
        "utf8",
      ),
      ref = {
        ...location(file, text, 0, text.length, "file"),
        kind: "file" as const,
      },
      id = `n${nodes.length}`;
    files.set(file, text);
    evidence.files.push(ref);
    nodes.push({
      id,
      file,
      name: file,
      kind: "file",
      sourceId: ref.id,
      startLine: 1,
      endLine: ref.endLine,
    });
    sources.push({
      nodeId: id,
      fileHash: ref.fileHash,
      firstLine: 1,
      text,
      kind: "implementation",
      qualification:
        "Captured framework configuration, not verified runtime behavior",
    });
  }
  const bySource = new Map(nodes.map((n) => [n.sourceId, n]));
  for (const resolver of options.semanticResolvers ?? []) {
    if (!resolver.id || !resolver.version)
      throw Error("Semantic resolver requires identity/version");
    const links = await resolver.resolve({ files, index: evidence });
    if (links.length > 100000)
      throw Error("Semantic resolution budget exceeded");
    const occurrences = new Map(
      [...evidence.calls, ...evidence.references].map((e) => [e.id, e]),
    );
    const targets = new Map(evidence.symbols.map((e) => [e.id, e]));
    const fileEvidence = new Map(evidence.files.map((e) => [e.file, e]));
    const hashes = new Map(
      [...files].map(([file, text]) => [file, hash(text)]),
    );
    for (const link of links) {
      const occurrence = occurrences.get(link.occurrenceId),
        target = targets.get(link.targetId);
      if (
        !occurrence ||
        !target ||
        !link.qualification ||
        link.qualification.length > 2000 ||
        link.dependencies.length > 128 ||
        !link.dependencies.some((d) => d.file === occurrence.file) ||
        !link.dependencies.some((d) => d.file === target.file) ||
        link.dependencies.some((d) => hashes.get(d.file) !== d.fileHash)
      )
        throw Error("Unverifiable semantic link");
      if (
        occurrence.resolution === "resolved" &&
        occurrence.targetId !== target.id
      )
        throw Error("Conflicting semantic resolution");
      if (occurrence.resolution === "resolved") continue;
      const caller = bySource.get(
          "callerId" in occurrence
            ? (occurrence.callerId ?? occurrence.containerId)
            : occurrence.containerId,
        ),
        to = bySource.get(target.id);
      if (!caller || !to) continue;
      const parts = [
        occurrence,
        target,
        ...link.dependencies.map((d) => fileEvidence.get(d.file)!),
      ];
      const id =
        "relation:" +
        hash(JSON.stringify([resolver.id, resolver.version, parts]));
      evidence.relations!.push({
        id,
        producer: resolver.id + ":" + resolver.version,
        parts,
        qualification: link.qualification,
      });
      occurrence.resolution = "resolved";
      occurrence.targetId = target.id;
      delete occurrence.reason;
      edges.push({
        from: caller.id,
        to: to.id,
        kind:
          "relationship" in occurrence
            ? occurrence.relationship
            : "semantic-reference",
        evidenceId: id,
        qualification: link.qualification,
        confidence: "extracted",
      });
    }
  }
  for (const adapter of frameworkAdapters) {
    const bridge = adapter.link(
      files,
      structural.facts,
      evidence,
      nodes,
      cache?.parse,
    );
    for (const edge of bridge.edges) edges.push(edge);
    for (const relation of bridge.relations) evidence.relations!.push(relation);
    for (const warning of bridge.warnings) warnings.push(warning);
  }
  for (const relation of evidence.relations!)
    for (const part of relation.parts)
      verifiedExcerpt(part, files.get(part.file)!);
  const snapshot = hash(
    JSON.stringify(sources.map((s) => [s.nodeId, s.fileHash])),
  );
  return {
    nodes,
    edges,
    evidence,
    sources,
    warnings,
    snapshot,
    languages: [
      ...new Set([
        ...(typed.index.files.length ? ["JavaScript", "TypeScript"] : []),
        ...Array.from(structural.facts.values(), (f) => f.language),
      ]),
    ],
    structuralFiles: structural.facts.size,
    completeStructuralFiles: [...structural.facts.values()].filter(
      (f) => f.complete,
    ).length,
  };
}
