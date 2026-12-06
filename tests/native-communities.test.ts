import test from "node:test";
import assert from "node:assert/strict";
import { detectCommunities, type CommunityEdge } from "../src/project-engine/communities.js";
import { NativeProjectGraph } from "../src/project-engine/graph.js";

const nodes = ["a", "b", "c", "d", "e", "f", "isolated"];
const edges: CommunityEdge[] = [
  { from: "a", to: "b" }, { from: "b", to: "c" }, { from: "c", to: "a" },
  { from: "d", to: "e" }, { from: "e", to: "f" }, { from: "f", to: "d" },
  { from: "c", to: "d", weight: 0.1 },
];

test("weighted modularity separates dense modules and retains isolated nodes", () => {
  const result = detectCommunities(nodes, edges);
  assert.equal(result.algorithm, "leiden");
  assert.deepEqual(result.communities, [
    { id: 0, members: ["a", "b", "c"], cohesion: 1 }, { id: 1, members: ["d", "e", "f"], cohesion: 1 }, { id: 2, members: ["isolated"], cohesion: 1 },
  ]);
  assert(Math.abs(result.modularity - (6 / 6.1 - 0.5)) < 1e-12);
  assert.equal(result.truncated, false);
  assert.deepEqual(detectCommunities([...nodes].reverse(), [...edges].reverse()), result);
  const fallback = detectCommunities(nodes, edges, { algorithm: "louvain" });
  assert.equal(fallback.algorithm, "louvain");
  assert.deepEqual(fallback.communities, result.communities);
});

test("Leiden communities remain internally connected on a bridged weighted fixture", () => {
  const ids = Array.from({ length: 30 }, (_, i) => `n${String(i).padStart(2, "0")}`), links: CommunityEdge[] = [];
  for (let a = 0; a < ids.length; a++) for (let b = a + 1; b < ids.length; b++) {
    if (Math.floor(a / 5) === Math.floor(b / 5)) links.push({ from: ids[a], to: ids[b] });
    else if (b === a + 1) links.push({ from: ids[a], to: ids[b], weight: 0.05 });
  }
  const result = detectCommunities(ids, links);
  assert.equal(result.truncated, false);
  for (const group of result.communities) {
    const members = new Set(group.members), seen = new Set([group.members[0]]), queue = [group.members[0]];
    for (let i = 0; i < queue.length; i++) for (const link of links) {
      const neighbor = link.from === queue[i] ? link.to : link.to === queue[i] ? link.from : undefined;
      if (neighbor && members.has(neighbor) && !seen.has(neighbor)) { seen.add(neighbor); queue.push(neighbor); }
    }
    assert.equal(seen.size, members.size);
  }
  assert.deepEqual(result, detectCommunities(ids, [...links].reverse()));
});

test("excluded hubs and their stranded neighbors reattach without losing nodes", () => {
  const ids = ["hub", "a", "b", "c", "leaf"];
  const links = ["a", "b", "c", "leaf"].map(to => ({ from: "hub", to }));
  links.push({ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "c", to: "a" });
  const result = detectCommunities(ids, links, { excludeHubsPercentile: 80 });
  assert.deepEqual(result.excludedHubs, ["hub"]);
  assert.deepEqual(result.reattachedStranded, ["leaf"]);
  assert.deepEqual(result.communities.map(c => c.members), [["a", "b", "c", "hub", "leaf"]]);
  assert.throws(() => detectCommunities(ids, links, { excludeHubsPercentile: -1 }));
});

test("oversized groups are repartitioned and cohesion ignores loops and parallel edges", () => {
  const ids = Array.from({ length: 12 }, (_, i) => `n${i}`), links: CommunityEdge[] = [];
  for (let a = 0; a < 12; a++) for (let b = a + 1; b < 12; b++) links.push({ from: ids[a], to: ids[b] });
  const result = detectCommunities(ids, links);
  assert(result.splitAttempts > 0);
  assert.equal(result.communities[0].cohesion, 1);
  assert.equal(result.communities[0].members.length, 12); // A clique need not split just to satisfy a size cap.
  const parallel = detectCommunities(["a", "b"], [
    { from: "a", to: "b" }, { from: "b", to: "a" }, { from: "a", to: "a", weight: 0.01 },
  ]);
  assert.equal(parallel.communities[0].cohesion, 1);
});

test("large sparse communities get the low-cohesion second pass", () => {
  const leaves = Array.from({ length: 50 }, (_, i) => `leaf${i}`);
  const result = detectCommunities(["hub", ...leaves], leaves.map(to => ({ from: "hub", to })));
  assert(result.splitAttempts >= 2);
  assert.equal(result.communities.flatMap(c => c.members).length, 51);
  assert(result.communities[0].cohesion < 0.05);
});

test("optional partition-cache failures never prevent a valid partition", () => {
  const graph = new NativeProjectGraph({ sourceSnapshot: "fixture", nodes: ["a", "b"].map(id => ({
    id, name: id, kind: "function", file: `${id}.ts`, startLine: 1, endLine: 1, sourceId: id,
  })), edges: [{ from: "a", to: "b", kind: "static-call", evidenceId: "call", qualification: "Static" }] }, {
    get() { throw Error("unreadable cache"); }, set() { throw Error("unwritable cache"); },
  });
  assert.equal(graph.communities(graph.snapshot).communities.length, 1);
});

test("empty graphs, isolates, self loops and parallel arcs have defined behavior", () => {
  assert.deepEqual(detectCommunities([], []).communities, []);
  assert.deepEqual(detectCommunities(["z", "a"], []).communities.map(c => c.members), [["a"], ["z"]]);
  assert.equal(detectCommunities(["a"], [{ from: "a", to: "a" }]).modularity, 0);
  const parallel = detectCommunities(["a", "b"], [{ from: "a", to: "b" }, { from: "b", to: "a" }]);
  assert.deepEqual(parallel, detectCommunities(["a", "b"], [{ from: "a", to: "b", weight: 2 }]));
});

test("resolution and explicit ambiguous confidence influence partitioning", () => {
  assert.equal(detectCommunities(["a", "b"], [{ from: "a", to: "b" }]).communities.length, 1);
  assert.equal(detectCommunities(["a", "b"], [{ from: "a", to: "b" }], { resolution: 10 }).communities.length, 2);
  const ambiguous: CommunityEdge[] = [{ from: "a", to: "b", confidence: "ambiguous" }];
  assert.equal(detectCommunities(["a", "b"], ambiguous, { ambiguousScale: 0 }).communities.length, 2);
  assert.equal(detectCommunities(["a", "b"], ambiguous, { ambiguousScale: 1 }).communities.length, 1);
});

test("limits are explicit and invalid inputs are rejected", () => {
  assert.equal(detectCommunities(nodes, edges, { maxPasses: 1 }).truncated, true);
  assert.equal(detectCommunities(nodes, edges, { algorithm: "louvain", maxLevels: 1 }).truncated, true);
  assert.throws(() => detectCommunities(nodes, edges, { maxLevels: 1 }), /Louvain-only/);
  for (const resolution of [0, -1, NaN, Infinity]) assert.throws(() => detectCommunities(nodes, edges, { resolution }));
  assert.throws(() => detectCommunities(nodes, edges, { ambiguousScale: 2 }));
  assert.throws(() => detectCommunities(nodes, edges, { maxPasses: 0 }));
  assert.throws(() => detectCommunities(["a"], [{ from: "a", to: "missing" }]));
  assert.throws(() => detectCommunities(["a", "a"], []));
  assert.throws(() => detectCommunities(["a"], [{ from: "a", to: "a", weight: -1 }]));
});

test("native graph exposes snapshot-bound communities without changing directed traversal", () => {
  const graph = new NativeProjectGraph({ sourceSnapshot: "fixture", nodes: ["a", "b"].map(id => ({
    id, name: id, kind: "function", file: `${id}.ts`, startLine: 1, endLine: 1, sourceId: id,
  })), edges: [{ from: "a", to: "b", kind: "static-call", evidenceId: "call", qualification: "Static only", confidence: "ambiguous" }] });
  const first = graph.communities(graph.snapshot);
  first.communities[0].members.push("not-a-node");
  assert(!graph.communities(graph.snapshot).communities[0].members.includes("not-a-node"));
  assert.equal(graph.communities(graph.snapshot, { ambiguousScale: 0 }).communities.length, 2);
  assert.equal(graph.shortestPath("b", "a", graph.snapshot).status, "no-path");
  assert.throws(() => graph.communities("old"), /snapshot mismatch/);
});
