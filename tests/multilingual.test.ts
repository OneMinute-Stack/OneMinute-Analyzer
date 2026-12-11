import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { extractTree, loadedGrammars } from "../src/extraction/tree-sitter.js";
import {
  languagePacks,
  registerLanguagePack,
  languageForFile,
} from "../src/extraction/registry.js";
import {
  hash,
  verifiedExcerpt,
  evidenceLocations,
} from "../src/extraction/locations.js";
import { buildNativeProjectEngine } from "../src/project-engine/build.js";
import { NativeProjectIndex } from "../src/project-engine/store.js";
import { NativeParseCache } from "../src/project-engine/parse-cache.js";
import { ChangeJournal } from "../src/changes/store.js";
import { typescriptProvider } from "../src/extraction/providers.js";
import { capturedSemanticIndex } from "../src/extraction/semantic-index.js";
import { taskContext } from "../src/knowledge/task-context.js";

async function fixture(t: any, files: Record<string, string>) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-languages-")),
  );
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  };
  for (const [file, text] of Object.entries(files)) await write(file, text);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, write };
}
const cargo =
  '[package]\nname="sample"\nversion="0.1.0"\n[dependencies]\ntauri = { version = "2", features = [] }\n';
const config = '{"identifier":"test.sample"}';
const backend =
  '#[tauri::command]\npub fn greet() -> String { String::from("hello") }\n';
const registration =
  "mod commands;\npub fn run() { tauri::Builder::default().invoke_handler(tauri::generate_handler![commands::greet]).run(); }\n";
const frontend =
  'import {invoke as call} from "@tauri-apps/api/core";\nexport function greetUser(){ return call("greet"); }\n';
const appFiles = () => ({
  "package.json": '{"name":"sample","version":"1.0.0"}',
  "src/api.ts": frontend,
  "src-tauri/Cargo.toml": cargo,
  "src-tauri/tauri.conf.json": config,
  "src-tauri/src/lib.rs": registration,
  "src-tauri/src/commands.rs": backend,
});
const ipc = (capture: Awaited<ReturnType<typeof buildNativeProjectEngine>>) =>
  capture.checkpoint.input.edges.filter((e) => e.kind === "ipc-invokes");

test("grammar loading is lazy; ten packs emit exact structural ranges without guessed bindings", async () => {
  assert.deepEqual(loadedGrammars(), []);
  const samples: Record<string, [string, string, string[]]> = {
    rust: [
      "a.rs",
      "// 🦀\r\nstruct Box {}\r\nfn run() { work(); }",
      ["Box", "run"],
    ],
    python: ["a.py", "class Box:\n def run(self):\n  work()\n", ["Box", "run"]],
    go: ["a.go", "package app\nfunc run() { work() }", ["run"]],
    java: ["A.java", "class Box { void run() { work(); } }", ["Box", "run"]],
    csharp: ["A.cs", "class Box { void Run() { Work(); } }", ["Box", "Run"]],
    cpp: [
      "a.cpp",
      "struct Box {}; int run() { return work(); }",
      ["Box", "run"],
    ],
    c: ["a.c", "struct Box {}; int run() { return work(); }", ["Box", "run"]],
    ruby: [
      "a.rb",
      "class Box\n def run\n  work()\n end\nend\n",
      ["Box", "run"],
    ],
    php: [
      "a.php",
      "<?php class Box { function run() { work(); } }",
      ["Box", "run"],
    ],
    bash: ["a.sh", "run() { work; }\n", ["run"]],
  };
  for (const [id, [file, text, names]] of Object.entries(samples)) {
    const before = loadedGrammars().length,
      pack = languagePacks().find((p) => p.id === id)!;
    const facts = await extractTree(file, text, pack);
    assert.equal(loadedGrammars().length, before + 1);
    assert.equal(facts.complete, true, id);
    assert.deepEqual(
      facts.index.symbols.map((s) => s.name).sort(),
      names.sort(),
      id,
    );
    assert.equal(facts.index.calls.length, 1, id);
    assert.equal(facts.index.calls[0].resolution, "unresolved");
    for (const e of [
      ...facts.index.files,
      ...facts.index.symbols,
      ...facts.index.calls,
    ])
      assert.equal(
        verifiedExcerpt(e, text),
        text.slice(e.startOffset, e.endOffset),
      );
    if (id === "rust") assert.equal(facts.index.symbols[0].startLine, 2);
  }
  const bad = await extractTree(
    "bad.rs",
    "fn broken( {",
    languageForFile("bad.rs")!,
  );
  assert.equal(bad.complete, false);
  assert.ok(bad.index.warnings.length);
  await assert.rejects(
    () =>
      extractTree("a.rs", "fn x() {}", {
        ...languageForFile("a.rs")!,
        sha256: "0".repeat(64),
      }),
    /checksum/,
  );
});

test("new declarative packs work without graph changes; TS cannot be replaced", async (t) => {
  const rust = languageForFile("a.rs")!;
  registerLanguagePack({
    ...rust,
    id: "fixture-language",
    extensions: [".testlang"],
  });
  const { root } = await fixture(t, { "code.testlang": "fn custom() {}" }),
    capture = await buildNativeProjectEngine(root);
  assert.ok(capture.checkpoint.input.nodes.some((n) => n.name === "custom"));
  assert.ok(capture.coverage.languages.includes("fixture-language"));
  assert.throws(
    () => registerLanguagePack({ ...rust, id: "hijack", extensions: [".ts"] }),
    /Invalid/,
  );
});

test("TypeScript compiler relationships and evidence remain identical", async (t) => {
  const { root } = await fixture(t, {
    "package.json": '{"name":"parity"}',
    "a.ts":
      "export class Store { read(){return 1;} }\nexport function answer(){ return new Store().read(); }",
    "b.ts": 'import {answer} from "./a"; export const value=answer();',
    "extra.rs": "fn rust() {}",
  });
  const old = await typescriptProvider.extract(root),
    next = await buildNativeProjectEngine(root);
  assert.deepEqual(
    next.checkpoint.input.nodes.slice(0, old.nodes.length),
    old.nodes,
  );
  assert.deepEqual(
    next.checkpoint.input.edges.slice(0, old.edges.length),
    old.edges,
  );
  for (const key of ["files", "symbols", "calls", "references"] as const)
    assert.deepEqual(
      next.checkpoint.evidence[key].slice(0, old.index[key].length),
      old.index[key],
    );
  assert.ok(old.edges.some((e) => e.kind === "static-call"));
  assert.ok(old.edges.some((e) => e.kind === "imports"));
});

test("Tauri aliases, direct and forwarding calls require complete multi-file proof", async (t) => {
  const { root, write } = await fixture(t, appFiles());
  await write(
    "src/api.ts",
    frontend +
      '\nfunction forward(command:string){return call(command);}\nexport function wrapped(){return forward("greet");}\nfunction shadow(call:any){return call("greet");}\nfunction unrelated(){const other=(x:string)=>x;return other("greet");}\n',
  );
  const capture = await buildNativeProjectEngine(root);
  assert.equal(ipc(capture).length, 2);
  const files = new Map(
    capture.checkpoint.input.nodes
      .filter((n) => n.kind === "file")
      .map((n) => [
        n.file,
        capture.checkpoint.sources.find((s) => s.nodeId === n.id)!.text,
      ]),
  );
  for (const edge of ipc(capture)) {
    const parts = evidenceLocations(
      capture.checkpoint.evidence,
      edge.evidenceId,
    );
    assert.deepEqual(
      new Set(parts.map((p) => p.file)),
      new Set([
        "src/api.ts",
        "src-tauri/src/commands.rs",
        "src-tauri/src/lib.rs",
        "src-tauri/Cargo.toml",
        "src-tauri/tauri.conf.json",
      ]),
    );
    for (const part of parts)
      assert.doesNotThrow(() => verifiedExcerpt(part, files.get(part.file)!));
    assert.throws(
      () => verifiedExcerpt(parts[0], files.get(parts[0].file)! + " "),
      /mismatch/,
    );
  }
});

test("unregistered, ambiguous, conditional, orphan and shadowed contracts never create edges", async (t) => {
  const { root, write } = await fixture(t, appFiles());
  const cases = [
    { lib: registration.replace("mod commands;", ""), command: backend },
    {
      lib: registration.replace(
        "mod commands;",
        '#[path="elsewhere.rs"] mod commands;',
      ),
      command: backend,
    },
    {
      lib: "mod commands; fn unused(){let h=tauri::generate_handler![commands::greet];}",
      command: backend,
    },
    {
      lib: registration.replace(
        "commands::greet",
        "commands::greet,commands::greet",
      ),
      command: backend,
    },
    { lib: registration, command: '#[cfg(feature="optional")]\n' + backend },
    {
      lib: registration.replace(
        "tauri::Builder::default()",
        "other::Builder::default()",
      ),
      command: backend,
    },
    {
      lib: registration.replace(
        "tauri::Builder::default()",
        "fake(tauri::Builder::default())",
      ),
      command: backend,
    },
    {
      lib: registration,
      command: backend,
      front: frontend.replace('"greet"', "command"),
    },
    {
      lib: registration,
      command: backend,
      front: frontend.replace(
        "return call",
        "const call=(s:string)=>s; return call",
      ),
    },
  ];
  for (const entry of cases) {
    await write("src-tauri/src/lib.rs", entry.lib);
    await write("src-tauri/src/commands.rs", entry.command);
    await write("src/api.ts", entry.front ?? frontend);
    assert.equal(
      ipc(await buildNativeProjectEngine(root)).length,
      0,
      JSON.stringify(entry),
    );
  }
});

test("forwarding Rust closure preserves runtime guard evidence and rejects reassignment", async (t) => {
  const { root, write } = await fixture(t, appFiles());
  const lib =
    "mod commands; fn run(){tauri::Builder::default().invoke_handler(move |invoke| { let handler=tauri::generate_handler![commands::greet]; if denied() {return false;} handler(invoke) }).run();}";
  await write("src-tauri/src/lib.rs", lib);
  const capture = await buildNativeProjectEngine(root);
  assert.equal(ipc(capture).length, 1);
  const proof = evidenceLocations(
    capture.checkpoint.evidence,
    ipc(capture)[0].evidenceId,
  );
  assert.ok(
    proof.some(
      (p) =>
        p.file.endsWith("lib.rs") &&
        verifiedExcerpt(p, lib).includes("if denied()"),
    ),
  );
  await write(
    "src-tauri/src/lib.rs",
    lib.replace("handler(invoke)", "handler = other; handler(invoke)"),
  );
  assert.equal(ipc(await buildNativeProjectEngine(root)).length, 0);
});

test("same wire names stay inside their own app scope", async (t) => {
  const files = Object.fromEntries(
    ["one", "two"].flatMap((app) =>
      Object.entries(appFiles()).map(([file, text]) => [
        app + "/" + file,
        text,
      ]),
    ),
  );
  const { root } = await fixture(t, files),
    capture = await buildNativeProjectEngine(root);
  assert.equal(ipc(capture).length, 2);
  const nodes = new Map(capture.checkpoint.input.nodes.map((n) => [n.id, n]));
  for (const e of ipc(capture))
    assert.equal(
      nodes.get(e.from)!.file.split("/")[0],
      nodes.get(e.to)!.file.split("/")[0],
    );
});

test("incremental graph persists compact facts, invalidates dependencies and restores without parsing Rust", async (t) => {
  const { root, write } = await fixture(t, {
    ...appFiles(),
    "helper.py": "def helper():\n return 1\n",
  });
  await fs.mkdir(path.join(root, ".oneminute"));
  const journal = new ChangeJournal(
    path.join(root, ".oneminute/changes.sqlite"),
    false,
  );
  let index = new NativeProjectIndex(journal, root);
  t.after(() => {
    index.close();
    journal.close();
  });
  const first = await index.refresh();
  assert.equal(
    first.navigator.edges.filter((e) => e.kind === "ipc-invokes").length,
    1,
  );
  const noop = await index.refresh();
  assert.equal(noop.extraction, "none");
  assert.equal(index.lastWrite.cacheUpserts, 0);
  await write("src-tauri/src/commands.rs", backend.replace("hello", "welcome"));
  assert.equal((await index.status()).status, "stale");
  const changed = await index.refresh();
  assert.deepEqual(changed.parsing.extractedFiles, [
    "src-tauri/src/commands.rs",
  ]);
  assert.equal(index.lastWrite.cacheUpserts, 1);
  index.close();
  index = new NativeProjectIndex(journal, root);
  await write("src-tauri/tauri.conf.json", "{}");
  const removed = await index.refresh();
  assert.equal(
    removed.navigator.edges.filter((e) => e.kind === "ipc-invokes").length,
    0,
  );
  assert.deepEqual(removed.parsing.extractedFiles, []);
  assert.ok(
    removed.parsing.restoredFiles.includes("src-tauri/src/commands.rs"),
  );
  await write("src-tauri/tauri.conf.json", config);
  await index.refresh();
  await fs.rm(path.join(root, "src-tauri/src/commands.rs"));
  const deleted = await index.refresh();
  assert.equal(
    deleted.navigator.edges.filter((e) => e.kind === "ipc-invokes").length,
    0,
  );
  assert.equal(index.lastWrite.cacheDeletes, 1);
  const checkpoints = await fs.readdir(
    path.join(index.storageDirectory, "checkpoints"),
  );
  assert.equal(checkpoints.length, 1);
});

test("pack version changes invalidate only that provider facts", async (t) => {
  const { root } = await fixture(t, {
      "a.ts": "export const a=1;",
      "a.rs": "fn run() {}",
      "a.py": "def run():\n pass\n",
    }),
    cache = new NativeParseCache(root);
  cache.begin();
  await buildNativeProjectEngine(root, cache);
  cache.finish();
  const rust = languageForFile("a.rs")!;
  try {
    registerLanguagePack({ ...rust, version: "test-revision" });
    cache.begin();
    await buildNativeProjectEngine(root, cache);
    assert.deepEqual(cache.finish().extractedFiles, ["a.rs"]);
  } finally {
    registerLanguagePack({ ...rust, extensions: [...rust.extensions] });
  }
});

test("optional captured semantic indexes require exact sources and participate in freshness", async (t) => {
  const { root, write } = await fixture(t, {
      "a.rs": "fn caller() { target(); }\nfn target() {}",
    }),
    capture = await buildNativeProjectEngine(root),
    evidence = capture.checkpoint.evidence,
    call = evidence.calls[0],
    target = evidence.symbols.find((s) => s.name === "target")!;
  const resolver = capturedSemanticIndex("rust-compiler", [
    {
      occurrence: call,
      target,
      dependencies: [{ file: call.file, fileHash: call.fileHash }],
      qualification: "Compiler index binding; not runtime dispatch",
    },
  ]);
  const enriched = await buildNativeProjectEngine(root, undefined, {
    semanticResolvers: [resolver],
  });
  assert.equal(
    enriched.checkpoint.input.edges.filter((e) => e.kind === "static-call")
      .length,
    1,
  );
  await fs.mkdir(path.join(root, ".oneminute"));
  const journal = new ChangeJournal(
      path.join(root, ".oneminute/changes.sqlite"),
      false,
    ),
    index = new NativeProjectIndex(journal, root, undefined, {
      semanticResolvers: [resolver],
    });
  t.after(() => {
    index.close();
    journal.close();
  });
  await index.refresh();
  const other = new NativeProjectIndex(journal, root);
  t.after(() => other.close());
  assert.equal((await other.status()).status, "stale");
  const without = await other.refresh();
  assert.equal(
    without.navigator.edges.filter((e) => e.kind === "static-call").length,
    0,
  );
  assert.deepEqual(without.parsing.extractedFiles, []);
  await write("a.rs", "fn caller() { target(); }\nfn target() { changed(); }");
  const stale = await buildNativeProjectEngine(root, undefined, {
    semanticResolvers: [resolver],
  });
  assert.equal(
    stale.checkpoint.input.edges.filter((e) => e.kind === "static-call").length,
    0,
  );
  await assert.rejects(
    () =>
      buildNativeProjectEngine(root, undefined, {
        semanticResolvers: [
          {
            id: "bad",
            version: "1",
            async resolve({ index }) {
              return [
                {
                  occurrenceId: index.calls[0].id,
                  targetId: index.symbols[1].id,
                  dependencies: [],
                  qualification: "bad",
                },
              ];
            },
          },
        ],
      }),
    /Unverifiable/,
  );
});

test("task context includes complete relationship proof or omits it under scope/budget/freshness constraints", async (t) => {
  const { root, write } = await fixture(t, appFiles()),
    journal = new ChangeJournal(":memory:", false),
    index = new NativeProjectIndex(journal, root);
  t.after(() => {
    index.close();
    journal.close();
  });
  const { navigator } = await index.refresh(),
    semantic = { features: [], citations: {}, missingContext: [] };
  const context = await taskContext(
    root,
    semantic,
    { query: "greet greetUser", maxBytes: 60000 },
    undefined,
    navigator,
  );
  const edges = context.executionPaths.filter(
    (e: any) => e.kind === "ipc-invokes",
  );
  assert.equal(edges.length, 1);
  assert.ok(edges[0].supportingEvidence.length >= 6);
  const scoped = await taskContext(
    root,
    semantic,
    {
      query: "greet",
      paths: ["src/api.ts", "src-tauri/src/commands.rs"],
      maxBytes: 60000,
    },
    undefined,
    navigator,
  );
  assert.equal(
    scoped.executionPaths.filter((e: any) => e.kind === "ipc-invokes").length,
    0,
  );
  const small = await taskContext(
    root,
    semantic,
    { query: "greet", maxBytes: 2500 },
    undefined,
    navigator,
  );
  assert.ok(Buffer.byteLength(JSON.stringify(small)) <= 2500);
  await write(
    "src-tauri/src/lib.rs",
    registration.replace("commands::greet", ""),
  );
  const stale = await taskContext(
    root,
    semantic,
    { query: "greet", maxBytes: 60000 },
    undefined,
    navigator,
  );
  assert.equal(
    stale.executionPaths.filter((e: any) => e.kind === "ipc-invokes").length,
    0,
  );
});

test("MCP search, proof-bearing neighbors and reverse impact work across languages", async (t) => {
  const { NavigatorQueries } = await import("../src/mcp/server.js");
  const { root, write } = await fixture(t, appFiles()),
    queries = new NavigatorQueries(root);
  t.after(() => queries.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const packet = await queries.call(name, {
      ...args,
      expectedWorkspaceRoot: root,
    });
    assert.ok(!packet.isError, packet.content[0].text);
    return JSON.parse(packet.content[0].text);
  };
  const identity = await call("oma_identity");
  assert.equal(identity.project.workspaceRoot, root);
  const search = await call("oma_search", { query: "greet", limit: 20 });
  const target = search.results.find(
    (n: any) => n.name === "greet" && n.file.endsWith(".rs"),
  );
  assert.ok(target);
  const neighbors = await call("oma_neighbors", {
    id: target.id,
    snapshot: search.snapshot,
    limit: 20,
  });
  const edge = neighbors.results.find((e: any) => e.kind === "ipc-invokes");
  assert.ok(edge.evidence.relationship.parts.length >= 6);
  const impact = await call("oma_impact", {
    id: target.id,
    snapshot: search.snapshot,
    limit: 20,
  });
  assert.ok(impact.result.hits.some((h: any) => h.node.name === "greetUser"));
  await write(
    "src-tauri/src/lib.rs",
    registration.replace("commands::greet", ""),
  );
  const stale = await call("oma_neighbors", {
    id: target.id,
    snapshot: search.snapshot,
  });
  assert.equal(stale.freshness.status, "stale");
  const refreshed = await call("oma_search", { query: "greet", refresh: true });
  const newTarget = refreshed.results.find(
    (n: any) => n.name === "greet" && n.file.endsWith(".rs"),
  );
  const gone = await call("oma_neighbors", {
    id: newTarget.id,
    snapshot: refreshed.snapshot,
  });
  assert.equal(
    gone.results.filter((e: any) => e.kind === "ipc-invokes").length,
    0,
  );
});

test('relationships precede large bodies and shared evidence is emitted only once at the default budget',async(t)=>{
 const {root,write}=await fixture(t,appFiles());
 await write('src/api.ts',frontend+'\nexport function again(){return call("greet");}\n');
 await write('src-tauri/src/commands.rs',backend.replace('String::from("hello")',Array.from({length:140},(_,i)=>`let variable_${i}="greet incidental content";`).join('\n')+'String::from("hello")'));
 const journal=new ChangeJournal(':memory:',false),index=new NativeProjectIndex(journal,root);t.after(()=>{index.close();journal.close();});const {navigator}=await index.refresh();
 const context=await taskContext(root,{features:[],citations:{},omittedClaims:0},{query:'greet',maxBytes:12000},undefined,navigator);
 const links=context.executionPaths.filter((p:any)=>p.kind==='ipc-invokes');assert.equal(links.length,2);assert.ok(Buffer.byteLength(JSON.stringify(context))<=12000);
 const pool=new Map(context.relationshipEvidence.map((p:any)=>[p.id,p]));for(const e of links)for(const id of e.supportingEvidence)assert.ok(pool.has(id));
 assert.ok(links[0].supportingEvidence.some((id:string)=>links[1].supportingEvidence.includes(id)));
 assert.equal(new Set(context.relationshipEvidence.map((p:any)=>JSON.stringify([p.file,p.fileHash,p.startOffset,p.endOffset]))).size,context.relationshipEvidence.length);
 for(const p of context.relationshipEvidence)assert.equal(verifiedExcerpt(p,await fs.readFile(path.join(root,p.file),'utf8')),p.text);
 for(const s of context.sources)assert.ok(!context.relationshipEvidence.some((p:any)=>p.file===s.file&&p.startLine<=s.endLine&&p.endLine>=s.startLine));
 const {NavigatorQueries}=await import('../src/mcp/server.js');const queries=new NavigatorQueries(root);t.after(()=>queries.close());
 for(const maxBytes of [1024,4096,8000,12000,24000]){
  const response=await queries.call('oma_context',{query:'greet',maxBytes,expectedWorkspaceRoot:root});assert.ok(!response.isError,response.content[0].text);
  assert.ok(Buffer.byteLength(response.content[0].text)<=maxBytes);const packet=JSON.parse(response.content[0].text);
  for(const link of packet.executionPaths??[])for(const id of link.supportingEvidence??[])assert.ok(packet.relationshipEvidence.some((p:any)=>p.id===id),'identity packing must preserve complete proof');
 }
});
