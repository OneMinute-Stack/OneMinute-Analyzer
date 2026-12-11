import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import {
  withFeatureKnowledge,
  contextBytes,
} from "../src/knowledge/feature-service.js";
import { NavigatorQueries } from "../src/mcp/server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const source =
  "export function policy() { return 1; }\nexport function dispatch() { return policy(); }\nexport function unrelated() { return 9; }\n";
const ref = (file = "api.ts", text = source, line = 1) => ({
  file,
  fileHash: hash(text),
  startLine: line,
  endLine: line,
});
async function fixture(
  t: any,
  files: Record<string, string> = { "api.ts": source },
) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-discovery-")),
  );
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
const save = (root: string, input: any) =>
  withFeatureKnowledge(root, true, (s) => s.contribute(input));
const read = (root: string, args: any = {}) =>
  withFeatureKnowledge(root, false, (s) => s.context(args));
function navigation(t: any, root: string) {
  const q = new NavigatorQueries(root);
  t.after(() => q.close());
  return async (name: string, args: any = {}) => {
    const response = await q.call(name, {
      expectedWorkspaceRoot: root,
      ...args,
    });
    const data = JSON.parse(response.content[0].text);
    assert.equal(response.isError, undefined, JSON.stringify(data));
    assert.ok(Buffer.byteLength(JSON.stringify(response)) <= 32768);
    if (data.knowledge) {
      assert.ok(contextBytes(data.knowledge) <= 4096);
      for (const f of data.knowledge.features)
        for (const c of f.claims) {
          assert.equal(c.validity.status, "current");
          for (const id of [...c.evidence, ...c.context])
            assert.ok(data.knowledge.citations[id]);
        }
    }
    return data;
  };
}
const names = (d: any) => d.knowledge?.features.map((f: any) => f.name) ?? [];

test("named notes browse, paginate, deduplicate and rename using existing versions", async (t) => {
  const root = await fixture(t);
  const input = {
    name: "z/policy",
    statement: "The allowance is bounded to avoid repeated remote work.",
    evidence: [ref()],
  };
  const first = (await save(root, input))!;
  const duplicate = (await save(root, { ...input, name: "another-name" }))!;
  assert.equal(duplicate.version, 1);
  assert.equal(duplicate.name, input.name);
  assert.equal(
    (await read(root, { query: "z policy" }))!.features[0].id,
    first.noteId,
  );
  assert.equal((await read(root, { query: "!!!" }))!.features.length, 0);
  const renamed = (await save(root, {
    ...input,
    name: "a/allowance",
    replaces: first.updateToken,
  }))!;
  assert.equal(renamed.noteId, first.noteId);
  assert.equal(renamed.version, 2);
  const inspected = await withFeatureKnowledge(root, false, (s) =>
    s.inspect(undefined, undefined, undefined, "a/allowance"),
  );
  assert.equal(inspected!.feature.id, first.noteId);
  for (const name of ["b/policy", "c/policy", "d/policy"])
    await save(root, {
      ...input,
      name,
      statement: `${name} is a separate supported observation.`,
    });
  const found: string[] = [];
  let offset = 0;
  do {
    const page = (await read(root, { limit: 2, offset }))!;
    found.push(...page.features.map((f: any) => f.name));
    offset = page.nextOffset;
  } while (offset !== null);
  assert.deepEqual(found, ["a/allowance", "b/policy", "c/policy", "d/policy"]);
  await save(root, {
    ...input,
    name: "a/allowance",
    statement: "A different note may share the same name.",
  });
  await assert.rejects(
    withFeatureKnowledge(root, false, (s) =>
      s.inspect(undefined, undefined, undefined, "a/allowance"),
    ),
    /Multiple notes/,
  );
  const result = await navigation(t, root)("oma_search", { query: "policy" });
  assert.equal(result.knowledge.features.length, 3);
  assert.equal(Object.keys(result.knowledge.citations).length, 1);
  assert.equal(result.knowledge.moreFeatures, true);
  assert.equal(result.knowledge.nextOffset, undefined);
});

test("a stale candidate page does not hide later current knowledge", async (t) => {
  const root = await fixture(t, { "api.ts": source, "current.ts": source });
  for (let i = 0; i < 50; i++)
    await save(root, {
      name: `a/${String(i).padStart(2, "0")}`,
      statement: `Policy observation ${i} has supporting evidence.`,
      evidence: [ref()],
    });
  await save(root, {
    name: "z/current",
    statement: "This independently supported observation remains current.",
    evidence: [ref("current.ts")],
  });
  await fs.writeFile(
    path.join(root, "api.ts"),
    source.replace("return 1", "return 2"),
  );
  const first = (await read(root))!;
  assert.equal(first.features.length, 0);
  assert.equal(first.omittedStale, 50);
  assert.equal(first.nextOffset, 50);
  const next = (await read(root, { offset: first.nextOffset }))!;
  assert.equal(next.features[0].name, "z/current");
  assert.equal(next.nextOffset, null);
  assert.equal(
    (await read(root, { paths: ["current.ts"] }))!.features[0].name,
    "z/current",
  );
});

test("source discovery bypasses vocabulary but preserves complete evidence scope", async (t) => {
  const root = await fixture(t, { "🦀/api.ts": source, "policy.ts": source });
  await save(root, {
    name: "allowance",
    statement: "The allowance is bounded.",
    evidence: [ref("🦀/api.ts")],
    context: [ref("policy.ts")],
  });
  assert.equal(
    (await read(root, { query: "unmatchedword" }))!.features.length,
    0,
  );
  assert.equal(
    (await read(root, { query: "unmatchedword", paths: ["🦀"] }))!.features
      .length,
    0,
  );
  assert.equal(
    (await read(root, { query: "unmatchedword", paths: ["🦀", "policy.ts"] }))!
      .features.length,
    1,
  );
  assert.equal(
    (await read(root, { paths: ["🦀/api.ts-other"] }))!.features.length,
    0,
  );
});

test("symbol exploration exposes only associated current notes, including returned relationships", async (t) => {
  const root = await fixture(t);
  await save(root, {
    name: "allowance",
    statement: "The allowance is bounded.",
    evidence: [ref()],
  });
  await save(root, {
    name: "unrelated-observation",
    statement: "The unrelated result is nine.",
    evidence: [ref("api.ts", source, 3)],
  });
  const call = navigation(t, root);
  const policy = await call("oma_search", { query: "policy" });
  assert.deepEqual(names(policy), ["allowance"]);
  const unrelated = await call("oma_search", { query: "unrelated" });
  assert.deepEqual(names(unrelated), ["unrelated-observation"]);
  const dispatch = await call("oma_search", { query: "dispatch" });
  assert.deepEqual(names(dispatch), []);
  const node = dispatch.results.find((n: any) => n.name === "dispatch");
  const neighbors = await call("oma_neighbors", {
    id: node.id,
    snapshot: dispatch.snapshot,
  });
  assert.deepEqual(
    names(neighbors),
    ["allowance"],
    "parent file containment must not pull in unrelated notes",
  );
  const selected = policy.results.find((n: any) => n.name === "policy");
  assert.deepEqual(
    names(
      await call("oma_inspect", { id: selected.id, snapshot: policy.snapshot }),
    ),
    ["allowance"],
  );
  assert.deepEqual(
    names(
      await call("oma_path", {
        source: node.id,
        target: selected.id,
        snapshot: policy.snapshot,
      }),
    ),
    ["allowance"],
  );
  assert.deepEqual(
    names(
      await call("oma_impact", { id: selected.id, snapshot: policy.snapshot }),
    ),
    ["allowance"],
  );
  await fs.writeFile(path.join(root, "api.ts"), "// heading\n" + source);
  const shifted = await call("oma_search", { query: "policy", refresh: true });
  assert.deepEqual(names(shifted), ["allowance"]);
  const c: any = Object.values(shifted.knowledge.citations)[0];
  assert.equal(c.current.startLine, 2);
  await fs.writeFile(
    path.join(root, "api.ts"),
    source.replace("return 1", "return 2"),
  );
  assert.deepEqual(
    names(await call("oma_search", { query: "policy", refresh: true })),
    [],
  );
});

test("reading graph creates no semantic store and knowledge failures preserve graph results", async (t) => {
  const root = await fixture(t);
  const call = navigation(t, root);
  assert.equal(
    (await call("oma_search", { query: "policy" })).results.length,
    1,
  );
  await assert.rejects(
    fs.stat(path.join(root, ".oneminute/knowledge.sqlite")),
    { code: "ENOENT" },
  );
  await save(root, {
    statement: "Policy has a bounded allowance.",
    evidence: [ref()],
  });
  await fs.writeFile(
    path.join(root, ".oneminute/knowledge.sqlite"),
    "invalid database",
  );
  const result = await call("oma_search", { query: "policy" });
  assert.equal(result.results.length, 1);
  assert.equal(result.knowledgeOmitted, "knowledge-unavailable");
});

test("independent MCP sessions discover a named note through Rust to TypeScript relationships", async (t) => {
  const front =
    'import {invoke} from "@tauri-apps/api/core";\nexport function greetUser(){ return invoke("greet"); }\n';
  const root = await fixture(t, {
    "src/api.ts": front,
    "src-tauri/Cargo.toml":
      '[package]\nname="sample"\nversion="0.1.0"\n[dependencies]\ntauri = { version = "2", features = [] }\n',
    "src-tauri/tauri.conf.json": '{"identifier":"test.sample"}',
    "src-tauri/src/commands.rs":
      '#[tauri::command]\npub fn greet() -> String { String::from("hello") }\n',
    "src-tauri/src/lib.rs":
      "mod commands;\npub fn run() { tauri::Builder::default().invoke_handler(tauri::generate_handler![commands::greet]).run(); }\n",
  });
  async function session(
    provider: string,
    run: (call: (name: string, args?: any) => Promise<any>) => Promise<void>,
  ) {
    const client = new Client({ name: provider, version: "1.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.resolve("dist/cli.js"), "mcp", root],
        stderr: "pipe",
      }),
    );
    try {
      const call = async (name: string, args: any = {}) => {
        const response = await client.callTool({
          name,
          arguments: { ...args, expectedWorkspaceRoot: root },
        });
        const data = JSON.parse((response.content as any)[0].text);
        assert.ok(!response.isError, JSON.stringify(data));
        assert.equal(data.project.workspaceRoot, root);
        return data;
      };
      const identity = await call("oma_identity");
      assert.equal(identity.project.id, `workspace-v1:${hash(root)}`);
      await run(call);
    } finally {
      await client.close();
    }
  }
  await session("codex", async (call) => {
    await call("oma_knowledge_contribute", {
      name: "desktop/greeting",
      statement: "The frontend delegates greeting to the native command.",
      evidence: [ref("src/api.ts", front, 2)],
    });
  });
  await session("claude-code", async (call) => {
    assert.equal(
      (await call("oma_context")).features[0].name,
      "desktop/greeting",
    );
    assert.equal(
      (await call("oma_knowledge_inspect", { name: "desktop/greeting" }))
        .feature.name,
      "desktop/greeting",
    );
    const found = await call("oma_search", { query: "greet" });
    const rust = found.results.find(
      (n: any) => n.file === "src-tauri/src/commands.rs" && n.name === "greet",
    );
    assert.ok(rust);
    const impact = await call("oma_impact", {
      id: rust.id,
      snapshot: found.snapshot,
    });
    assert.deepEqual(names(impact), ["desktop/greeting"]);
    assert.ok(impact.knowledge.features[0].claims[0].associatedWith.length);
    for (const id of impact.knowledge.features[0].claims[0].evidence)
      assert.ok(impact.knowledge.citations[id]);
  });
});
