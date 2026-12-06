import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ChangeTracker } from "../src/changes/engine.js";
import { AgentCollector } from "../src/agents/collector.js";
import { connect } from "../src/agents/setup.js";
import { normalize } from "../src/agents/adapters.js";
import { deliver } from "../src/agents/delivery.js";
import { StructuralIntelligence } from "../src/structural/service.js";
const files: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "commerce",
    workspaces: ["apps/*", "packages/*"],
  }),
  "tsconfig.json": JSON.stringify({
    compilerOptions: {
      baseUrl: ".",
      paths: { "@domain/*": ["packages/domain/src/*"] },
    },
  }),
  "packages/domain/package.json": JSON.stringify({
    name: "@commerce/domain",
    dependencies: { "decimal.js": "10" },
  }),
  "packages/domain/src/order.ts":
    'export interface Order { subtotal:number }\nexport type Currency = "USD";\nexport function total(order:Order):number { return order.subtotal; }\n',
  "apps/api/package.json": JSON.stringify({
    name: "api",
    dependencies: { "@commerce/domain": "workspace:*" },
  }),
  "apps/api/src/checkout.ts":
    "import {total,Order} from '@domain/order'; export function checkout(o:Order){return total(o)}",
  "apps/web/package.json": JSON.stringify({
    name: "web",
    dependencies: { react: "19", "@commerce/domain": "workspace:*" },
  }),
  "apps/web/src/Cart.tsx":
    "import {total,Order} from '@domain/order'; export function Cart({order}:{order:Order}) { return <strong>{total(order)}</strong> }",
  "apps/web/src/bootstrap.tsx":
    "import {Cart} from './Cart'; export function render(){return Cart({order:{subtotal:4}})}",
};
export { files as monorepoFixture };
async function setup(
  fn: (
    root: string,
    t: ChangeTracker,
    c: AgentCollector,
    s: StructuralIntelligence,
    emit: (name: string, extra?: object) => Promise<void>,
  ) => Promise<void>,
) {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "oma-commerce-")),
  );
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  const t = await ChangeTracker.open(root);
  await t.scan();
  const c = new AgentCollector(t);
  const s = new StructuralIntelligence(t.journal);
  const install = await connect(root, "claude", "2.1.332");
  await c.start();
  const emit = async (name: string, extra: object = {}) => {
    const e = normalize(
      { hook_event_name: name, session_id: "fixture-session", ...extra },
      install,
    );
    await deliver(e, install, 0);
    await c.drain();
  };
  try {
    await fn(root, t, c, s, emit);
  } finally {
    await c.close();
    await t.close();
    await rm(root, { recursive: true, force: true });
  }
}
test("realistic monorepo task retains intermediate revisions, manual edits, unchanged callers and before/after impact", () =>
  setup(async (root, t, c, s, emit) => {
    await emit("UserPromptSubmit");
    const file = "packages/domain/src/order.ts";
    for (let n = 1; n <= 2; n++) {
      const content = files[file].replace(
        "return order.subtotal",
        `return order.subtotal + ${n}`,
      );
      const tool = {
        tool_name: "Write",
        tool_use_id: `write-${n}`,
        tool_input: { file_path: path.join(root, file), content },
      };
      await emit("PreToolUse", tool);
      await writeFile(path.join(root, file), content);
      await emit("PostToolUse", tool);
    }
    await writeFile(
      path.join(root, "apps/web/src/manual.ts"),
      "export const developerSetting = true;",
    );
    await t.scan();
    await c.drain();
    await emit("Stop");
    const task = c.store.tasks()[0];
    const result = await s.analyzeTask(task.id);
    assert.equal(result.transitions.length, 3);
    assert.equal(result.net.status, "available");
    const first = result.transitions.find((r) => r.inputs.changeId === 1)!;
    const affected = first.impact!.after.dependents.map(
      (d) => first.nodes.find((n) => n.id === d.nodeId)?.name,
    );
    assert(affected.includes("checkout"));
    assert(affected.includes("Cart"));
    assert(affected.includes("render"));
    const manual = result.transitions.find((r) =>
      r.nodes.some((n) => n.location.file === "apps/web/src/manual.ts"),
    )!;
    assert(
      (manual.attribution as any[]).every((a) => a.attribution === "unknown"),
    );
    const preserved = JSON.stringify(t.journal.changes());
    await rm(path.join(root, "apps"), { recursive: true });
    await rm(path.join(root, "packages"), { recursive: true });
    await rm(path.join(root, "tsconfig.json"));
    assert.deepEqual(
      await new StructuralIntelligence(t.journal).analyzeTask(task.id),
      result,
    );
    assert.equal(JSON.stringify(t.journal.changes()), preserved);
  }));
test("net revert is empty while all observed task transitions survive", () =>
  setup(async (root, t, c, s, emit) => {
    await emit("UserPromptSubmit");
    const file = "packages/domain/src/order.ts";
    await writeFile(
      path.join(root, file),
      files[file].replace("return order.subtotal", "return 0"),
    );
    await t.scan();
    await c.drain();
    await writeFile(path.join(root, file), files[file]);
    await t.scan();
    await c.drain();
    await emit("Stop");
    const result = await s.analyzeTask(c.store.tasks()[0].id);
    assert.equal(result.transitions.length, 2);
    assert.equal(result.net.status, "available");
    assert.equal(result.net.comparisons.length, 0);
  }));
test("missing boundaries withhold net; limits and cycles cannot imply verified impact", () =>
  setup(async (root, t, c, s, emit) => {
    await emit("UserPromptSubmit");
    await writeFile(
      path.join(root, "packages/domain/src/order.ts"),
      files["packages/domain/src/order.ts"].replace(
        "return order.subtotal",
        "return 0",
      ),
    );
    const changed = (await t.scan()).changes[0];
    await c.drain();
    const task = await s.analyzeTask(c.store.tasks()[0].id);
    assert.equal(task.net.status, "unavailable");
    const change = await s.compareChange(changed.id, { maxImpactDepth: 0 });
    assert(change.impact!.after.truncated);
    assert.equal(change.runtimeImpact, "not-verified");
  }));
test("manifest dependency change links only package-owned importers and retains historical declaration evidence", () =>
  setup(async (root, t, c, s) => {
    await writeFile(
      path.join(root, "packages/domain/src/decimal.ts"),
      "import Decimal from 'decimal.js'; export const decimal = Decimal;",
    );
    await t.scan();
    await writeFile(
      path.join(root, "packages/domain/package.json"),
      JSON.stringify({
        name: "@commerce/domain",
        dependencies: { "decimal.js": "11", zod: "4" },
      }),
    );
    const change = (await t.scan()).changes[0];
    const result = await s.compareChange(change.id);
    assert.equal(result.dependencyChanges.length, 2);
    assert(result.nodes.some((n) => n.kind === "dependency"));
    assert(result.impact!.after.dependents.length > 0);
    assert(result.relationshipChanges.length > 0);
  }));
test("dependency cycles terminate with evidence-backed paths and unique visited nodes", () =>
  setup(async (root, t, c, s) => {
    await writeFile(
      path.join(root, "packages/domain/src/a.ts"),
      "import {b} from './b'; export function a(){return b()}",
    );
    await writeFile(
      path.join(root, "packages/domain/src/b.ts"),
      "import {a} from './a'; export function b(){return a()}",
    );
    await t.scan();
    await writeFile(
      path.join(root, "packages/domain/src/a.ts"),
      "import {b} from './b'; export function a(){return b()+1}",
    );
    const change = (await t.scan()).changes[0];
    const result = await s.compareChange(change.id);
    const ids = result.impact!.after.dependents.map((n) => n.nodeId);
    assert.equal(ids.length, new Set(ids).size);
    assert(ids.length < 20);
    for (const n of result.impact!.after.dependents)
      assert(n.path.every((id) => result.edges.some((e) => e.id === id)));
  }));
test("historical config changes invalidate resolution for unchanged callers in task net results", () =>
  setup(async (root, t, c, s, emit) => {
    await writeFile(
      path.join(root, "packages/domain/src/alternate.ts"),
      files["packages/domain/src/order.ts"],
    );
    await t.scan();
    await emit("UserPromptSubmit");
    await writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@domain/order": ["packages/domain/src/alternate.ts"] },
        },
      }),
    );
    await t.scan();
    await c.drain();
    await emit("Stop");
    const result = await s.analyzeTask(c.store.tasks()[0].id);
    assert.equal(result.net.status, "available");
    const caller = result.net.comparisons.find(
      (x) =>
        x.nodes.some((n) => n.name === "checkout") &&
        x.relationshipChanges.length,
    );
    assert(caller);
    assert(caller.impact!.after.directlyModifiedDependencies.length > 0);
  }));
