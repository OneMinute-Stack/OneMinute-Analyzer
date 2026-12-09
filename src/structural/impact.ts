import type {
  StructuralNode,
  StructuralEdge,
  AnalysisOptions,
} from "./types.js";
export interface ImpactResult {
  side: "before" | "after";
  directlyModified: string[];
  directlyModifiedDependencies: string[];
  dependents: {
    nodeId: string;
    depth: number;
    path: string[];
    qualification: "potential-static-impact";
  }[];
  unresolvedEdgeIds: string[];
  truncated: boolean;
  runtimeImpact: "not-verified";
}
export function dependencyImpact(
  nodes: StructuralNode[],
  edges: StructuralEdge[],
  seeds: string[],
  side: "before" | "after",
  options: AnalysisOptions = {},
  changedDependencies: string[] = [],
): ImpactResult {
  const maxNodes = options.maxImpactNodes ?? 2000,
    maxDepth = options.maxImpactDepth ?? 8;
  if (
    !Number.isSafeInteger(maxNodes) ||
    maxNodes < 1 ||
    !Number.isSafeInteger(maxDepth) ||
    maxDepth < 0
  )
    throw Error("Invalid impact limits");
  const known = new Set(nodes.map((n) => n.id));
  const direct = [...new Set(seeds)].filter((s) => known.has(s)).sort();
  const dependencyEdges = edges.filter(
    (e) => e.side === side && changedDependencies.includes(e.id),
  );
  const roots = [
    ...new Set([...direct, ...dependencyEdges.map((e) => e.source)]),
  ];
  const reverse = new Map<string, StructuralEdge[]>();
  for (const e of edges)
    if (e.side === side && e.resolution === "resolved" && e.target) {
      const list = reverse.get(e.target) ?? [];
      list.push(e);
      reverse.set(e.target, list);
    }
  for (const list of reverse.values())
    list.sort((a, b) => (a.id < b.id ? -1 : 1));
  const result: ImpactResult = {
    side,
    directlyModified: direct,
    directlyModifiedDependencies: dependencyEdges.map((e) => e.id),
    dependents: [],
    unresolvedEdgeIds: edges
      .filter((e) => e.side === side && e.resolution === "unresolved")
      .map((e) => e.id),
    truncated: roots.length > maxNodes,
    runtimeImpact: "not-verified",
  };
  const seen = new Set(roots),
    queue = roots
      .slice(0, maxNodes)
      .map((nodeId) => ({ nodeId, depth: 0, path: [] as string[] }));
  for (let index = 0; index < queue.length; index++) {
    options.signal?.throwIfAborted();
    const current = queue[index];
    for (const edge of reverse.get(current.nodeId) ?? []) {
      if (seen.has(edge.source)) continue;
      if (current.depth >= maxDepth || seen.size >= maxNodes) {
        result.truncated = true;
        continue;
      }
      seen.add(edge.source);
      const next = {
        nodeId: edge.source,
        depth: current.depth + 1,
        path: [edge.id, ...current.path],
      };
      queue.push(next);
      result.dependents.push({
        ...next,
        qualification: "potential-static-impact",
      });
    }
  }
  return result;
}
