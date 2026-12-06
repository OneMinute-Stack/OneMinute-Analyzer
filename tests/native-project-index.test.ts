import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, rename, stat, utimes, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChangeJournal } from "../src/changes/store.js";
import { NativeProjectIndex } from "../src/project-engine/store.js";
import { buildNativeProjectEngine } from "../src/project-engine/build.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

async function fixture(t: import("node:test").TestContext) {
  const base = await mkdtemp(join(tmpdir(), "oma-native-index-")), root = join(base, "project");
  await mkdir(root);
  await writeFile(join(root, "a.ts"), "export function target(){return 1;}\n");
  await writeFile(join(root, "b.ts"), "import {target} from './a'; export function caller(){return target();}\n");
  const filename = join(base, "journal.sqlite");
  const journals: ChangeJournal[] = [];
  const open = (version?: string) => {
    const journal = new ChangeJournal(filename, false); journals.push(journal);
    return { journal, index: new NativeProjectIndex(journal, root, version) };
  };
  t.after(async () => { for (const j of journals) if (j.db.open) j.close(); await rm(base, { recursive: true, force: true }); });
  return { root, base, open };
}

test("unchanged checkpoint survives restart, skips extraction and reuses journal blobs", async t => {
  const f = await fixture(t), first = f.open();
  const initial = await first.index.refresh();
  assert.equal(initial.extraction, "full");
  const count = first.journal.db.prepare("SELECT count(*) n FROM blobs").get();
  const target = initial.graph.resolve("target", initial.graph.snapshot);
  assert.equal(target.status, "resolved");
  first.index.close(); first.journal.close();
  const next = f.open(), reused = await next.index.refresh();
  assert.equal(reused.cache, "hit");
  assert.equal(reused.extraction, "none");
  assert.equal(reused.generation, initial.generation);
  assert.equal(reused.graph.snapshot, initial.graph.snapshot);
  assert.deepEqual(next.journal.db.prepare("SELECT count(*) n FROM blobs").get(), count);
  if (target.status === "resolved") assert.match(reused.inspect(target.node.id, reused.graph.snapshot).text, /return 1/);
  const manifest=JSON.parse(await readFile(join(next.index.storageDirectory,'current.json'),'utf8'));
  const payload=await readFile(join(next.index.storageDirectory,'checkpoints',manifest.checkpoint+'.bin'));
  assert(!payload.includes("return 1"));
  assert.equal((await next.index.status()).status, "current");
});

test("content edits with preserved timestamps invalidate; mtime-only edits do not", async t => {
  const f = await fixture(t), { index } = f.open();
  const initial = await index.refresh(), file = join(f.root, "a.ts"), original = await stat(file);
  await utimes(file, original.atime, new Date(Date.now() + 60000));
  assert.equal((await index.refresh()).cache, "hit");
  await writeFile(file, "export function target(){return 2;}\n");
  await utimes(file, original.atime, original.mtime);
  assert.equal((await index.status()).status, "stale");
  const updated = await index.refresh();
  assert.equal(updated.extraction, "incremental");
  assert(updated.changedFiles.includes("a.ts"));
  assert.notEqual(updated.graph.snapshot, initial.graph.snapshot);
  assert.equal(updated.graph.shortestPath("caller", "target", updated.graph.snapshot).status, "found");
  const old = initial.graph.resolve("target", initial.graph.snapshot);
  if (old.status === "resolved") assert.match(initial.inspect(old.node.id, initial.graph.snapshot).text, /return 1/);
});

test("add/delete/rename refresh matches a full rebuild and drops obsolete nodes", async t => {
  const f = await fixture(t), { index } = f.open();
  await index.refresh();
  await writeFile(join(f.root, "c.ts"), "export function added(){return 3;}\n");
  await rename(join(f.root, "a.ts"), join(f.root, "renamed.ts"));
  await writeFile(join(f.root, "b.ts"), "import {target} from './renamed'; export function caller(){return target();}\n");
  let result = await index.refresh();
  assert.equal(result.graph.snapshot, (await buildNativeProjectEngine(f.root)).graph.snapshot);
  assert.equal(result.graph.resolve("added", result.graph.snapshot).status, "resolved");
  assert.equal(result.graph.shortestPath("caller", "target", result.graph.snapshot).status, "found");
  await rm(join(f.root, "c.ts"));
  result = await index.refresh();
  assert.equal(result.graph.resolve("added", result.graph.snapshot).status, "missing");
  assert.equal(result.graph.snapshot, (await buildNativeProjectEngine(f.root)).graph.snapshot);
});

test("extractor version changes, force and corrupt checkpoints rebuild rather than serve cache", async t => {
  const f = await fixture(t), first = f.open("extractor-v1");
  await first.index.refresh();
  const next = f.open("extractor-v2");
  assert.equal((await next.index.status()).status, "stale");
  assert.equal((await next.index.refresh()).cache, "miss");
  assert.equal((await next.index.refresh(true)).cache, "miss");
  const manifest=JSON.parse(await readFile(join(next.index.storageDirectory,'current.json'),'utf8'));
  await writeFile(join(next.index.storageDirectory,'checkpoints',manifest.checkpoint+'.bin'),'broken');
  assert.equal((await next.index.status()).status, "unknown");
  assert.equal((await next.index.refresh()).extraction, "full");
});

test("failed source persistence preserves the published graph", async t => {
  const f = await fixture(t), { index, journal } = f.open();
  const before = await index.refresh();
  const blobs = journal.db.prepare("SELECT count(*) n FROM blobs").get();
  await writeFile(join(f.root, "a.ts"), "export function target(){return 9;}\n");
  journal.db.exec("CREATE TRIGGER fail_graph BEFORE INSERT ON blobs BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;");
  await assert.rejects(index.refresh(), /fixture failure/);
  assert.equal(index.generation(), before.generation);
  assert.deepEqual(journal.db.prepare("SELECT count(*) n FROM blobs").get(), blobs);
  assert.equal((await index.status()).status, "stale");
  journal.db.exec("DROP TRIGGER fail_graph");
  assert.equal((await index.refresh()).generation, before.generation + 1);
});

test("project identity is enforced and serial refreshes do not republish unchanged graphs", async t => {
  const f = await fixture(t), { index, journal } = f.open();
  const [a, b] = await Promise.all([index.refresh(), index.refresh()]);
  assert.equal(a.generation, b.generation);
  assert.equal(b.cache, "hit");
  const other = join(f.base, "other"); await mkdir(other);
  assert.throws(() => new NativeProjectIndex(journal, other), /another project/);
  index.close();
  await assert.rejects(index.refresh(), /closed/);
});

test("warm updates parse only changed files and reconcile unchanged callers against new exports", async t => {
  const f = await fixture(t), { index } = f.open();
  const first = await index.refresh();
  assert.deepEqual(first.parsing.parsedFiles, ["a.ts", "b.ts"]);
  await writeFile(join(f.root, "a.ts"), "export function replacement(){return 2;}\n");
  const updated = await index.refresh();
  assert.deepEqual(updated.parsing.parsedFiles, ["a.ts"]);
  assert.deepEqual(updated.parsing.reusedFiles, ["b.ts"]);
  assert.deepEqual(updated.parsing.extractedFiles, ["a.ts"]);
  assert.deepEqual(updated.parsing.reusedExtractionFiles, ["b.ts"]);
  assert.equal(updated.graph.resolve("target", updated.graph.snapshot).status, "missing");
  assert.equal(updated.graph.snapshot, (await buildNativeProjectEngine(f.root)).graph.snapshot);
  await writeFile(join(f.root, "a.ts"), "export function target(){return 3;}\n");
  const restored = await index.refresh();
  assert.equal(restored.graph.shortestPath("caller", "target", restored.graph.snapshot).status, "found");
  assert.equal(restored.graph.snapshot, (await buildNativeProjectEngine(f.root)).graph.snapshot);
  assert.deepEqual((await index.refresh(true)).parsing.parsedFiles, ["a.ts", "b.ts"]);
});

test("cold updates reparse syntax and restore unchanged facts; deleted and renamed files are not reused", async t => {
  const f = await fixture(t), first = f.open();
  await first.index.refresh(); first.index.close(); first.journal.close();
  await writeFile(join(f.root, "a.ts"), "export function target(){return 4;}\n");
  const { index } = f.open();
  const restored = await index.refresh();
  assert.deepEqual(restored.parsing.parsedFiles, ["a.ts", "b.ts"]);
  assert.deepEqual(restored.parsing.restoredFiles, ["b.ts"]);
  assert.equal(restored.graph.snapshot, (await buildNativeProjectEngine(f.root)).graph.snapshot);
  await rename(join(f.root, "a.ts"), join(f.root, "c.ts"));
  const renamed = await index.refresh();
  assert.deepEqual(renamed.parsing.parsedFiles, ["c.ts"]);
  assert.deepEqual(renamed.parsing.reusedFiles, ["b.ts"]);
  assert.equal(renamed.graph.snapshot, (await buildNativeProjectEngine(f.root)).graph.snapshot);
  await rename(join(f.root, "c.ts"), join(f.root, "a.ts"));
  assert.deepEqual((await index.refresh()).parsing.parsedFiles, ["a.ts"]);
});


test("restart restores JSX, classes, private names, CommonJS and diagnostics with clean-build parity", async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, "view.tsx"), "/** renders */ export class View { #x=1; render(){return <div>{this.#x}</div>;} }\n");
  await writeFile(join(f.root, "legacy.cjs"), "function legacy(){return 1;} exports.legacy=legacy;\n");
  await writeFile(join(f.root, "use.cjs"), "const {legacy}=require('./legacy.cjs'); function run(){return legacy();} exports.run=run;\n");
  await writeFile(join(f.root, "invalid.ts"), "export function broken( {\n");
  const first = f.open(); await first.index.refresh(); first.index.close(); first.journal.close();
  await writeFile(join(f.root, "a.ts"), "export function replacement(){return 7;}\n");
  const { index } = f.open(), updated = await index.refresh(), clean = await buildNativeProjectEngine(f.root);
  assert.deepEqual(updated.parsing.parsedFiles, ["a.ts","b.ts","invalid.ts","legacy.cjs","use.cjs","view.tsx"]);
  assert.deepEqual(updated.parsing.uncachedFiles, []);
  assert(updated.parsing.restoredFiles.includes("view.tsx"));
  assert.equal(updated.graph.snapshot, clean.graph.snapshot);
  assert.deepEqual(updated.coverage.warnings, clean.coverage.warnings);
  assert.equal(updated.graph.shortestPath("run", "legacy", updated.graph.snapshot).status, "found");
  assert.equal(updated.graph.resolve("target", updated.graph.snapshot).status, "missing");
});

test("a fresh Node process reparses syntax while reusing persistent facts", async t => {
  const f = await fixture(t);
  const script = `
    import { ChangeJournal } from './src/changes/store.ts';
    import { NativeProjectIndex } from './src/project-engine/store.ts';
    const journal = new ChangeJournal(process.argv[1], false);
    const index = new NativeProjectIndex(journal, process.argv[2]);
    await index.refresh(); index.close(); journal.close();`;
  await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script,
    join(f.base, "journal.sqlite"), f.root]);
  await writeFile(join(f.root, "a.ts"), "export function target(){return 11;}\n");
  const { index } = f.open(), result = await index.refresh();
  assert.deepEqual(result.parsing.parsedFiles, ["a.ts", "b.ts"]);
  assert.deepEqual(result.parsing.restoredFiles, ["b.ts"]);
  assert.deepEqual(result.parsing.extractedFiles, ["a.ts"]);
  assert.deepEqual(result.parsing.reusedExtractionFiles, ["b.ts"]);
  assert.equal(result.graph.snapshot, (await buildNativeProjectEngine(f.root)).graph.snapshot);
});

test("corrupt file facts are re-extracted from reparsed syntax", async t => {
  const f = await fixture(t), first = f.open();
  await first.index.refresh();
  const manifest=JSON.parse(await readFile(join(first.index.storageDirectory,'current.json'),'utf8'));
  await writeFile(join(first.index.storageDirectory,'extraction',manifest.facts['b.ts'].checksum+'.bin'),'broken');
  first.index.close(); first.journal.close();
  await writeFile(join(f.root, "a.ts"), "export function target(){return 12;}\n");
  const { index } = f.open(), result = await index.refresh();
  assert.deepEqual(result.parsing.parsedFiles, ["a.ts", "b.ts"]);
  assert.deepEqual(result.parsing.extractedFiles, ["a.ts", "b.ts"]);
  assert.equal(result.graph.snapshot, (await buildNativeProjectEngine(f.root)).graph.snapshot);
});

test("configuration-only alias edits reconcile persisted sites without re-extraction", async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, "c.ts"), "export function target(){return 99;}\n");
  await writeFile(join(f.root, "b.ts"), "import {target} from '@service'; export function caller(){return target();}\n");
  const config = (file: string) => JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@service": [file] } } });
  await writeFile(join(f.root, "tsconfig.json"), config("./a.ts"));
  const first = f.open(); await first.index.refresh(); first.index.close(); first.journal.close();
  await writeFile(join(f.root, "tsconfig.json"), config("./c.ts"));
  const { index } = f.open(), result = await index.refresh();
  assert.deepEqual(result.parsing.parsedFiles, ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(result.parsing.extractedFiles, []);
  assert.deepEqual(result.parsing.reusedExtractionFiles, ["a.ts", "b.ts", "c.ts"]);
  assert.equal(result.graph.snapshot, (await buildNativeProjectEngine(f.root)).graph.snapshot);
  const target = result.graph.search("target", result.graph.snapshot).nodes.find(n => n.file === "c.ts" && n.kind === "function")!;
  assert.equal(result.graph.shortestPath("caller", target.id, result.graph.snapshot, { relations: ["static-call"] }).status, "found");
});

test("community topology cache survives restart and source-only edits, and recovers from corruption", async t => {
  const f = await fixture(t), first = f.open();
  let result = await first.index.refresh();
  const partition = result.graph.communities(result.graph.snapshot);
  assert.equal(partition.cache, "miss");
  first.index.close(); first.journal.close();
  const next = f.open();
  result = await next.index.refresh();
  assert.equal(result.graph.communities(result.graph.snapshot).cache, "persistent");
  await writeFile(join(f.root, "a.ts"), "export function target(){return 2;}\n");
  result = await next.index.refresh();
  assert.equal(result.graph.communities(result.graph.snapshot).cache, "persistent");
  assert.deepEqual(result.graph.communities(result.graph.snapshot).communities, partition.communities);
  assert.equal(result.graph.communities(result.graph.snapshot, { resolution: 2 }).cache, "miss");
  for(const file of await readdir(join(next.index.storageDirectory,'communities')))await writeFile(join(next.index.storageDirectory,'communities',file),'corrupt');
  next.index.close(); next.journal.close();
  const final = f.open(); result = await final.index.refresh();
  assert.equal(result.graph.communities(result.graph.snapshot).cache, "miss");
  await writeFile(join(f.root, "b.ts"), "export function caller(){return 0;}\n");
  result = await final.index.refresh();
  assert.equal(result.graph.communities(result.graph.snapshot).cache, "miss");
});
