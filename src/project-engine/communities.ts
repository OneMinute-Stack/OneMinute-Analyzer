// SPDX-License-Identifier: Apache-2.0
// Hub reattachment and post-partition workflow adapted from the pinned reference.
// Copyright 2026 Safi Shamsi and the Graphify contributors; OMA modifications:
// TypeScript Leiden/Louvain backends, bounded traversal, weighted projection, metrics.
// Original notices: third-party/project-engine/NOTICE and LICENSE.
/** Native weighted Leiden/Louvain community analysis. No provider or source access. */
import { leidenPartition } from "./leiden.js";
export interface CommunityEdge {
  from: string; to: string; weight?: number;
  confidence?: "extracted" | "inferred" | "ambiguous";
}
export interface CommunityOptions {
  algorithm?: "leiden" | "louvain";
  resolution?: number; ambiguousScale?: number; maxPasses?: number; maxLevels?: number;
  excludeHubsPercentile?: number;
}
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const integer = (n: number, max: number) => {
  if (!Number.isInteger(n) || n < 1 || n > max) throw Error(`Expected integer in 1..${max}`);
  return n;
};
type Network = { links: Map<number, number>[]; members: string[][] };
function add(links: Map<number, number>[], a: number, b: number, weight: number) {
  links[a].set(b, (links[a].get(b) ?? 0) + weight);
  if (a !== b) links[b].set(a, (links[b].get(a) ?? 0) + weight);
}
const degrees = (network: Network) => network.links.map((links, i) =>
  [...links.values()].reduce((a, b) => a + b, 0) + (links.get(i) ?? 0));

function partition(ids: readonly string[], edges: readonly CommunityEdge[], options: CommunityOptions = {}) {
  const algorithm = options.algorithm ?? "leiden";
  if (algorithm !== "leiden" && algorithm !== "louvain") throw Error("Unknown community algorithm");
  if (algorithm === "leiden" && options.maxLevels !== undefined) throw Error("maxLevels is a Louvain-only limit; use maxPasses for Leiden");
  if (ids.length > 20000 || edges.length > 200000) throw Error("Community analysis exceeds graph limit");
  const resolution = options.resolution ?? 1, ambiguousScale = options.ambiguousScale ?? 0.5;
  if (!Number.isFinite(resolution) || resolution <= 0 || resolution > 100) throw Error("Invalid community resolution");
  if (!Number.isFinite(ambiguousScale) || ambiguousScale < 0 || ambiguousScale > 1) throw Error("Invalid ambiguous scale");
  const maxPasses = integer(options.maxPasses ?? 50, 200), maxLevels = integer(options.maxLevels ?? 20, 50);
  const sorted = [...ids].sort(compare);
  if (new Set(sorted).size !== sorted.length) throw Error("Duplicate community node");
  const positions = new Map(sorted.map((id, i) => [id, i]));
  const original: Network = { links: sorted.map(() => new Map()), members: sorted.map(id => [id]) };
  // Sorted inputs make floating point accumulation and tie breaking deterministic.
  for (const edge of [...edges].sort((a, b) => compare(JSON.stringify([a.from, a.to, a.weight ?? 1, a.confidence]), JSON.stringify([b.from, b.to, b.weight ?? 1, b.confidence])))) {
    const a = positions.get(edge.from), b = positions.get(edge.to);
    if (a === undefined || b === undefined) throw Error("Dangling community edge");
    const weight = edge.weight ?? 1;
    if (!Number.isFinite(weight) || weight < 0 || weight > 1e12) throw Error("Invalid community weight");
    const effective = weight * (edge.confidence === "ambiguous" ? ambiguousScale : 1);
    if (effective) add(original.links, a, b, effective);
  }
  let network = original, groups = original.members, levels = 0, truncated = false, passes = 0;
  if (algorithm === "leiden" && ids.length) {
    const result = leidenPartition(original.links, degrees(original), maxPasses, resolution);
    const byLabel = new Map<number, string[]>();
    result.labels.forEach((label, i) => { if (!byLabel.has(label)) byLabel.set(label, []); byLabel.get(label)!.push(sorted[i]); });
    groups = [...byLabel.values()].map(members => members.sort(compare));
    truncated = result.truncated; passes = result.passes;
  }
  for (; algorithm === "louvain" && levels < maxLevels && network.members.length; levels++) {
    const degree = degrees(network), totalDegree = degree.reduce((a, b) => a + b, 0);
    if (!totalDegree) { groups = network.members; break; }
    const assignment = network.members.map((_, i) => i), totals = [...degree];
    let settled = false;
    for (let pass = 0; pass < maxPasses; pass++) {
      let moves = 0;
      for (let node = 0; node < assignment.length; node++) {
        if (!degree[node]) continue;
        const current = assignment[node], connected = new Map<number, number>();
        for (const [neighbor, weight] of network.links[node]) if (neighbor !== node) {
          const community = assignment[neighbor];
          connected.set(community, (connected.get(community) ?? 0) + weight);
        }
        totals[current] -= degree[node];
        const score = (community: number) => (connected.get(community) ?? 0) - resolution * totals[community] * degree[node] / totalDegree;
        let best = current, bestScore = score(current);
        for (const community of [...connected.keys()].sort((a, b) => a - b)) {
          const candidate = score(community);
          if (candidate > bestScore + 1e-12) { best = community; bestScore = candidate; }
        }
        assignment[node] = best; totals[best] += degree[node];
        if (best !== current) moves++;
      }
      if (!moves) { settled = true; break; }
    }
    if (!settled) truncated = true;
    const byGroup = new Map<number, number[]>();
    assignment.forEach((group, node) => { if (!byGroup.has(group)) byGroup.set(group, []); byGroup.get(group)!.push(node); });
    const parts = [...byGroup.values()];
    groups = parts.map(part => part.flatMap(node => network.members[node]).sort(compare));
    if (!settled || groups.length === network.members.length) { levels++; break; }
    const mapping = new Map<number, number>();
    parts.forEach((part, group) => part.forEach(node => mapping.set(node, group)));
    const next: Network = { links: groups.map(() => new Map()), members: groups };
    network.links.forEach((links, a) => {
      for (const [b, weight] of links) if (a <= b) add(next.links, mapping.get(a)!, mapping.get(b)!, weight);
    });
    network = next;
    if (levels + 1 === maxLevels) truncated = true;
  }
  groups.sort((a, b) => b.length - a.length || compare(a[0], b[0]));
  const membership = new Map(groups.flatMap((members, id) => members.map(node => [node, id] as const)));
  const degree = degrees(original), m2 = degree.reduce((a, b) => a + b, 0);
  const totals = groups.map(() => 0), internal = groups.map(() => 0);
  original.links.forEach((links, a) => {
    const group = membership.get(sorted[a])!;
    totals[group] += degree[a];
    for (const [b, weight] of links) if (membership.get(sorted[b]) === group) internal[group] += weight * (a === b ? 2 : 1);
  });
  const modularity = m2 ? totals.reduce((score, total, group) => score + internal[group] / m2 - resolution * (total / m2) ** 2, 0) : 0;
  return { algorithm, communities: groups.map((members, id) => ({ id, members })),
    modularity, levels: algorithm === "leiden" ? null : levels, passes, truncated, resolution, ambiguousScale,
    qualification: "Weighted structural communities, not verified business features. Directed arcs are projected to undirected links with summed weights." };
}

/** Density counts unique non-self pairs, never reciprocal/parallel edges twice. */
export function communityCohesion(members: readonly string[], edges: readonly CommunityEdge[]) {
  const nodes = new Set(members), pairs = new Set<string>();
  if (nodes.size <= 1) return 1;
  for (const edge of edges) if (edge.from !== edge.to && nodes.has(edge.from) && nodes.has(edge.to))
    pairs.add(JSON.stringify([edge.from, edge.to].sort(compare)));
  return pairs.size / (nodes.size * (nodes.size - 1) / 2);
}

/** OMA implementation of the reference pipeline's hub/split behavior around Louvain.
 * Research attribution: third-party/project-engine. */
export function detectCommunities(ids: readonly string[], edges: readonly CommunityEdge[], options: CommunityOptions = {}) {
  const percentile = options.excludeHubsPercentile;
  if (percentile !== undefined && (!Number.isFinite(percentile) || percentile < 0 || percentile > 100))
    throw Error("Invalid hub percentile");
  const neighbors = new Map(ids.map(id => [id, new Set<string>()]));
  for (const edge of edges) {
    if (!neighbors.has(edge.from) || !neighbors.has(edge.to)) throw Error("Dangling community edge");
    if (!Number.isFinite(edge.weight ?? 1) || (edge.weight ?? 1) < 0 || (edge.weight ?? 1) > 1e12)
      throw Error("Invalid community weight");
    neighbors.get(edge.from)!.add(edge.to); neighbors.get(edge.to)!.add(edge.from);
  }
  if (ids.length > 20000 || edges.length > 200000 || neighbors.size !== ids.length) throw Error("Invalid community graph size or duplicate node");
  const degree = (id: string) => neighbors.get(id)!.size + Number(neighbors.get(id)!.has(id));
  const degrees = ids.map(degree).sort((a, b) => a - b);
  const threshold = degrees[Math.max(0, Math.floor(ids.length * (percentile ?? 100) / 100) - 1)];
  const hubs = new Set(percentile === undefined ? [] : ids.filter(id => degree(id) > threshold));
  const stranded = new Set(ids.filter(id => !hubs.has(id) && [...neighbors.get(id)!].some(n => n !== id)
    && [...neighbors.get(id)!].filter(n => n !== id).every(n => hubs.has(n))));
  const active = ids.filter(id => !hubs.has(id) && !stranded.has(id));
  const activeSet = new Set(active);
  const initial = partition(active, edges.filter(e => activeSet.has(e.from) && activeSet.has(e.to)), options);
  let groups = initial.communities.map(c => [...c.members]);
  const assigned = new Map(groups.flatMap((members, i) => members.map(id => [id, i] as const)));
  for (const id of [...hubs].sort(compare).concat([...stranded].sort(compare))) {
    const votes = new Map<number, number>();
    for (const neighbor of neighbors.get(id)!) {
      if (neighbor === id) continue;
      const group = assigned.get(neighbor);
      if (group !== undefined) votes.set(group, (votes.get(group) ?? 0) + 1);
    }
    const best = [...votes].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? groups.length;
    if (!groups[best]) groups.push([]);
    groups[best].push(id); assigned.set(id, best);
  }
  let truncated = initial.truncated, splitAttempts = 0;
  const split = (members: string[]) => {
    splitAttempts++;
    const set = new Set(members);
    // Reference secondary partition uses default resolution, not the initial resolution.
    const result = partition(members, edges.filter(e => set.has(e.from) && set.has(e.to)), { ...options, resolution: 1 });
    truncated ||= result.truncated;
    return result.communities.map(c => c.members);
  };
  const maxSize = Math.max(10, Math.floor(ids.length * 0.25));
  groups = groups.flatMap(members => members.length > maxSize ? split(members) : [members]);
  groups = groups.flatMap(members => members.length >= 50 && communityCohesion(members, edges) < 0.05 ? split(members) : [members]);
  groups.forEach(group => group.sort(compare));
  groups.sort((a, b) => b.length - a.length || compare(a[0], b[0]));
  const membership = new Map(groups.flatMap((members, group) => members.map(id => [id, group] as const)));
  const pairs = groups.map(() => new Set<string>());
  const volumes = groups.map(() => 0), internal = groups.map(() => 0);
  let totalWeight = 0;
  for (const edge of [...edges].sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)))) {
    const weight = (edge.weight ?? 1) * (edge.confidence === "ambiguous" ? initial.ambiguousScale : 1);
    const a = membership.get(edge.from)!, b = membership.get(edge.to)!;
    if (a === b && edge.from !== edge.to) pairs[a].add(JSON.stringify([edge.from, edge.to].sort(compare)));
    volumes[a] += weight; volumes[b] += weight; totalWeight += weight;
    if (a === b) internal[a] += weight;
  }
  const modularity = totalWeight ? internal.reduce((q, weight, group) => q + weight / totalWeight
    - initial.resolution * (volumes[group] / (2 * totalWeight)) ** 2, 0) : 0;
  return { ...initial, communities: groups.map((members, id) => ({ id, members,
    cohesion: members.length <= 1 ? 1 : pairs[id].size / (members.length * (members.length - 1) / 2) })), modularity, truncated,
    excludedHubs: [...hubs].sort(compare), reattachedStranded: [...stranded].sort(compare), splitAttempts };
}
