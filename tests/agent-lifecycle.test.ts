import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { ChangeJournal } from "../src/changes/store.js";
import { AgentStore } from "../src/agents/store.js";
import { normalize, capabilities } from "../src/agents/adapters.js";
import type { Installation, Provider } from "../src/agents/types.js";
import { ProjectUsageStore, migrateAgentUsage } from "../src/project-usage.js";
import { Store } from "../src/explanation/providers/store.js";

async function fixture(t: any) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-lifecycle-")),
  );
  await fs.mkdir(path.join(root, ".oneminute"));
  const journal = new ChangeJournal(
    path.join(root, ".oneminute/changes.sqlite"),
    false,
  );
  journal.setMetadata("root", root);
  t.after(async () => {
    journal.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const agents = new AgentStore(journal);
  return { root, journal, agents };
}
function installation(root: string, provider: Provider): Installation {
  const version = provider === "codex" ? "0.172.0" : "2.1.332";
  return {
    schemaVersion: 1,
    id: randomUUID(),
    provider,
    version,
    root,
    settingsPath: "",
    command: "",
    events: [],
    secret: "fixture",
    capabilities: capabilities(provider, version),
  };
}
for (const provider of ["codex", "claude"] as const) {
  test(`${provider}: ordinary prompts and Stop complete without memory responsibilities`, async (t) => {
    const { root, journal, agents } = await fixture(t),
      install = installation(root, provider);
    for (let i = 0; i < 3; i++) {
      const make = (name: string) =>
        normalize(
          {
            hook_event_name: name,
            session_id: "session",
            ...(provider === "codex" ? { turn_id: `turn-${i}` } : {}),
          },
          install,
        );
      agents.ingest(make("UserPromptSubmit"), i * 2, "synchronized");
      agents.ingest(make("Stop"), i * 2 + 1, "synchronized");
    }
    assert.equal(agents.tasks().length, 3);
    assert.ok(agents.tasks().every((task) => task.state === "completed"));
    assert.equal(
      journal.db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='agent_assessments'")
        .get(),
      undefined,
    );
  });
}

test("usage migration is replay-safe, preserves lifetime corrections and unrelated/corrupt findings", async (t) => {
  const { root, journal } = await fixture(t),
    directory = path.join(root, ".oneminute/change-explanations"),
    files = new Store(directory),
    usage = new ProjectUsageStore(journal);
  const entry = {
    id: "claude:s:message",
    day: "2026-12-12",
    agent: "claude",
    model: "model",
    counts: { inputTokens: 100, outputTokens: 10 },
  };
  const snapshot = (n: number) => ({
    type: "agent-token-usage" as const,
    taskId: "task",
    provider: "claude",
    state: "completed",
    usage: {
      inputTokens: 100,
      outputTokens: n,
      models: ["model"],
      source: "native",
      coverage: "observed",
      records: [{ ...entry, counts: { ...entry.counts, outputTokens: n } }],
    },
  });
  usage.record([entry], true);
  const first = await files.put("finding", snapshot(10));
  await files.put("finding", snapshot(20));
  const unrelated = await files.put("finding", {
    type: "request-conversation-context",
    taskId: "task",
  });
  const invalid = await files.put("finding", {
    ...snapshot(99),
    usage: { ...snapshot(99).usage, outputTokens: -1 },
  });
  const migrated = await migrateAgentUsage(journal, directory);
  assert.equal(migrated.migrated, 2);
  assert.equal(migrated.warnings.length, 1);
  assert.equal(usage.task("task")!.usage.outputTokens, 20);
  assert.equal(usage.task("task")!.usage.records, undefined);
  assert.equal(usage.read().days[0].totals.values.outputTokens, 20);
  assert.equal(usage.read().days[0].totals.values.inputTokens, 100);
  await files.put("finding", first.data); // crash after commit, before unlink
  await migrateAgentUsage(journal, directory);
  assert.equal(usage.read().days[0].totals.values.outputTokens, 20);
  assert.equal(usage.task("task")!.usage.outputTokens, 20);
  assert.deepEqual(
    (await fs.readdir(path.join(directory, "finding"))).sort(),
    [unrelated.id + ".json", invalid.id + ".json"].sort(),
  );
  for (let i = 0; i < 1000; i++)
    usage.recordTask({
      ...snapshot(20),
      usage: { ...snapshot(20).usage, records: [] },
    });
  assert.equal(
    (journal.db.prepare("SELECT COUNT(*) n FROM agent_task_usage").get() as any)
      .n,
    1,
  );
  assert.equal(
    (
      journal.db
        .prepare("SELECT COUNT(*) n FROM project_usage_receipts")
        .get() as any
    ).n,
    1,
  );
});

test("retention removes task usage but keeps native lifetime totals", async (t) => {
  const { root, journal, agents } = await fixture(t),
    install = installation(root, "codex"),
    usage = new ProjectUsageStore(journal);
  const { pruneChats } = await import("../src/agents/retention.js");
  for (let i = 0; i < 2; i++) {
    const start = normalize(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: randomUUID(),
        turn_id: "turn",
      },
      install,
      Date.parse("2026-12-12T00:00:00Z") + i * 1000,
    );
    agents.ingest(start, 0, "synchronized");
    const taskId = agents.tasks()[0].id;
    const stop = {
      ...start,
      id: randomUUID(),
      kind: "task-completed" as const,
      nativeEvent: "Stop",
    };
    agents.ingest(stop, 0, "synchronized");
    usage.recordTask({
      type: "agent-token-usage",
      taskId,
      provider: "codex",
      state: "completed",
      usage: {
        inputTokens: 100,
        outputTokens: 10,
        models: ["fixture"],
        source: "native",
        coverage: "observed",
        records: [
          {
            id: `codex:${i}`,
            day: "2026-12-12",
            agent: "codex",
            model: "fixture",
            counts: { inputTokens: 100, outputTokens: 10 },
          },
        ],
      },
    });
  }
  const prior = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(root, "empty-config");
  try {
    await pruneChats(
      journal.filename,
      path.join(root, ".oneminute/change-explanations"),
      1,
    );
  } finally {
    if (prior === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prior;
  }
  assert.equal(agents.tasks().length, 1);
  assert.equal(
    (journal.db.prepare("SELECT COUNT(*) n FROM agent_task_usage").get() as any)
      .n,
    1,
  );
  assert.equal(
    usage.read().days.reduce((n, r) => n + r.totals.values.inputTokens, 0),
    200,
  );
});
