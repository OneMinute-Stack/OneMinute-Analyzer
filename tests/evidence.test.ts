import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { buildEvidenceIndex, analyzeProject } from "../src/index.js";
async function fixture(
  files: Record<string, string>,
  check: (root: string) => Promise<void>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "oneminute-evidence-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      const full = path.join(root, name);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content);
    }
    await check(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
test("indexes JS/TS declarations, signatures, local imports, references and static calls without altering analysis", async () =>
  fixture(
    {
      "tsconfig.json":
        '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}',
      "src/lib.ts": `export function greet(name: string): string { return name; }
export class Greeter {
 constructor(public prefix: string) {}
 hello(name: string) { return greet(name); }
 static create() { return new Greeter('hi'); }
 get label() { return this.prefix; }
 set label(value: string) { this.prefix = value; }
}
export function overloaded(value: string): string;
export function overloaded(value: number): number;
export function overloaded(value: any) { return value; }
`,
      "src/barrel.ts": "export {greet as welcome} from './lib';",
      "src/main.ts": `import {welcome as say} from './barrel';
import {Greeter, overloaded} from '@/lib';
import * as lib from './lib';
const alias = say;
export const run = (value: string) => {
 const instance = new Greeter('hello');
 instance.hello(value);
 Greeter.create();
 lib.greet(value);
 overloaded(value);
 return alias(value);
};
run('test');
`,
      "helper.js": `const obj = { execute(input) { return input; } };
const arrow = (x) => obj.execute(x);
arrow(1);
(function immediate() { arrow(2); })();
`,
    },
    async (root) => {
      const before = await analyzeProject(root);
      const result = await buildEvidenceIndex(root),
        { index } = result;
      const symbols = index.symbols;
      assert.ok(
        symbols.some((s) => s.kind === "class" && s.name === "Greeter"),
      );
      assert.ok(symbols.some((s) => s.kind === "constructor"));
      assert.ok(symbols.some((s) => s.kind === "getter" && s.name === "label"));
      assert.ok(symbols.some((s) => s.kind === "setter" && s.name === "label"));
      assert.ok(
        symbols
          .find((s) => s.name === "greet")
          ?.signature.includes("name: string"),
      );
      for (const callee of [
        "say",
        "alias",
        "instance.hello",
        "Greeter.create",
        "lib.greet",
        "overloaded",
        "run",
        "obj.execute",
        "arrow",
      ]) {
        if (callee === "say") continue;
        assert.ok(
          index.calls.some(
            (c) => c.callee === callee && c.resolution === "resolved",
          ),
          `${callee} should resolve`,
        );
      }
      const target = index.symbols.find((s) => s.name === "greet")!;
      assert.ok(
        index.calls.some(
          (c) => c.callee === "alias" && c.targetId === target.id,
        ),
      );
      assert.ok(
        index.references.some(
          (r) => r.name === "say" && r.targetId === target.id,
        ),
      );
      const constructed = index.calls.find((c) => c.kind === "construct")!;
      assert.equal(
        symbols.find((s) => s.id === constructed.targetId)?.kind,
        "constructor",
      );
      const overload = index.calls.find((c) => c.callee === "overloaded")!;
      assert.equal(
        symbols.find((s) => s.id === overload.targetId)?.hasBody,
        true,
      );
      assert.equal(index.calls.find((c) => c.callee === "run")?.callerId, null);
      assert.equal(
        symbols.find(
          (s) =>
            s.id === index.calls.find((c) => c.callee === "alias")?.callerId,
        )?.name,
        "run",
      );
      const all = [
        ...index.files,
        ...symbols,
        ...index.references,
        ...index.calls,
      ];
      assert.equal(new Set(all.map((e) => e.id)).size, all.length);
      for (const e of all) {
        const excerpt = result.getExcerpt(e.id);
        assert.equal(hash(excerpt), e.contentHash);
        assert.ok(e.startLine >= 1 && e.endLine >= e.startLine);
        assert.equal(
          e.fileHash,
          index.files.find((f) => f.file === e.file)?.contentHash,
        );
      }
      const after = await analyzeProject(root);
      assert.deepEqual(
        { ...before, analyzedAt: "" },
        { ...after, analyzedAt: "" },
      );
      assert.deepEqual((await buildEvidenceIndex(root)).index, index);
    },
  ));
test("IDs survive unrelated leading lines and excerpts remain bound to the captured snapshot", async () =>
  fixture(
    {
      "a.ts": "export function run(value: number) { return value; }\nrun(1);\n",
    },
    async (root) => {
      const first = await buildEvidenceIndex(root),
        old = first.index.symbols[0];
      await writeFile(
        path.join(root, "a.ts"),
        "// extra line\n\nexport function run(value: number) { return value; }\nrun(1);\n",
      );
      const second = await buildEvidenceIndex(root);
      assert.equal(old.id, second.index.symbols[0].id);
      assert.equal(old.contentHash, second.index.symbols[0].contentHash);
      assert.notEqual(old.fileHash, second.index.symbols[0].fileHash);
      assert.equal(second.index.symbols[0].startLine, 3);
      assert.equal(first.index.calls[0].id, second.index.calls[0].id);
      await writeFile(
        path.join(root, "a.ts"),
        "export function run(value: number) { return value + 1; }",
      );
      const third = await buildEvidenceIndex(root);
      assert.equal(old.id, third.index.symbols[0].id);
      assert.notEqual(old.contentHash, third.index.symbols[0].contentHash);
      assert.equal(
        first.getExcerpt(old.id),
        "export function run(value: number) { return value; }",
      );
      assert.throws(
        () => first.getExcerpt("../../etc/passwd"),
        /Unknown evidence ID/,
      );
    },
  ));
test("does not turn dynamic receivers, optional calls, computed calls or external code into verified call edges", async () =>
  fixture(
    {
      "a.ts": `import external from 'not-installed';
class Worker { work() { return 1; } }
function invoke(worker: Worker, callback: () => void, key: string) {
 worker.work(); callback(); external(); worker[key]();
 const known = new Worker(); known?.work();
}
declare function ambient(): void;
ambient();
let changing = () => 1; changing();
`,
    },
    async (root) => {
      const { index } = await buildEvidenceIndex(root);
      for (const callee of [
        "worker.work",
        "callback",
        "external",
        "worker[key]",
        "known?.work",
        "ambient",
        "changing",
      ])
        assert.ok(
          index.calls.some(
            (c) =>
              c.callee === callee &&
              c.resolution === "unresolved" &&
              !c.targetId &&
              c.reason,
          ),
          callee,
        );
      assert.equal(index.files.length, 1);
    },
  ));
test("honors scanner exclusions, reports syntax errors, supports empty and JSX projects", async () =>
  fixture(
    {
      ".gitignore": "ignored/\n",
      "ignored/skip.ts": "function secret(){}",
      "node_modules/lib/a.ts": "function dependency(){}",
      "dist/out.js": "function built(){}",
      "app.tsx":
        "export default function App() { const nested = () => null; return <div>{nested()}</div>; }",
      "broken.ts": "export function broken( {",
    },
    async (root) => {
      const { index } = await buildEvidenceIndex(root);
      assert.deepEqual(
        index.files.map((f) => f.file),
        ["app.tsx", "broken.ts"],
      );
      assert.ok(index.warnings.some((w) => w.includes("syntax diagnostic")));
      assert.ok(index.symbols.some((s) => s.name === "nested"));
      assert.ok(index.calls.some((c) => c.callee === "nested" && c.targetId));
      await fixture({}, async (empty) => {
        assert.deepEqual((await buildEvidenceIndex(empty)).index, {
          version: 1,
          files: [],
          symbols: [],
          references: [],
          calls: [],
          warnings: [],
        });
      });
    },
  ));

test("resolves direct CommonJS exports and literal requires, with no execution", async () =>
  fixture(
    {
      "lib.cjs": "exports.hello = function hello() { return 1; };",
      "default.cjs": "module.exports = function greet() { return 2; };",
      "object.cjs": "function work() { return 3; } module.exports = {work};",
      "main.cjs": `const lib = require('./lib.cjs');
const {hello: renamed} = require('./lib.cjs');
const greet = require('./default.cjs');
const obj = require('./object.cjs');
lib.hello(); renamed(); greet(); obj.work();
throw new Error('Must not execute project code');`,
    },
    async (root) => {
      const { index } = await buildEvidenceIndex(root);
      for (const callee of ["lib.hello", "renamed", "greet", "obj.work"])
        assert.ok(
          index.calls.some(
            (c) => c.callee === callee && c.resolution === "resolved",
          ),
          JSON.stringify(
            index.calls.map((c) => [c.callee, c.resolution, c.reason]),
          ),
        );
    },
  ));
test("ambiguous CommonJS exports and aliases of dynamic methods do not get call targets", async () =>
  fixture(
    {
      "lib.js": "exports.work = () => 1; if (flag) exports.work = () => 2;",
      "main.js": "const lib=require('./lib'); lib.work();",
      "dynamic.ts":
        "class X { method() {} } function run(x: X) { const alias=x.method; alias(); } declare class Ambient {} new Ambient();",
    },
    async (root) => {
      const { index } = await buildEvidenceIndex(root);
      for (const callee of ["lib.work", "alias", "Ambient"])
        assert.ok(
          index.calls.some(
            (c) => c.callee === callee && c.resolution === "unresolved",
          ),
          callee,
        );
    },
  ));

test("source ranges handle CRLF and Unicode; nested symbols and declaration-only calls stay accurate", async () =>
  fixture(
    {
      "a.ts":
        '// 🧭\r\nexport function outer() {\r\n function nested(value = "é") { return value; }\r\n return nested();\r\n}\r\n',
      "types.d.ts": "export declare function unavailable(): void;",
      "main.ts": "import {unavailable} from './types'; unavailable();",
    },
    async (root) => {
      const result = await buildEvidenceIndex(root),
        { index } = result;
      const outer = index.symbols.find((s) => s.name === "outer")!,
        nested = index.symbols.find((s) => s.name === "nested")!;
      assert.equal(nested.parentId, outer.id);
      assert.equal(outer.startLine, 2);
      assert.equal(outer.endLine, 5);
      assert.equal(nested.startLine, 3);
      assert.equal(nested.endLine, 3);
      assert.equal(
        result.getExcerpt(nested.id),
        'function nested(value = "é") { return value; }',
      );
      assert.equal(
        index.calls.find((c) => c.callee === "nested")?.callerId,
        outer.id,
      );
      assert.equal(
        index.calls.find((c) => c.callee === "unavailable")?.resolution,
        "unresolved",
      );
      const serialized = JSON.parse(JSON.stringify(index));
      assert.equal(serialized.version, 1);
      assert.ok(!JSON.stringify(index).includes("return nested()"));
    },
  ));

test("constructor links do not treat arrow functions as constructable", async () =>
  fixture(
    {
      "a.ts":
        "const arrow = () => 1; new arrow(); function Factory() {} new Factory();",
    },
    async (root) => {
      const { index } = await buildEvidenceIndex(root);
      assert.equal(
        index.calls.find((c) => c.callee === "arrow")?.resolution,
        "unresolved",
      );
      assert.equal(
        index.calls.find((c) => c.callee === "Factory")?.resolution,
        "resolved",
      );
    },
  ));
