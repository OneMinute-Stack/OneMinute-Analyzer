import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { withFeatureKnowledge } from "../src/knowledge/feature-service.js";
import { ChangeJournal } from "../src/changes/store.js";
import { contextBytes } from "../src/knowledge/feature-service.js";
import { ChangeTracker } from "../src/changes/engine.js";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const ref = (file: string, text: string) => ({
  file,
  fileHash: hash(text),
  startLine: 1,
  endLine: 1,
});
async function fixture(t: any) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-notes-")),
  );
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = "export const retries = 1;\n";
  await fs.writeFile(path.join(root, "retry.ts"), source);
  return { root, source };
}
async function session<T>(
  root: string,
  provider: string,
  run: (
    call: (name: string, args: any, error?: boolean) => Promise<any>,
  ) => Promise<T>,
) {
  const client = new Client({ name: provider, version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("dist/cli.js"), "mcp", root],
    stderr: "pipe",
  });
  await client.connect(transport);
  try {
    const call = async (name: string, args: any, error = false) => {
      const response = await client.callTool({
        name,
        arguments: { ...args, expectedWorkspaceRoot: root },
      });
      const value = JSON.parse((response.content as any)[0].text);
      assert.equal(!!response.isError, error, JSON.stringify(value));
      assert.equal(value.project.workspaceRoot, root);
      return value;
    };
    await call("oma_identity", {});
    return await run(call);
  } finally {
    await client.close();
  }
}

test("independent Codex/Claude MCP sessions save, reuse, invalidate and correct one note", async (t) => {
  const { root, source } = await fixture(t);
  const input = {
    statement:
      "Retries are limited to one attempt to prevent duplicate remote work.",
    evidence: [ref("retry.ts", source)],
  };
  // No journal, graph or assessment preparation is required from the contributor.
  const saved = await session(root, "codex", async (call) => {
    const first = await call("oma_knowledge_contribute", input);
    const duplicate = await call("oma_knowledge_contribute", input);
    assert.equal(duplicate.noteId, first.noteId);
    assert.equal(duplicate.version, 1);
    assert.equal(duplicate.status, "unchanged");
    return first;
  });
  // A full observed snapshot permits a qualified historical query later.
  const tracker = await ChangeTracker.open(root);
  await tracker.scan();
  await tracker.close();
  let snapshotId: number;
  await session(root, "claude-code", async (call) => {
    const context = await call("oma_context", {
      query: "remote retry work",
      mode: "orientation",
      maxBytes: 3000,
    });
    assert.equal(context.features.length, 1);
    assert.equal(context.features[0].claims[0].statement, input.statement);
    assert.equal(context.features[0].claims[0].validity.status, "current");
    assert.equal(context.features[0].updateToken, saved.updateToken);
    assert.equal(Object.keys(context.citations).length, 1);
    snapshotId = context.snapshotId;
  });
  const changed = "export const retries = 3;\n";
  const unrelated = "// Unrelated heading.\n" + source;
  await fs.writeFile(path.join(root, "retry.ts"), unrelated);
  await session(root, "codex", async (call) => {
    const retained = await call("oma_context", {
      query: "remote retry work",
      mode: "orientation",
      maxBytes: 3000,
    });
    assert.equal(retained.features.length, 1);
    const citation =
      retained.citations[retained.features[0].claims[0].evidence[0]];
    assert.equal(citation.fileHash, hash(source));
    assert.equal(citation.current.fileHash, hash(unrelated));
    assert.equal(citation.current.startLine, 2);
    assert.equal(citation.current.revisionId, null);
    const detail = await call("oma_knowledge_inspect", {
      noteId: saved.noteId,
    });
    assert.equal(detail.claims[0].validity.status, "current");
  });
  await fs.writeFile(path.join(root, "retry.ts"), source);
  // Deliberately do NOT run a watcher: the very next prompt must not get stale knowledge.
  await fs.writeFile(path.join(root, "retry.ts"), changed);
  await session(root, "codex", async (call) => {
    const current = await call("oma_context", {
      query: "remote retry work",
      mode: "orientation",
    });
    assert.equal(current.features.length, 0);
    assert.equal(current.omittedStale, 1);
    const detail = await call("oma_knowledge_inspect", {
      noteId: saved.noteId,
    });
    assert.equal(detail.claims[0].validity.status, "review");
    const historical = await call("oma_context", {
      query: "remote retry work",
      mode: "orientation",
      snapshotId,
    });
    assert.equal(historical.features[0].claims[0].statement, input.statement);
    assert.equal(historical.perspective, "captured-snapshot");
    const rejected = await call(
      "oma_knowledge_contribute",
      { ...input, replaces: saved.updateToken },
      true,
    );
    assert.match(rejected.error, /hash/);
    const corrected = await call("oma_knowledge_contribute", {
      statement:
        "Retries allow three attempts; callers must preserve operation identity.",
      evidence: [ref("retry.ts", changed)],
      replaces: saved.updateToken,
    });
    assert.equal(corrected.noteId, saved.noteId);
    assert.equal(corrected.version, 2);
    const conflict = await call(
      "oma_knowledge_contribute",
      {
        statement:
          "A competing stale correction must not overwrite the accepted note.",
        evidence: [ref("retry.ts", changed)],
        replaces: saved.updateToken,
      },
      true,
    );
    assert.match(conflict.error, /version conflict/);
  });
  await session(root, "claude-code", async (call) => {
    const current = await call("oma_context", {
      query: "retries operation identity",
      mode: "orientation",
    });
    assert.equal(current.features.length, 1);
    assert.match(current.features[0].claims[0].statement, /three attempts/);
    assert.equal(current.features[0].version, 2);
    const duplicate = await call("oma_knowledge_contribute", {
      statement: current.features[0].claims[0].statement,
      evidence: [ref("retry.ts", changed)],
    });
    assert.equal(duplicate.noteId, saved.noteId);
    assert.equal(duplicate.version, 2);
    const stale = await call(
      "oma_knowledge_contribute",
      { ...input, evidence: [ref("retry.ts", changed)] },
      true,
    );
    assert.match(stale.error, /corrected/);
  });
  const db = new Database(path.join(root, ".oneminute/knowledge.sqlite"), {
    readonly: true,
  });
  try {
    assert.equal(
      (db.prepare("SELECT count(*) n FROM semantic_versions").get() as any).n,
      2,
    );
    assert.equal(
      (db.prepare("SELECT count(*) n FROM semantic_receipts").get() as any).n,
      0,
    );
    assert.equal(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE name='knowledge_assessments'",
        )
        .get(),
      undefined,
    );
  } finally {
    db.close();
  }
  const journal = new ChangeJournal(
    path.join(root, ".oneminute/changes.sqlite"),
  );
  try {
    assert.equal(
      journal.db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='agent_assessments'")
        .get(),
      undefined,
    );
    const changes = journal.changes(0, 100, "retry.ts");
    assert.equal(
      changes.length,
      1,
      "Note writes must not manufacture visual changes",
    );
    const diff = journal.diff(changes[0].id);
    assert.equal(diff.diffStatus, "exact");
    assert.equal(diff.previousContent, source);
    assert.equal(diff.currentContent, changed);
  } finally {
    journal.close();
  }
});

test("freshness precedes limiting; dependencies invalidate; deleted and ignored evidence stay out", async (t) => {
  const { root, source } = await fixture(t);
  for (let i = 0; i < 8; i++) {
    const file = `retry${i}.ts`;
    await fs.writeFile(path.join(root, file), source);
    await withFeatureKnowledge(root, true, (service) =>
      service.contribute({
        statement: `Retry policy variant ${i} preserves operation identity.`,
        evidence: [ref(file, source)],
      }),
    );
    await fs.writeFile(path.join(root, file), "export const retries = 0;\n");
  }
  await fs.writeFile(path.join(root, "policy.ts"), "export const limit = 1;\n");
  const input = {
    statement: "Retry policy uses the shared limit.",
    evidence: [ref("retry.ts", source)],
    context: [ref("policy.ts", "export const limit = 1;\n")],
  };
  await withFeatureKnowledge(root, true, (service) =>
    service.contribute(input),
  );
  const read = () =>
    withFeatureKnowledge(root, false, (service) =>
      service.context({ query: "retry policy", limit: 1 }),
    );
  let context = await read();
  assert.equal(context!.features.length, 1);
  assert.equal(context!.features[0].claims[0].statement, input.statement);
  await fs.writeFile(path.join(root, "policy.ts"), "export const limit = 2;\n");
  assert.equal((await read())!.features.length, 0);
  // Reverting the working tree is current even if the journal captured a different version.
  const tracker = await ChangeTracker.open(root);
  await tracker.scan();
  await tracker.close();
  await fs.writeFile(path.join(root, "policy.ts"), "export const limit = 1;\n");
  assert.equal((await read())!.features.length, 1);
  await fs.writeFile(path.join(root, ".gitignore"), "policy.ts\n");
  assert.equal((await read())!.features.length, 0);
  await fs.rm(path.join(root, ".gitignore"));
  await fs.rm(path.join(root, "policy.ts"));
  assert.equal((await read())!.features.length, 0);
});

test("deduplicated complete evidence fits bounded task context; scope and unknown projects fail closed", async (t) => {
  const { root, source } = await fixture(t);
  await session(root, "codex", async (call) => {
    await call("oma_knowledge_contribute", {
      statement: "Retry attempts are bounded by the shared constant.",
      evidence: [ref("retry.ts", source), ref("retry.ts", source)],
    });
    const task = await call("oma_context", {
      query: "retry attempts",
      paths: ["retry.ts"],
      maxBytes: 6000,
    });
    assert.equal(task.features.length, 1);
    assert.equal(Object.keys(task.citations).length, 1);
    for (const feature of task.features)
      for (const claim of feature.claims)
        for (const id of [...claim.evidence, ...claim.context])
          assert.ok(task.citations[id]);
    const small = await call("oma_context", {
      query: "retry",
      mode: "orientation",
      maxBytes: 1024,
    });
    assert.ok(contextBytes(small) <= 1024);
    const scoped = await call("oma_context", {
      query: "retry",
      paths: ["other.ts"],
      mode: "orientation",
    });
    assert.equal(scoped.features.length, 0);
    await call(
      "oma_knowledge_contribute",
      { statement: "Invalid path", evidence: [ref("../outside.ts", source)] },
      true,
    );
  });
});

test("legacy feature claims remain readable without overwriting their complete claim set", async (t) => {
  const { root, source } = await fixture(t);
  await withFeatureKnowledge(root, true, async (service) => {
    const saved = await service.contribute({
      statement: "A seed note supplies captured evidence.",
      evidence: [ref("retry.ts", source)],
    });
    const claims = service.store.latest(saved.noteId)!.claims;
    service.store.contribute(
      {
        idempotencyKey: "legacy",
        baseSnapshotId: service.latestSnapshotId(),
        expectedVersion: null,
        change: "new-feature",
        durableReason: "Legacy fixture",
        feature: { id: "legacy-retry", name: "Legacy retry", aliases: [] },
        claims: [],
        provenance: { agent: "codex", sessionId: "old-session" },
        learnedFrom: [],
      },
      [
        {
          ...claims[0],
          id: "purpose",
          kind: "purpose",
          statement: "Legacy retry purpose remains available.",
        },
        {
          ...claims[0],
          id: "rule",
          kind: "constraint",
          statement: "Legacy retry rule remains available.",
        },
      ],
    );
  });
  await session(root, "claude-code", async (call) => {
    const result = await call("oma_context", {
      query: "legacy",
      mode: "orientation",
    });
    const feature = result.features.find((f: any) => f.id === "legacy-retry");
    assert.equal(feature.claims.length, 2);
    assert.equal(feature.updateToken, undefined);
    await call(
      "oma_knowledge_contribute",
      {
        statement: "Do not erase a legacy feature",
        evidence: [ref("retry.ts", source)],
        replaces: "legacy-retry@1",
      },
      true,
    );
    assert.equal(
      (await call("oma_knowledge_inspect", { noteId: "legacy-retry" })).claims
        .length,
      2,
    );
  });
});
