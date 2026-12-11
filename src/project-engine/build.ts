import {
  extractProject,
  type ExtractionOptions,
} from "../extraction/pipeline.js";
import { NativeProjectGraph } from "./graph.js";
import type { NativeParseCache } from "./parse-cache.js";
import { navigationView } from "./navigation-view.js";
import { hash } from "../extraction/locations.js";
/** Provider-independent graph assembly. All evidence refers to captured source, never live fallback. */
export async function buildNativeProjectEngine(
  root: string,
  cache?: NativeParseCache,
  options: ExtractionOptions = {},
) {
  const capture = await extractProject(root, cache, options),
    input = {
      nodes: capture.nodes,
      edges: capture.edges,
      sourceSnapshot: capture.snapshot,
    };
  const graph = new NativeProjectGraph(input);
  let view: ReturnType<typeof navigationView> | undefined;
  const inspectionView = () => {
    if (view) return view;
    const texts = new Map<string, string>(),
      blobHashes = new Map<string, string>();
    for (const s of capture.sources)
      if (!blobHashes.has(s.text)) {
        const id = hash(s.text);
        blobHashes.set(s.text, id);
        texts.set(id, s.text);
      }
    return (view = navigationView(
      input,
      capture.evidence,
      capture.sources.map(({ text, ...s }) => ({
        ...s,
        blobHash: blobHashes.get(text)!,
      })),
      (id) => {
        const text = texts.get(id);
        if (text === undefined) throw Error("Missing captured source");
        return text;
      },
      capture.warnings,
      graph.snapshot,
    ));
  };
  return {
    graph,
    checkpoint: { evidence: capture.evidence, input, sources: capture.sources },
    coverage: {
      extractor: "oma-language-providers",
      languages: capture.languages,
      capturedFiles: capture.evidence.files.length,
      structuralFiles: capture.structuralFiles,
      completeStructuralFiles: capture.completeStructuralFiles,
      unresolvedCalls: capture.evidence.calls.filter(
        (c) => c.resolution === "unresolved",
      ).length,
      warnings: capture.warnings,
      limitations: [
        "Tree-sitter supplies syntax; unresolved names are not resolved calls.",
        "Optional semantic resolvers require matching captured source hashes.",
        "Tauri command bindings are static; permissions, schemas and event channels are not verified.",
        "Unsupported languages retain ordinary source capture and lexical retrieval.",
        "Historical structural comparisons retain their existing language coverage.",
      ],
    },
    inspect(
      id: string,
      snapshot: string,
      startLine?: number,
      maxChars?: number,
    ) {
      if (snapshot !== graph.snapshot) throw Error("Graph snapshot mismatch");
      return inspectionView().inspect(id, startLine, maxChars);
    },
  };
}
