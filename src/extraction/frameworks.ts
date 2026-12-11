import type { EvidenceIndex } from "../evidence-types.js";
import type { GraphNode } from "../project-engine/graph.js";
import type { SourceParser } from "../project-engine/parse-cache.js";
import type { LocalFacts } from "./types.js";
import type { SyntaxExtension } from "./tree-sitter.js";
import { tauriRust } from "./tauri-rust.js";
import { linkTauri } from "./tauri.js";
/** Framework adapters join language facts and captured configuration. They never
 * teach the graph engine about a language, execute project code or infer runtime flow. */
interface FrameworkAdapter {
  id: string;
  version: string;
  captures(file: string): boolean;
  syntax: Readonly<Record<string, SyntaxExtension>>;
  link(
    files: ReadonlyMap<string, string>,
    facts: ReadonlyMap<string, LocalFacts>,
    index: EvidenceIndex,
    nodes: GraphNode[],
    parse?: SourceParser,
  ): ReturnType<typeof linkTauri>;
}
export const frameworkAdapters: readonly FrameworkAdapter[] = [
  {
    id: "tauri",
    version: "2:1",
    captures: (file) => /(?:^|\/)(?:Cargo\.toml|tauri\.conf\.json)$/.test(file),
    syntax: { rust: tauriRust },
    link: linkTauri,
  },
];
export const frameworkRevision = () =>
  frameworkAdapters.map((a) => [a.id, a.version]);
export const syntaxRevision = (language: string) =>
  JSON.stringify(
    frameworkAdapters
      .filter((a) => a.syntax[language])
      .map((a) => [a.id, a.version]),
  );
