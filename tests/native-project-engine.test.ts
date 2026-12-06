import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { NativeProjectGraph, type GraphNode, type GraphEdge } from "../src/project-engine/graph.js";
import { buildNativeProjectEngine } from "../src/project-engine/build.js";

const node = (id: string, name = id): GraphNode => ({ id, name, file: `${id}.ts`,
  kind: "function", startLine: 1, endLine: 3, sourceId: `source:${id}` });
const edge = (from: string, to: string, kind = "static-call"): GraphEdge => ({ from, to, kind,
  evidenceId: `${from}:${to}:${kind}`, qualification: "Static candidate; dispatch unverified" });
function graph(nodes = [node("entry"), node("retry"), node("authorize"), node("other")],
  edges = [edge("entry", "retry"), edge("retry", "authorize")]) {
  return new NativeProjectGraph({ nodes, edges, sourceSnapshot: "captured-source" });
}

test("paths preserve direction, shortest route and evidence", () => {
  const g = graph();
  const result = g.shortestPath("entry", "authorize", g.snapshot);
  assert.equal(result.status, "found");
  assert.deepEqual(result.steps?.map(s => s.node.id), ["retry", "authorize"]);
  assert.equal(result.steps?.[0].edge.evidenceId, "entry:retry:static-call");
  assert.match(result.steps![0].edge.qualification, /unverified/);
  assert.equal(g.shortestPath("authorize", "entry", g.snapshot).status, "no-path");
  assert.equal(g.shortestPath("entry", "other", g.snapshot).status, "no-path");
  assert.equal(g.shortestPath("entry", "entry", g.snapshot).steps?.length, 0);
  const shortcut = graph(undefined, [edge("entry", "retry"), edge("retry", "authorize"), edge("entry", "authorize")]);
  assert.equal(shortcut.shortestPath("entry", "authorize", shortcut.snapshot).steps?.length, 1);
});

test("reverse impact excludes containment, handles cycles, and retains qualified paths", () => {
  const g = graph(undefined, [edge("entry", "retry"), edge("retry", "authorize"),
    edge("authorize", "retry"), edge("other", "authorize", "contains")]);
  const result = g.impact("authorize", g.snapshot);
  assert.deepEqual(result.hits?.map(h => [h.node.id, h.depth]), [["retry", 1], ["entry", 2]]);
  assert.equal(result.hits?.[1].steps[0].direction, "incoming");
  assert.equal(result.truncated, false);
  assert.deepEqual(g.impact("authorize", g.snapshot, { relations: ["contains"] }).hits?.map(h => h.node.id), ["other"]);
});

test("duplicate names refuse selection; exact IDs and missing references remain distinct", () => {
  const g = graph([node("a", "retry"), node("b", "retry"), node("c")], [edge("a", "c")]);
  assert.equal(g.resolve("retry", g.snapshot).status, "ambiguous");
  assert.equal(g.shortestPath("retry", "c", g.snapshot).status, "unresolved");
  assert.equal(g.impact("retry", g.snapshot).status, "unresolved");
  assert.equal(g.resolve("absent", g.snapshot).status, "missing");
  assert.equal(g.shortestPath("a", "c", g.snapshot).status, "found");
});

test("budgets report incomplete traversal rather than asserting absence", () => {
  const g = graph();
  for (const options of [{ maxDepth: 1 }, { maxNodes: 1 }, { maxEdges: 1 }]) {
    assert.equal(g.shortestPath("entry", "authorize", g.snapshot, options).status, "incomplete");
    assert.equal(g.impact("authorize", g.snapshot, options).truncated, true);
  }
  assert.throws(() => g.impact("authorize", g.snapshot, { maxDepth: -1 }), /integer/);
  assert.throws(() => g.shortestPath("entry", "authorize", g.snapshot, { maxEdges: Infinity }), /integer/);
  assert.equal(g.impact("authorize", g.snapshot, { maxDepth: 0 }).hits?.length, 0);
});

test("snapshots are order-independent, immutable and sensitive to source-only changes", () => {
  const nodes = [node("a"), node("b")], edges = [edge("a", "b")];
  const g = graph(nodes, edges);
  assert.equal(g.snapshot, graph([...nodes].reverse(), [...edges].reverse()).snapshot);
  assert.notEqual(g.snapshot, new NativeProjectGraph({ nodes, edges, sourceSnapshot: "new source" }).snapshot);
  nodes[0].name = "changed";
  edges[0].qualification = "changed";
  assert.equal(g.resolve("a", g.snapshot).status, "resolved");
  assert.match(g.shortestPath("a", "b", g.snapshot).steps![0].edge.qualification, /unverified/);
  assert.throws(() => g.resolve("a", "old snapshot"), /snapshot mismatch/);
  assert.equal(g.freshness, "unchecked");
});

test("invalid graphs are rejected and discovery includes test source", () => {
  assert.throws(() => graph([node("a"), node("a")], []), /Duplicate/);
  assert.throws(() => graph([node("a")], [edge("a", "missing")]), /Dangling/);
  assert.throws(() => graph([node("a"), node("b")], [{ ...edge("a", "b"), evidenceId: "" }]), /evidence/);
  const g = graph([{ ...node("test", "retry"), file: "tests/retry.test.ts" }, node("impl", "retry")], []);
  const found = g.search("retry", g.snapshot, 1);
  assert.equal(found.truncated, true);
  assert.equal(g.search("tests/retry", g.snapshot).nodes[0].id, "test");
});

test("native extraction reaches cross-file implementations and captured source without Python", async () => {
  const root = await mkdtemp(join(tmpdir(), "oma-native-engine-"));
  try {
    await writeFile(join(root, "authorize.ts"), "export function authorize(user:string){return user.length > 0;}\n");
    await writeFile(join(root, "retry.ts"), "import {authorize} from './authorize';\nexport function retry(){return authorize('user');}\n");
    await writeFile(join(root, "other.py"), "def unsupported(): return True\n");
    const engine = await buildNativeProjectEngine(root), g = engine.graph;
    const path = g.shortestPath("retry", "authorize", g.snapshot, { relations: ["static-call"] });
    assert.equal(path.status, "found");
    assert.equal(path.steps?.length, 1);
    const target = path.steps![0].node;
    assert.match(engine.inspect(target.id, g.snapshot).text, /user.length > 0/);
    assert.equal(g.impact("authorize", g.snapshot).hits?.[0].node.name, "retry");
    assert.equal(g.resolve("unsupported", g.snapshot).status, "missing");
    assert.match(engine.coverage.limitations[0], /Other languages/);
    assert.deepEqual((await readdir(root)).sort(), ["authorize.ts", "other.py", "retry.ts"]);
    await writeFile(join(root, "authorize.ts"), "export function authorize(user:string){return user.length > 1;}\n");
    const changed = await buildNativeProjectEngine(root);
    assert.notEqual(changed.graph.snapshot, g.snapshot);
    assert.match(engine.inspect(target.id, g.snapshot).text, /user.length > 0/);
    assert.throws(() => changed.inspect(target.id, g.snapshot), /snapshot mismatch/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
