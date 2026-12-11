import { createHash } from "node:crypto";
import type { EvidenceIndex, EvidenceResult } from "../evidence-types.js";
import type { NavigationNode, NavigationEdge, Inspection } from "../experimental/navigator.js";
import type { GraphInput } from "./graph.js";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export interface CapturedSource {
  nodeId: string; blobHash: string; firstLine: number; fileHash: string;
  kind: "implementation" | "documentation"; qualification: string;
}
export function navigationView(input: GraphInput, index: EvidenceIndex, sources: CapturedSource[],
  read: (hash: string) => string, warnings: string[], snapshot: string) {
  const nodes = input.nodes.map(n => ({ ...n, packageId: (n as NavigationNode).packageId ?? null }));
  const edges: NavigationEdge[] = [...input.edges];
  const byId = new Map(nodes.map(n => [n.id, n]));
  const captured = new Map(sources.map(s => [s.nodeId, s]));
  const fileSources = new Map(nodes.filter(n => n.kind === "file").map(n => [n.file, captured.get(n.id)!]));
  const items = new Map([...index.files, ...index.symbols, ...index.calls, ...index.references, ...(index.relations ?? []).flatMap(r => r.parts)].map(e => [e.id, e]));
  const evidence: EvidenceResult = { index, getExcerpt(id) {
    const item = items.get(id), source = item && fileSources.get(item.file);
    if (!item || !source) throw Error("Unknown captured evidence");
    const text = read(source.blobHash).slice(item.startOffset, item.endOffset);
    if (hash(text) !== item.contentHash) throw Error("Captured evidence hash mismatch");
    return text;
  } };
  const inspected = new Map<string, Inspection>();
  return { nodes, edges, evidence, warnings, snapshot, inspected, nodeById: byId,
    search(query: string, limit = 20) {
      return nodes.filter(n => !/(?:^|\/)(?:__tests__|tests?|fixtures|examples)(?:\/)|\.(?:spec|test)\./.test(n.file)
        && `${n.file} ${n.name}`.toLowerCase().includes(query.toLowerCase()))
        .sort((a, b) => Number(a.kind === "file") - Number(b.kind === "file")).slice(0, limit);
    },
    neighbors(id: string) {
      if (!byId.has(id)) throw Error("Unknown navigation ID");
      return edges.filter(e => e.from === id || e.to === id).map(e => ({ ...e, node: byId.get(e.from === id ? e.to : e.from)! }));
    },
    inspect(id: string, startLine?: number, maxChars = 5000): Inspection {
      const node = byId.get(id), source = captured.get(id);
      if (!node || !source) throw Error("Unknown navigation ID");
      const start = startLine ?? node.startLine;
      if (!Number.isInteger(start) || start < node.startLine || start > node.endLine) throw Error("Range outside node");
      if (!Number.isInteger(maxChars) || maxChars < 100 || maxChars > 100000) throw Error("Invalid inspection bound");
      const lines = read(source.blobHash).split("\n");
      let text = "", end = start - 1;
      while (end < node.endLine) {
        const addition = (end >= start ? "\n" : "") + (lines[end + 1 - source.firstLine] ?? "");
        if (text.length + addition.length > maxChars) break;
        text += addition; end++;
      }
      if (end < start) throw Error("Source line exceeds inspection budget");
      return { id: `r${hash(`${node.file}:${start}:${end}:${source.fileHash}`).slice(0, 12)}`,
        node: id, file: node.file, startLine: start, endLine: end, text, contentHash: hash(text),
        fileHash: source.fileHash, kind: source.kind, qualification: source.qualification,
        complete: start === node.startLine && end === node.endLine, nextLine: end < node.endLine ? end + 1 : null };
    },
  };
}
export type NavigationView = ReturnType<typeof navigationView>;
