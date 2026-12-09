import { buildNavigator } from "../experimental/navigator.js";
import { NativeProjectGraph } from "./graph.js";
import type { NativeParseCache } from "./parse-cache.js";

/** Reuses captured OMA evidence; never executes project code. */
export async function buildNativeProjectEngine(root: string, cache?: NativeParseCache) {
  const navigator = await buildNavigator(root, cache?.parse);
  const graph = new NativeProjectGraph({ nodes: navigator.nodes, edges: navigator.edges,
    sourceSnapshot: navigator.snapshot });
  const files = new Map(navigator.evidence.index.files.map(file => [file.file, file]));
  const documents = new Map(navigator.brief.evidence.map(document => [document.id, document]));
  const texts = new Map(navigator.evidence.index.files.map(file => [file.id, navigator.evidence.getExcerpt(file.id)]));
  return {
    graph,
    /** Internal checkpoint input; source bytes belong in the existing journal blob store. */
    checkpoint: {
      evidence: navigator.evidence.index,
      input: { nodes: navigator.nodes, edges: navigator.edges, sourceSnapshot: navigator.snapshot },
      sources: navigator.nodes.map(node => {
        const file = files.get(node.file);
        const document = documents.get(node.sourceId);
        if (node.kind === "documentation" && document) return {
          nodeId: node.id, fileHash: document.fileHash, firstLine: document.startLine,
          text: document.excerpt, kind: "documentation" as const,
          qualification: "Documentation claim, not verified implementation",
        };
        if (!file) throw Error("Missing captured source for graph node");
        return { nodeId: node.id, fileHash: file.fileHash, firstLine: 1,
          text: texts.get(file.id)!, kind: "implementation" as const,
          qualification: "Source excerpt, not proof of runtime behavior" };
      }),
    },
    coverage: {
      extractor: "oma-typescript-evidence",
      languages: ["JavaScript", "TypeScript"],
      capturedFiles: navigator.evidence.index.files.length,
      unresolvedCalls: navigator.evidence.index.calls.filter(c => c.resolution === "unresolved").length,
      warnings: [...navigator.warnings],
      limitations: ["Other languages are not yet extracted by this adapter.",
        "Dynamic dispatch and unresolved calls require source verification.",
        "Snapshots describe captured source; working-tree freshness is unchecked."],
    },
    inspect(id: string, snapshot: string, startLine?: number, maxChars?: number) {
      if (snapshot !== graph.snapshot) throw new Error("Graph snapshot mismatch");
      return navigator.inspect(id, startLine, maxChars);
    },
  };
}
