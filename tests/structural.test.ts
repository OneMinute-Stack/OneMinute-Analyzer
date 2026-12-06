import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ChangeTracker } from "../src/changes/engine.js";
import { StructuralIntelligence } from "../src/structural/service.js";
import { digest } from "../src/structural/syntax.js";
async function fixture(
  fn: (
    root: string,
    t: ChangeTracker,
    s: StructuralIntelligence,
  ) => Promise<void>,
) {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "oma-structural-")),
  );
  const t = await ChangeTracker.open(root);
  try {
    await fn(root, t, new StructuralIntelligence(t.journal));
  } finally {
    await t.close();
    await rm(root, { recursive: true, force: true });
  }
}
const source =
  "export interface Order { id: string }\nexport type Key = string;\nexport function price<T>(n:number):number { return n+1; }\nexport class Service { constructor() {} run(x:number){return price(x)} }\nexport const tax = 1;\n";
test("structural facets, interfaces, aliases, calls and independently verified historical locations", () =>
  fixture(async (root, t, s) => {
    await writeFile(path.join(root, "a.ts"), source);
    await t.scan();
    await writeFile(
      path.join(root, "a.ts"),
      source
        .replace("id: string", "id: number")
        .replace("Key = string", "Key = number")
        .replace("n:number", "n:string")
        .replace("return n+1", "return Number(n)+2"),
    );
    const scan = await t.scan();
    const result = await s.compareChange(scan.changes[0].id);
    assert(result.nodes.some((n) => n.kind === "interface"));
    assert(result.nodes.some((n) => n.kind === "type-alias"));
    const modified = result.changes.find(
      (c) =>
        result.nodes.find((n) => n.id === c.after)?.name === "price" &&
        c.kind === "modified",
    )!;
    assert(modified.facets.includes("parameters"));
    assert(modified.facets.includes("body"));
    assert(result.callChanges.some((c) => c.kind === "added"));
    for (const n of result.nodes) {
      const text = t.journal.content(n.location.revisionId).toString("utf8");
      assert.equal(
        digest(text.slice(n.location.startOffset, n.location.endOffset)),
        n.location.contentHash,
      );
      assert.equal(digest(text), n.location.fileHash);
    }
    await rm(path.join(root, "a.ts"));
    assert.deepEqual(
      await new StructuralIntelligence(t.journal).compareChange(
        scan.changes[0].id,
      ),
      result,
    );
  }));
test("formatting, comments, directives and AST significant line breaks", () =>
  fixture(async (root, t, s) => {
    const file = path.join(root, "a.ts");
    await writeFile(file, "export function f(){ return 1; }\n");
    await t.scan();
    for (const [text, expected] of [
      ["export function f() {\r\n return 1;\r\n}\r\n", "formatting-only"],
      [
        "// explanation\nexport function f() {\r\n return 1;\r\n}\r\n",
        "comment-only",
      ],
      [
        "// @ts-ignore\nexport function f() {\r\n return 1;\r\n}\r\n",
        "directive-or-annotation",
      ],
      ["export function f(){return\n1;}", "structural"],
    ]) {
      await writeFile(file, text);
      const c = (await t.scan()).changes[0];
      assert.equal((await s.compareChange(c.id)).classification, expected);
    }
  }));
test("renames are candidates, duplicate declarations ambiguous, deleted/recreated declarations do not continue", () =>
  fixture(async (root, t, s) => {
    const file = path.join(root, "a.ts");
    await writeFile(file, "export function a(){return 1}");
    await t.scan();
    const old = t.journal.revisions("a.ts")[0].id;
    await writeFile(file, "export function b(){return 1}");
    const c = (await t.scan()).changes[0];
    assert(
      (await s.compareChange(c.id)).matches.some(
        (m) => m.status === "candidate",
      ),
    );
    await rm(file);
    await t.scan();
    await writeFile(file, "export function a(){return 1}");
    const recreated = (await t.scan()).changes[0];
    const result = await s.compareRevisions({
      beforeRevisionId: old,
      afterRevisionId: recreated.currentRevisionId,
    });
    assert(!result.matches.some((m) => m.status === "matched"));
    await writeFile(file, "function x(){} function x(){}");
    await t.scan();
    await writeFile(file, "function x(){return 1} function x(){}");
    const duplicate = (await t.scan()).changes[0];
    assert(
      (await s.compareChange(duplicate.id)).matches.some(
        (m) => m.status === "ambiguous",
      ),
    );
  }));
test("invalid syntax is partial; non-JS stays file diff; manifest dependencies are declarations", () =>
  fixture(async (root, t, s) => {
    await writeFile(path.join(root, "a.ts"), "function a(){}");
    await writeFile(path.join(root, "notes.py"), "x=1\n");
    await writeFile(
      path.join(root, "package.json"),
      '{"dependencies":{"lib":"1"}}',
    );
    await t.scan();
    await writeFile(path.join(root, "a.ts"), "function a( {");
    await writeFile(path.join(root, "notes.py"), "x=2\n");
    await writeFile(
      path.join(root, "package.json"),
      '{"dependencies":{"next":"2"}}',
    );
    for (const c of (await t.scan()).changes) {
      const r = await s.compareChange(c.id);
      if (c.path === "a.ts") assert.equal(r.classification, "unavailable");
      if (c.path === "notes.py") {
        assert.equal(r.classification, "unsupported-language");
        assert.equal(r.changes.length, 0);
      }
      if (c.path === "package.json") {
        assert.equal(r.dependencyChanges.length, 2);
        assert(r.nodes.every((n) => n.location.revisionId));
      }
    }
  }));
test("declaration reordering preserves named matches; JSX text and const/let remain significant", () =>
  fixture(async (root, t, s) => {
    const file = path.join(root, "a.tsx");
    await writeFile(
      file,
      "export const f = () => 1;\nexport function g(){return f()}\nconst view=<div> hello </div>;",
    );
    await t.scan();
    await writeFile(
      file,
      "export function g(){return f()}\nexport const f = () => 1;\nconst view=<div> hello </div>;",
    );
    const order = (await t.scan()).changes[0];
    const r = await s.compareChange(order.id);
    assert(
      r.matches.some(
        (m) =>
          m.status === "matched" &&
          r.nodes.find((n) => n.id === m.before)?.name === "g",
      ),
    );
    assert(
      r.edges.some(
        (e) => e.kind === "static-call" && e.resolution === "resolved",
      ),
    );
    await writeFile(
      file,
      "export function g(){return f()}\nexport const f = () => 1;\nlet view=<div>hello</div>;",
    );
    const significant = (await t.scan()).changes[0];
    assert.equal(
      (await s.compareChange(significant.id)).classification,
      "structural",
    );
  }));
test("nonconsecutive symbol deletion/recreation and scope gaps do not invent continuity", () =>
  fixture(async (root, t, s) => {
    const file = path.join(root, "a.ts");
    await writeFile(file, "export function f(){return 1}");
    await t.scan();
    const start = t.journal.revisions("a.ts")[0].id;
    await writeFile(file, "export const replacement=1;");
    await t.scan();
    await writeFile(file, "export function f(){return 1}");
    const again = (await t.scan()).changes[0];
    const compared = await s.compareRevisions({
      beforeRevisionId: start,
      afterRevisionId: again.currentRevisionId,
    });
    assert(
      !compared.matches.some(
        (m) =>
          m.status === "matched" &&
          compared.nodes.find((n) => n.id === m.before)?.name === "f",
      ),
    );
    await writeFile(path.join(root, ".gitignore"), "a.ts");
    await t.scan();
    await writeFile(path.join(root, ".gitignore"), "");
    await t.scan();
    const current = t.journal.revisions("a.ts").at(-1)!;
    const scoped = await s.compareRevisions({
      beforeRevisionId: again.currentRevisionId,
      afterRevisionId: current.id,
    });
    assert(scoped.coverage.limitations.some((x) => x.includes("lineage")));
    assert(!scoped.matches.some((m) => m.status === "matched"));
  }));
test("diagram JSON conforms to the exported schema and has valid graph endpoints", () =>
  fixture(async (root, t, s) => {
    const { Ajv } = await import("ajv");
    const { structuralResultSchema } =
      await import("../src/structural/schema.js");
    const validate = new Ajv().compile(structuralResultSchema);
    await writeFile(path.join(root, "a.ts"), source);
    await t.scan();
    await writeFile(
      path.join(root, "a.ts"),
      source.replace("return n+1", "return n+2"),
    );
    const change = (await t.scan()).changes[0];
    const result = await s.compareChange(change.id);
    assert(validate(result), JSON.stringify(validate.errors));
    const ids = new Set(result.nodes.map((n) => n.id));
    for (const e of result.edges) {
      assert(ids.has(e.source));
      if (e.target) assert(ids.has(e.target));
    }
  }));
test("cached results cannot be mutated through SDK output and budgets fail before wider analysis", () =>
  fixture(async (root, t, s) => {
    await writeFile(path.join(root, "a.ts"), source);
    await t.scan();
    await writeFile(
      path.join(root, "a.ts"),
      source.replace("return n+1", "return n+3"),
    );
    const c = (await t.scan()).changes[0];
    const expected = await s.compareChange(c.id);
    const mutated = await s.compareChange(c.id);
    mutated.nodes[0].name = "mutated";
    mutated.edges.length = 0;
    assert.deepEqual(await s.compareChange(c.id), expected);
    await assert.rejects(s.compareChange(c.id, { maxBytes: 1 }), /byte limit/);
  }));

test("malformed manifest dependency values remain exact diffs without invented declarations", () =>
  fixture(async (root, t, s) => {
    const file = path.join(root, "package.json");
    await writeFile(file, '{"name":"fixture","dependencies":{"valid":"1"}}');
    await t.scan();
    await writeFile(
      file,
      '{"name":"fixture","dependencies":{"valid":{},"new":"2"}}',
    );
    const scan = await t.scan();
    const result = await s.compareChange(scan.changes[0].id);
    assert.equal(result.classification, "unavailable");
    assert.deepEqual(result.dependencyChanges, []);
    assert(result.coverage.diagnostics.includes("Invalid historical manifest"));
    assert(result.exactDiff.currentContent?.includes('"valid":{}'));
  }));
