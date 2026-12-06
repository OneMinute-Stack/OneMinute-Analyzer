import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, rename } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ChangeTracker } from "../src/changes/engine.js";
import { StructuralIntelligence } from "../src/structural/service.js";
import { ChangeKnowledge } from "../src/knowledge/context.js";
import { KnowledgeStore } from "../src/knowledge/store.js";
import { fixtureKnowledge } from "./fixtures/knowledge-fixture.mjs";
import type { ProjectExplanation } from "../src/explanation/types.js";
const original = "export function price(n:number){return n*2;}\n";
async function setup(
  fn: (
    root: string,
    t: ChangeTracker,
    s: StructuralIntelligence,
  ) => Promise<void>,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "oma-knowledge-"));
  const t = await ChangeTracker.open(root);
  try {
    await writeFile(path.join(root, "price.ts"), original);
    await writeFile(
      path.join(root, "caller.ts"),
      "import {price} from './price'; export function checkout(){return price(3)}\n",
    );
    await t.scan();
    await fn(root, t, new StructuralIntelligence(t.journal));
  } finally {
    await t.close();
    await rm(root, { recursive: true, force: true });
  }
}
const graphFor = (t: ChangeTracker, r: any) =>
  fixtureKnowledge(t.journal, r.nodes, [
    ["price", "Pricing", "Calculate an order price"],
    ["checkout", "Checkout", "Use the quoted price during checkout"],
  ]) as ProjectExplanation;
test("source changes invalidate direct evidence and identify unchanged dependent features without changing knowledge", () =>
  setup(async (root, t, s) => {
    await writeFile(
      path.join(root, "price.ts"),
      original.replace("n*2", "n*3"),
    );
    const scan = await t.scan();
    const r = await s.compareChange(scan.changes[0].id);
    const graph = graphFor(t, r),
      saved = JSON.stringify(graph);
    const service = new ChangeKnowledge(
      t.journal,
      graph,
      r.inputs.beforeSnapshotId!,
    );
    const p = service.project(r);
    assert.equal(
      p.assessments[0].validity.find((v) => v.evidenceId.endsWith("price"))
        ?.source,
      "changed",
    );
    assert.equal(
      p.assessments[0].features.find((f) => f.id.endsWith("checkout"))?.effect,
      "potential-dependent",
    );
    assert.equal(JSON.stringify(graph), saved);
    assert(p.context.facts.changes.length);
    assert(
      Object.values(p.context.citations).some((c) =>
        c.excerpt?.includes("n*3"),
      ),
    );
    for (const c of p.citations)
      assert.equal(
        service.resolveCitation(c),
        t.journal
          .content(c.location.revisionId)
          .toString("utf8")
          .slice(c.location.startOffset, c.location.endOffset),
      );
    assert.throws(() =>
      service.resolveCitation({ ...p.citations[0], id: "bad" }),
    );
    await rm(path.join(root, "price.ts"));
    assert.deepEqual(service.project(r).context, p.context);
  }));
test("moved text retains source evidence but never asserts unchanged semantic behavior", () =>
  setup(async (root, t, s) => {
    await writeFile(path.join(root, "price.ts"), "// heading\n" + original);
    const scan = await t.scan();
    const r = await s.compareChange(scan.changes[0].id);
    const p = new ChangeKnowledge(
      t.journal,
      graphFor(t, r),
      r.inputs.beforeSnapshotId!,
    ).project(r);
    assert.equal(p.assessments[0].validity[0].source, "moved");
    assert.equal(p.context.policy.semanticEquivalence, "not-assessed");
  }));
test("tiny budgets preserve all direct change identities and report omitted source; append-only assessments survive restart", () =>
  setup(async (root, t, s) => {
    await writeFile(
      path.join(root, "price.ts"),
      original.replace("n*2", "n*4"),
    );
    const scan = await t.scan(),
      r = await s.compareChange(scan.changes[0].id);
    const graph = graphFor(t, r),
      service = new ChangeKnowledge(t.journal, graph);
    const a = service.project(r),
      b = service.project(r, {
        maxBytes: 1,
        maxRelated: 0,
        maxExcerptCharacters: 1,
      });
    assert.deepEqual(b.context.facts.changes, a.context.facts.changes);
    assert(b.context.coverage.budgetExceeded);
    assert(b.omittedContext.some((o) => o.kind === "source-excerpt"));
    assert(b.metrics.estimatedInputUnits > 0);
    const db = path.join(root, "derived.sqlite");
    let store = new KnowledgeStore(db);
    const id = store.save(a, graph);
    store.save(a, graph);
    store.close();
    store = new KnowledgeStore(db);
    assert.deepEqual(store.get(id).context, a.context);
    assert.equal(
      service.resolveCitation(store.citation(a.citations[0].id)),
      service.resolveCitation(a.citations[0]),
    );
    store.close();
  }));
test("consecutive changes, removals, reverts, new modules and incomplete knowledge stay conservative", () =>
  setup(async (root, t, s) => {
    await writeFile(
      path.join(root, "price.ts"),
      original.replace("n*2", "n*4"),
    );
    let scan = await t.scan();
    let r = await s.compareChange(scan.changes[0].id);
    const graph = graphFor(t, r),
      service = new ChangeKnowledge(t.journal, graph);
    await writeFile(
      path.join(root, "price.ts"),
      original.replace("n*2", "n*5"),
    );
    scan = await t.scan();
    r = await s.compareChange(scan.changes[0].id);
    assert.equal(
      service.project(r).assessments[0].validity[0].source,
      "unknown",
    );
    await writeFile(path.join(root, "price.ts"), original);
    scan = await t.scan();
    r = await s.compareChange(scan.changes[0].id);
    assert.equal(
      service.project(r).assessments[0].validity[0].source,
      "unchanged",
    );
    await rm(path.join(root, "price.ts"));
    scan = await t.scan();
    r = await s.compareChange(scan.changes[0].id);
    assert.equal(
      service.project(r).assessments[0].validity[0].source,
      "removed",
    );
    await writeFile(
      path.join(root, "new-module.ts"),
      "export function reward(){return 1}",
    );
    scan = await t.scan();
    r = await s.compareChange(scan.changes[0].id);
    const p = service.project(r);
    assert(p.assessments[0].unowned.some((n) => n.file === "new-module.ts"));
    assert(p.context.facts.changes.length);
    const empty = new ChangeKnowledge(t.journal).project(r);
    assert.equal(empty.assessments[0].features.length, 0);
    assert(empty.context.coverage.incomplete);
  }));
test("changed import resolution and unbound original knowledge never get semantic retain guarantees", () =>
  setup(async (root, t, s) => {
    await writeFile(
      path.join(root, "other.ts"),
      "export function price(n:number){return n*9}",
    );
    await t.scan();
    await writeFile(
      path.join(root, "caller.ts"),
      "import {price} from './other'; export function checkout(){return price(3)}\n",
    );
    const scan = await t.scan(),
      r = await s.compareChange(scan.changes[0].id);
    const p = new ChangeKnowledge(t.journal, graphFor(t, r)).project(r);
    assert(p.assessments[0].validity.some((v) => v.context === "changed"));
    assert(p.context.facts.dependencies.length);
  }));

test("unclassified top-level changes are represented even when a named function changes too", () =>
  setup(async (root, t, s) => {
    await writeFile(
      path.join(root, "price.ts"),
      original + "let hidden = 1;\n",
    );
    await t.scan();
    await writeFile(
      path.join(root, "price.ts"),
      original.replace("n*2", "n*3") + "let hidden = 2;\n",
    );
    const scan = await t.scan(),
      r = await s.compareChange(scan.changes[0].id);
    const p = new ChangeKnowledge(t.journal).project(r);
    assert(
      p.context.facts.changes.some(
        (c: any) => c.kind === "changed-source-range",
      ),
    );
    assert(
      Object.values(p.context.citations).some((c) =>
        c.excerpt?.includes("hidden = 2"),
      ),
    );
  }));
test("existing hierarchy routes review without inventing ownership for new declarations", () =>
  setup(async (root, t, s) => {
    await writeFile(
      path.join(root, "price.ts"),
      original.replace("n*2", "n*3") +
        "export function newReward(){return 1}\n",
    );
    const scan = await t.scan(),
      r = await s.compareChange(scan.changes[0].id),
      graph = graphFor(t, r);
    const parent = {
      ...graph.nodes[0],
      id: "parent",
      parentId: graph.application.id,
      evidenceIds: [],
      childIds: [graph.nodes[0].id],
    };
    graph.nodes[0].parentId = parent.id;
    graph.nodes.push(parent);
    const p = new ChangeKnowledge(t.journal, graph).project(r);
    assert(p.assessments[0].refreshPlan.review.includes("parent"));
    const reward = r.nodes.find(
      (n) => n.side === "after" && n.name === "newReward",
    )!;
    assert(p.assessments[0].unowned.some((n) => n.nodeId === reward.id));
    const store = new KnowledgeStore(path.join(root, "validity.sqlite"));
    assert.throws(() => store.save({ ...p, id: "tampered" }, graph));
    store.save(p, graph);
    store.close();
  }));
test("reverted task projection retains distinct revision occurrences and an empty reliable net view", () =>
  setup(async (root, t, s) => {
    await writeFile(
      path.join(root, "price.ts"),
      original.replace("n*2", "n*7"),
    );
    let scan = await t.scan();
    const first = await s.compareChange(scan.changes[0].id);
    await writeFile(path.join(root, "price.ts"), original);
    scan = await t.scan();
    const second = await s.compareChange(scan.changes[0].id);
    const service = new ChangeKnowledge(t.journal, graphFor(t, first));
    const p = service.project({
      schemaVersion: 1,
      task: { id: "fixture-task", state: "completed" },
      associationWatermark: 0,
      associations: [],
      transitions: [first, second],
      net: {
        status: "available",
        reason: null,
        beforeSnapshotId: first.inputs.beforeSnapshotId,
        afterSnapshotId: second.inputs.afterSnapshotId,
        comparisons: [],
        scopeChanges: [],
      },
      semanticEquivalence: "not-assessed",
      runtimeImpact: "not-verified",
      coverage: {
        status: "partial",
        limitations: ["Synthetic task envelope for projection validation"],
        diagnostics: [],
      },
    });
    assert.equal(p.context.facts.comparisons.length, 2);
    assert(
      p.citations.some(
        (c) => c.location.revisionId === first.inputs.beforeRevisionId,
      ),
    );
    assert(
      p.citations.some(
        (c) => c.location.revisionId === second.inputs.afterRevisionId,
      ),
    );
    for (const c of Object.values(p.context.citations))
      if (c.excerptRef)
        assert(p.context.citations[c.excerptRef]?.excerpt !== undefined);
    assert.equal(p.assessments[1].validity[0].source, "unchanged");
  }));

test("a qualified observed file rename preserves moved source evidence rather than reporting removal", () =>
  setup(async (root, t, s) => {
    await rename(path.join(root, "price.ts"), path.join(root, "renamed.ts"));
    const scan = await t.scan();
    const change = scan.changes.find((c) => c.type === "renamed");
    assert(change);
    const r = await s.compareChange(change.id),
      graph = graphFor(t, r);
    const p = new ChangeKnowledge(t.journal, graph).project(r);
    assert.equal(
      p.assessments[0].validity.find((v) => v.evidenceId.endsWith("price"))
        ?.source,
      "moved",
    );
  }));
