import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ChangeTracker } from "../src/changes/engine.js";
import { RequestHistory } from '../src/agents/requests.js';
import { AgentCollector } from "../src/agents/collector.js";
import { connect, disconnect } from "../src/agents/setup.js";
import { normalize, capabilities } from "../src/agents/adapters.js";
import { deliver, agentDirectory } from "../src/agents/delivery.js";
async function fixture(
  fn: (
    root: string,
    t: ChangeTracker,
    c: AgentCollector,
    i: Awaited<ReturnType<typeof connect>>,
  ) => Promise<void>,
) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-agents-")),
  );
  await fs.writeFile(path.join(root, "code.py"), "initial\n");
  const t = await ChangeTracker.open(root);
  await t.scan();
  const c = new AgentCollector(t);
  const i = await connect(root, "claude", "2.1.332");
  try {
    await fn(root, t, c, i);
  } finally {
    await c.close();
    await t.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}
test("privacy filtering and capability downgrade", () => {
  assert.equal(capabilities("claude", "1.0.51").taskBoundaries, false);
  assert.equal(capabilities("codex", "99.0.0").profile, "unsupported");
});
test("durable dedup, legitimate repeats, exact two-task histories, manual edit stays unknown", async () =>
  fixture(async (root, t, c, i) => {
    await c.start();
    const emit = async (name: string, extra: object = {}) => {
      const e = normalize(
        {
          hook_event_name: name,
          session_id: "session",
          prompt: "PRIVATE_PROMPT",
          transcript_path: "PRIVATE_TRANSCRIPT",
          ...extra,
        },
        i,
      );
      await deliver(e, i, 0);
      await c.drain();
      return e;
    };
    const start = await emit("UserPromptSubmit");
    await deliver(start, i, 0);
    await c.drain();
    assert.equal(c.store.tasks().length, 1);
    const tool = {
      tool_name: "Write",
      tool_use_id: "tool-1",
      tool_input: { file_path: path.join(root, "code.py"), content: "first\n" },
    };
    await emit("PreToolUse", tool);
    await fs.writeFile(path.join(root, "code.py"), "first\n");
    await emit("PostToolUse", tool);
    await fs.writeFile(path.join(root, "manual.md"), "developer edit\n");
    await t.scan();
    await c.drain();
    await emit("Stop");
    await emit("UserPromptSubmit");
    const tool2 = {
      ...tool,
      tool_use_id: "tool-2",
      tool_input: { ...tool.tool_input, content: "second\r\n" },
    };
    await emit("PreToolUse", tool2);
    await fs.writeFile(path.join(root, "code.py"), "second\r\n");
    await emit("PostToolUse", tool2);
    await emit("Stop");
    const tasks = c.store.tasks();
    assert.equal(tasks.length, 2);
    assert.equal(tasks[0].state, "completed");
    const one = c.store.inspect(tasks[1].id),
      two = c.store.inspect(tasks[0].id);
    assert(
      one.associations.some((a) => a.attribution === "confirmed-operation"),
    );
    assert(
      one.associations
        .filter((a) => a.diff.path === "manual.md")
        .every((a) => a.attribution === "unknown"),
    );
    assert(
      two.associations.every(
        (a) =>
          a.diff.previousContent === "first\n" &&
          a.diff.currentContent === "second\r\n",
      ),
    );
    assert(t.journal.changes().every((c) => c.attribution === "unknown"));
    const persisted = JSON.stringify(
      t.journal.db.prepare("SELECT payload FROM agent_events").all(),
    );
    assert(!persisted.includes("PRIVATE_PROMPT"));
    assert(!persisted.includes("PRIVATE_TRANSCRIPT"));
    assert(!persisted.includes("first\\n"));
  }));
test("targeted inventory preserves unrelated files and nested exclusion rules", async () =>
  fixture(async (root, t) => {
    await fs.mkdir(path.join(root, "nested"));
    await fs.writeFile(path.join(root, "nested/.gitignore"), "ignored.py\n");
    await fs.writeFile(path.join(root, "nested/ignored.py"), "secret");
    await fs.writeFile(path.join(root, "nested/new.py"), "new");
    await fs.writeFile(path.join(root, "code.py"), "not yet captured");
    const result = await t.capturePaths(["nested/new.py", "nested/ignored.py"]);
    assert.deepEqual(
      result.changes.map((c) => c.path),
      ["nested/new.py"],
    );
    assert.equal(t.journal.revisions("code.py").length, 1);
    await fs.unlink(path.join(root, "nested/new.py"));
    const removed = await t.capturePaths(["nested/new.py"]);
    assert.equal(removed.changes[0].type, "deleted");
    assert.equal(
      t.journal.changes().some((c) => c.path === "code.py"),
      false,
    );
  }));
test("offline queue recovery has explicit late boundaries and does not fabricate identifiers", async () =>
  fixture(async (root, t, c, i) => {
    const e = normalize(
      { hook_event_name: "UserPromptSubmit", session_id: "s" },
      i,
      Date.now() - 10000,
    );
    await deliver(e, i, 0);
    await c.start();
    assert.equal(c.store.tasks()[0].boundaryQuality, "late");
    assert.equal(c.store.tasks()[0].turnId, null);
    await c.close();
    const again = new AgentCollector(t);
    await again.start();
    await deliver(e, i, 0);
    await again.drain();
    assert.equal(again.store.tasks().length, 1);
    await again.close();
  }));
test("concurrent tasks, intervening revisions, failed tools and interruption retain ambiguity", async () =>
  fixture(async (root, t, c, i) => {
    const emit = async (name: string, turn: string, extra: object = {}) => {
      const e = normalize(
        { hook_event_name: name, session_id: "s", turn_id: turn, ...extra },
        i,
      );
      await deliver(e, i, 0);
      await c.drain();
    };
    await c.start();
    await emit("UserPromptSubmit", "a");
    await emit("UserPromptSubmit", "b");
    const tool = {
      tool_name: "Write",
      tool_use_id: "x",
      tool_input: { file_path: "code.py", content: "agent" },
    };
    await emit("PreToolUse", "a", tool);
    await fs.writeFile(path.join(root, "code.py"), "manual");
    await t.capturePaths(["code.py"]);
    await fs.writeFile(path.join(root, "code.py"), "agent");
    await emit("PostToolUse", "a", tool);
    await emit("PostToolUseFailure", "b", {
      tool_name: "Bash",
      tool_use_id: "failed",
    });
    await emit("Interrupt", "a");
    await emit("StopFailure", "b");
    const rows = t.journal.db
      .prepare("SELECT * FROM agent_associations")
      .all() as any[];
    assert(rows.some((r) => r.attribution === "conflicting"));
    assert(!rows.some((r) => r.attribution === "confirmed-operation"));
    assert.deepEqual(
      c.store
        .tasks()
        .map((t) => t.state)
        .sort(),
      ["failed", "interrupted"],
    );
  }));
test("additive installation, exact removal, changed user hooks preserved", async () =>
  fixture(async (root, t, c, i) => {
    const settings = JSON.parse(await fs.readFile(i.settingsPath, "utf8"));
    settings.extra = "user setting";
    settings.hooks.Stop.push({
      hooks: [{ type: "command", command: "echo user" }],
    });
    settings.hooks.PreToolUse[0].hooks[0].timeout = 9;
    await fs.writeFile(i.settingsPath, JSON.stringify(settings));
    const result = await disconnect(root, "claude");
    assert(result.diagnostics.length);
    const after = JSON.parse(await fs.readFile(i.settingsPath, "utf8"));
    assert.equal(after.extra, "user setting");
    assert.equal(after.hooks.Stop[0].hooks[0].command, "echo user");
    assert.equal(after.hooks.PreToolUse[0].hooks[0].timeout, 9);
  }));
test("unsupported payloads have no retained raw content; authenticated tampering rejected", async () =>
  fixture(async (root, t, c, i) => {
    const e = normalize(
      {
        hook_event_name: "FutureHook",
        prompt: "DO_NOT_STORE",
        tool_input: { command: "DO_NOT_STORE" },
      },
      i,
    );
    assert.equal(e.kind, "unknown");
    await deliver(e, i, 0);
    const inbox = path.join(agentDirectory(root), "inbox");
    const f = path.join(inbox, (await fs.readdir(inbox))[0]);
    const envelope = JSON.parse(await fs.readFile(f, "utf8"));
    envelope.event.sessionId = "tampered";
    await fs.writeFile(f, JSON.stringify(envelope));
    await c.start();
    assert.equal(c.store.event(e.id), undefined);
  }));
test("restart preserves boundaries; missing Stop still degrades them; legacy hooks never fabricate tasks", async () =>
  fixture(async (root, t, c, i) => {
    await c.start();
    const e = normalize(
      { hook_event_name: "UserPromptSubmit", session_id: "s" },
      i,
    );
    await deliver(e, i, 0);
    await c.drain();
    await c.close();
    const resumed = new AgentCollector(t);
    await resumed.start();
    assert.equal(resumed.store.tasks()[0].boundaryQuality, "synchronized");
    const next = normalize(
      { hook_event_name: "UserPromptSubmit", session_id: "s" },
      i,
    );
    await deliver(next, i, 0);
    await resumed.drain();
    assert.equal(resumed.store.tasks()[1].state, "incomplete");
    await resumed.close();
    const legacy = {
      ...i,
      version: "1.0.51",
      capabilities: capabilities("claude", "1.0.51"),
    };
    assert.equal(
      normalize(
        { hook_event_name: "UserPromptSubmit", session_id: "s" },
        legacy,
      ).kind,
      "unknown",
    );
    assert.equal(
      normalize({ hook_event_name: "Stop", session_id: "s" }, legacy).kind,
      "unknown",
    );
  }));
test("path aliases normalize to the canonical project before targeted capture", async () =>
  fixture(async (root, t, c, i) => {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "oma-alias-"));
    const alias = path.join(parent, "project");
    try {
      await fs.symlink(root, alias, "dir");
      const event = normalize(
        {
          hook_event_name: "PreToolUse",
          tool_name: "Write",
          tool_input: {
            file_path: path.join(alias, "created.py"),
            content: "new",
          },
        },
        i,
      );
      assert.equal(event.files[0].path, "created.py");
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  }));
test("late prompt delivery recovers a broad candidate window without confirming authorship", async () =>
  fixture(async (root, t, c, i) => {
    await c.start();
    await fs.writeFile(path.join(root, "code.py"), "offline edit");
    await t.scan();
    await c.drain();
    const e = normalize(
      { hook_event_name: "UserPromptSubmit", session_id: "offline" },
      i,
      Date.now() - 2000,
    );
    await deliver(e, i, 0);
    await c.drain();
    const history = c.store.inspect(c.store.tasks()[0].id);
    assert.equal(history.associations.length, 1);
    assert.equal(history.associations[0].attribution, "unknown");
    assert.equal(history.task.boundaryQuality, "late");
  }));
test("missing session IDs remain events, not invented provider sessions or tasks", async () =>
  fixture(async (root, t, c, i) => {
    await c.start();
    const e = normalize({ hook_event_name: "UserPromptSubmit" }, i);
    await deliver(e, i, 0);
    await c.drain();
    assert.equal(c.store.tasks().length, 0);
    assert.equal(c.store.evidence(e.id).payload.sessionId, null);
  }));

test("synthetic Codex lifecycle: one prompt contains 13 observed changes, next prompt stays separate", async () =>
  fixture(async (root, t, c) => {
    const install = await connect(root, "codex", "0.164.0");
    await c.start();
    // Protocol fixtures, not a real coding-agent acceptance test or inferred timestamps.
    const emit = async (name:string, turn:string) => {
      const {spawn} = await import('node:child_process');
      const hook = new URL('../src/agents/hook.ts', import.meta.url);
      const {fileURLToPath} = await import('node:url');
      await new Promise<void>((resolve,reject)=>{
        const child=spawn(process.execPath,['--import','tsx',fileURLToPath(hook),path.join(agentDirectory(root),`${install.id}.json`)],{stdio:['pipe','ignore','pipe']});
        let stderr='';child.stderr.on('data',chunk=>stderr+=chunk);
        child.on('error',reject);child.on('exit',code=>code===0&&!stderr?resolve():reject(Error(`Hook failed: ${code} ${stderr}`)));
        child.stdin.end(JSON.stringify({hook_event_name:name,session_id:'codex-fixture-session',turn_id:turn}));
      });
      await c.drain();
      const row=t.journal.db.prepare('SELECT payload FROM agent_events ORDER BY sequence DESC LIMIT 1').get() as {payload:string};
      const event=JSON.parse(row.payload);assert.equal(event.nativeEvent,name);assert.equal(event.turnId,turn);return event;
    };
    const start=await emit('UserPromptSubmit','turn-one');
    for(let n=0;n<11;n++)await fs.writeFile(path.join(root,`module-${n}.ts`),`export const n = ${n};\n`);
    await t.scan();await c.drain();
    for(let n=0;n<2;n++)await fs.writeFile(path.join(root,`module-${n}.ts`),`export const n = ${n+100};\n`);
    // Stop's reconciliation must capture writes even without a watcher notification.
    const end=await emit('Stop','turn-one');
    const first=c.store.tasks()[0];
    assert.equal(first.startEventId,start.id);assert.equal(first.endEventId,end.id);
    assert.equal(first.state,'completed');assert.equal(first.boundaryQuality,'synchronized');
    const history=c.store.inspect(first.id);
    assert.equal(history.associations.length,13);
    assert.ok(history.associations.every(a=>a.attribution==='unknown'));
    const requests=new RequestHistory(t.journal);
    assert.equal(requests.list().requests.length,1);
    const request=requests.inspect(first.id);
    assert.equal(request.files.length,11);
    assert.equal(request.transitions.length,13);
    assert.equal(request.net.status,'available');
    assert.equal(request.net.files.length,11);
    assert.equal(request.interpretation.status,'not-generated');
    assert.equal(request.request.identityBasis,'native-prompt-event');
    assert.ok(request.transitions.every(a=>a.attribution==='unknown'));

    await fs.writeFile(path.join(root,'outside.ts'),'export const outside = true;\n');
    const secondStart=await emit('UserPromptSubmit','turn-two');
    await fs.writeFile(path.join(root,'module-0.ts'),'export const n = 200;\n');
    await emit('Stop','turn-two');
    const second=c.store.tasks()[0];
    assert.equal(second.startEventId,secondStart.id);
    assert.equal(c.store.tasks().length,2);
    assert.equal(c.store.inspect(second.id).associations.length,1);
    assert.equal(c.store.inspect(first.id).associations.length,13);
    assert.ok(!c.store.inspect(second.id).associations.some(a=>a.diff.path==='outside.ts'));
    assert.equal(requests.list().requests.length,2);
    assert.equal(requests.list().unassignedChanges,1);
    await emit('UserPromptSubmit','turn-revert');
    await fs.writeFile(path.join(root,'module-0.ts'),'temporary\n');await t.scan();await c.drain();
    await fs.writeFile(path.join(root,'module-0.ts'),'export const n = 200;\n');
    await emit('Stop','turn-revert');
    const reverted=requests.inspect(c.store.tasks()[0].id);
    assert.equal(reverted.transitions.length,2);
    assert.equal(reverted.net.status,'available');
    assert.equal(reverted.net.files.length,0);
    await emit('UserPromptSubmit','turn-incomplete');
    assert.equal(requests.inspect(c.store.tasks()[0].id).net.status,'unavailable');

  }));
