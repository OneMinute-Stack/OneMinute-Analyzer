import { createHash } from "node:crypto";
import { detectCommunities, type CommunityOptions } from "./communities.js";
export interface CommunityCache {
  get(key: string): ReturnType<typeof detectCommunities> | undefined;
  set(key: string, result: ReturnType<typeof detectCommunities>): void;
}

/** Parser-independent, evidence-qualified graph. IDs belong to one snapshot. */
export interface GraphNode {
  id: string;
  name: string;
  file: string;
  kind: string;
  startLine: number;
  endLine: number;
  sourceId: string;
}
export interface GraphEdge {
  from: string;
  to: string;
  kind: string;
  evidenceId: string;
  qualification: string;
  weight?: number;
  confidence?: "extracted" | "inferred" | "ambiguous";
}
export interface GraphInput {
  nodes: readonly GraphNode[];
  edges: readonly GraphEdge[];
  /** Captured source identity, including edits that leave topology intact. */
  sourceSnapshot: string;
}
export interface TraversalOptions {
  maxDepth?: number;
  maxNodes?: number;
  maxEdges?: number;
  relations?: readonly string[];
}
type Resolution =
  | { status: "resolved"; node: Readonly<GraphNode> }
  | { status: "missing" | "ambiguous"; candidates: readonly Readonly<GraphNode>[]; truncated: boolean };
type Step = { node: Readonly<GraphNode>; edge: Readonly<GraphEdge>; direction: "outgoing" | "incoming" };
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const edgeKey = (e: GraphEdge) => JSON.stringify([e.from, e.to, e.kind, e.evidenceId, e.qualification, e.weight, e.confidence]);
const dependencies = ["ipc-invokes", "semantic-reference", "static-call", "static-construction", "imports", "di-method-reference",
  "declared-method-reference", "constructed-method-reference"];
function bound(value: number | undefined, fallback: number, max: number, min = 1) {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Expected integer in ${min}..${max}`);
  return n;
}

/** Native directed traversal. No source execution, persistence, Python or inference. */
export class NativeProjectGraph {
  readonly snapshot: string;
  readonly freshness = "unchecked" as const;
  readonly qualification = "Captured static relationships, not proof of runtime or business impact; rebuild after source changes.";
  private readonly nodes = new Map<string, Readonly<GraphNode>>();
  private readonly outgoing = new Map<string, Readonly<GraphEdge>[]>();
  private readonly incoming = new Map<string, Readonly<GraphEdge>[]>();
  private readonly partitions = new Map<string, ReturnType<typeof detectCommunities>>();

  constructor(input: GraphInput, private readonly communityCache?: CommunityCache) {
    if (!input.sourceSnapshot) throw new Error("Source snapshot is required");
    for (const n of [...input.nodes].sort((a, b) => compare(a.id, b.id))) {
      if (!n.id || this.nodes.has(n.id)) throw new Error("Duplicate or empty node ID");
      if (!Number.isInteger(n.startLine) || !Number.isInteger(n.endLine) || n.startLine < 1 || n.endLine < n.startLine)
        throw new Error("Invalid source range");
      this.nodes.set(n.id, Object.freeze({ id: n.id, name: n.name, file: n.file, kind: n.kind,
        startLine: n.startLine, endLine: n.endLine, sourceId: n.sourceId }));
    }
    const edges = [...new Map(input.edges.map(e => [edgeKey(e), e])).values()]
      .sort((a, b) => compare(edgeKey(a), edgeKey(b)));
    for (const edge of edges) {
      if (!this.nodes.has(edge.from) || !this.nodes.has(edge.to)) throw new Error("Dangling graph edge");
      if (!edge.evidenceId || !edge.qualification) throw new Error("Edge evidence and qualification are required");
      const e = Object.freeze({ from: edge.from, to: edge.to, kind: edge.kind,
        evidenceId: edge.evidenceId, qualification: edge.qualification,
        ...(edge.weight !== undefined ? { weight: edge.weight } : {}),
        ...(edge.confidence !== undefined ? { confidence: edge.confidence } : {}) });
      if (!this.outgoing.has(e.from)) this.outgoing.set(e.from, []);
      if (!this.incoming.has(e.to)) this.incoming.set(e.to, []);
      this.outgoing.get(e.from)!.push(e);
      this.incoming.get(e.to)!.push(e);
    }
    this.snapshot = createHash("sha256").update(JSON.stringify({ version: 1,
      sourceSnapshot: input.sourceSnapshot, nodes: [...this.nodes.values()],
      edges: [...this.outgoing.values()].flat() })).digest("hex");
  }

  private check(snapshot: string) {
    if (snapshot !== this.snapshot) throw new Error("Graph snapshot mismatch");
  }

  communities(snapshot: string, options: CommunityOptions = {}) {
    this.check(snapshot);
    const parameters = [options.resolution ?? 1, options.ambiguousScale ?? 0.5,
      options.maxPasses ?? 50, options.maxLevels ?? 20, options.excludeHubsPercentile ?? null];
    if (parameters.some(p => p !== null && !Number.isFinite(p))) throw Error("Invalid community parameter");
    const topology = [...this.outgoing.values()].flat().map(e => [e.from, e.to, e.weight ?? 1, e.confidence ?? "inferred"])
      .sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
    if ((options.algorithm ?? "leiden") === "leiden" && options.maxLevels !== undefined)
      throw Error("maxLevels is a Louvain-only limit; use maxPasses for Leiden");
    const key = createHash("sha256").update(JSON.stringify(["community-pipeline-v3:networkanalysis-ts-1.0.0", options.algorithm ?? "leiden", [...this.nodes.keys()], topology, parameters])).digest("hex");
    let result = this.partitions.get(key);
    let cache: "memory" | "persistent" | "miss" = result ? "memory" : "miss";
    if (!result) {
      try {
        const stored = this.communityCache?.get(key);
        const members = stored?.communities.flatMap(c => c.members);
        if (stored && members && members.length === this.nodes.size && new Set(members).size === this.nodes.size
            && members.every(id => this.nodes.has(id))) { result = stored; cache = "persistent"; }
      } catch { /* Cache failures cannot prevent community analysis. */ }
    }
    if (!result) {
      result = detectCommunities([...this.nodes.keys()], [...this.outgoing.values()].flat(), options);
      try { this.communityCache?.set(key, result); } catch { /* Optional cache only. */ }
    }
    if (this.partitions.size >= 8) this.partitions.delete(this.partitions.keys().next().value!);
    this.partitions.set(key, result);
    return { ...structuredClone(result), cache };
  }

  /** Exact IDs, names or file nodes. Ambiguous symbols are never silently chosen. */
  resolve(reference: string, snapshot: string): Resolution {
    this.check(snapshot);
    if (!reference.trim() || reference.length > 1024) throw new Error("Invalid node reference");
    const id = this.nodes.get(reference);
    if (id) return { status: "resolved", node: id };
    const matches = [...this.nodes.values()].filter(n => n.name === reference || (n.kind === "file" && n.file === reference));
    if (matches.length === 1) return { status: "resolved", node: matches[0] };
    return { status: matches.length ? "ambiguous" : "missing", candidates: matches.slice(0, 50), truncated: matches.length > 50 };
  }

  /** Literal discovery includes tests; resolution remains a separate exact operation. */
  search(query: string, snapshot: string, limit = 20) {
    this.check(snapshot);
    limit = bound(limit, 20, 50);
    const q = query.trim().toLowerCase();
    if (!q || q.length > 160) throw new Error("Invalid graph query");
    const matches = [...this.nodes.values()].filter(n => `${n.name} ${n.file}`.toLowerCase().includes(q))
      .sort((a, b) => Number(b.name.toLowerCase() === q) - Number(a.name.toLowerCase() === q)
        || compare(a.id, b.id));
    return { nodes: matches.slice(0, limit), truncated: matches.length > limit };
  }

  private walk(start: string, direction: "outgoing" | "incoming", options: TraversalOptions, target?: string) {
    const maxDepth = bound(options.maxDepth, 4, 20, 0);
    const maxNodes = bound(options.maxNodes, 500, 10000);
    const maxEdges = bound(options.maxEdges, 2000, 50000);
    const relations = options.relations && new Set(options.relations);
    const seen = new Set([start]);
    const queue = [{ id: start, depth: 0 }];
    const parents = new Map<string, { previous: string; step: Step }>();
    let examinedEdges = 0, truncated = false;
    outer: for (let cursor = 0; cursor < queue.length; cursor++) {
      const current = queue[cursor];
      for (const edge of (direction === "outgoing" ? this.outgoing : this.incoming).get(current.id) ?? []) {
        if (examinedEdges === maxEdges) { truncated = true; break outer; }
        examinedEdges++;
        if (relations && !relations.has(edge.kind)) continue;
        const id = direction === "outgoing" ? edge.to : edge.from;
        if (seen.has(id)) continue;
        if (current.depth === maxDepth) { truncated = true; continue; }
        if (seen.size === maxNodes) { truncated = true; break outer; }
        seen.add(id);
        parents.set(id, { previous: current.id, step: { node: this.nodes.get(id)!, edge, direction } });
        queue.push({ id, depth: current.depth + 1 });
        if (id === target) break outer;
      }
    }
    const path = (id: string): Step[] => {
      const steps: Step[] = [];
      while (parents.has(id)) {
        const parent = parents.get(id)!;
        steps.push(parent.step);
        id = parent.previous;
      }
      return steps.reverse();
    };
    return { queue, path, truncated, examinedEdges, seen };
  }

  shortestPath(source: string, target: string, snapshot: string, options: TraversalOptions = {}) {
    const from = this.resolve(source, snapshot), to = this.resolve(target, snapshot);
    if (from.status !== "resolved" || to.status !== "resolved")
      return { status: "unresolved" as const, source: from, target: to };
    if (from.node.id === to.node.id) return { status: "found" as const, start: from.node, steps: [], truncated: false };
    const traversal = this.walk(from.node.id, "outgoing", options, to.node.id);
    return { status: traversal.seen.has(to.node.id) ? "found" as const : traversal.truncated ? "incomplete" as const : "no-path" as const,
      start: from.node, steps: traversal.path(to.node.id), truncated: traversal.truncated };
  }

  /** Reverse dependencies for the selected node, not whole-class runtime impact. */
  impact(reference: string, snapshot: string, options: TraversalOptions = {}) {
    const seed = this.resolve(reference, snapshot);
    if (seed.status !== "resolved") return { status: "unresolved" as const, seed };
    const traversal = this.walk(seed.node.id, "incoming", { ...options, relations: options.relations ?? dependencies });
    return { status: "ok" as const, seed: seed.node, truncated: traversal.truncated,
      hits: traversal.queue.slice(1).map(n => ({ node: this.nodes.get(n.id)!, depth: n.depth, steps: traversal.path(n.id) })),
      examinedEdges: traversal.examinedEdges };
  }
}
