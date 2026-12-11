import type { EvidenceIndex, EvidenceLocation } from "../evidence-types.js";
import type { GraphNode, GraphEdge } from "../project-engine/graph.js";
export interface LocalFacts {
  index: EvidenceIndex;
  imports: EvidenceLocation[];
  contracts?: ContractFact[];
  language: string;
  provider: string;
  complete: boolean;
}
/** Framework adapters expose wire contracts; the graph engine knows no framework syntax. */
export interface ContractFact {
  kind: "command" | "registration" | "module";
  name: string;
  wireName?: string;
  scope?: string[];
  inline?: boolean;
  symbolId?: string;
  location: EvidenceLocation;
  support: EvidenceLocation[];
  condition?: string;
}
export interface ProviderOutput {
  id: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  index: EvidenceIndex;
  sources: {
    nodeId: string;
    fileHash: string;
    firstLine: number;
    text: string;
    kind: "implementation" | "documentation";
    qualification: string;
  }[];
  warnings: string[];
}
/** Optional in-process enrichment. No service lifecycle, compiler invocation or network access. */
export interface SemanticResolver {
  /** Additional captured configuration/source dependencies, within the project inventory. */
  inputs?: readonly string[];
  id: string;
  version: string;
  resolve(input: {
    files: ReadonlyMap<string, string>;
    index: Readonly<EvidenceIndex>;
  }): Promise<SemanticLink[]>;
}
export interface SemanticLink {
  occurrenceId: string;
  targetId: string;
  dependencies: { file: string; fileHash: string }[];
  qualification: string;
}
