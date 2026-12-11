// Explicit native CLI acceptance test. Uses scripted loopback responses, never external inference.
// Run after npm run build: node tests/provider-runtime.mjs [codex|claude] [routine|contribute|invalid] [watch]
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { spawn } from "node:child_process";
import Database from "better-sqlite3";
import assert from "node:assert/strict";
const provider = process.argv[2] ?? "codex",
  scenario = process.argv[3] ?? "routine",
  watch = process.argv[4] === "watch";
const base = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-native-")),
  ),
  root = path.join(base, "project"),
  config = path.join(base, "config");
await fs.mkdir(root);
await fs.mkdir(config);
await fs.writeFile(
  path.join(root, "service.ts"),
  "// Retries retain the original operation identity.\nexport const retries = 1;\n",
);
const cli = path.resolve("dist/cli.js"),
  hook = path.resolve("dist/hook.js");
const run = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env: process.env,
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 45000);
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
const version = (await run(provider, ["--version"])).stdout.match(
  /\d+\.\d+\.\d+(?:-[\w.]+)?/,
)[0];
await run(process.execPath, [cli, "changes", "init", root]);
const installed = await run(process.execPath, [
  cli,
  "agents",
  "connect",
  provider,
  "--version",
  version,
  "--project",
  root,
]);
assert.equal(installed.code, 0, installed.stderr);
const installation = JSON.parse(installed.stdout),
  receipt = path.join(root, ".oneminute/agents", installation.id + ".json");
const log = path.join(base, "hooks.jsonl"),
  wrapper = path.join(base, "hook.cjs");
await fs.writeFile(
  wrapper,
  `const fs=require('node:fs'),{spawnSync}=require('node:child_process');let input=fs.readFileSync(0,'utf8'),start=Date.now();const r=spawnSync(${JSON.stringify(process.execPath)},[${JSON.stringify(hook)},${JSON.stringify(receipt)}],{input,encoding:'utf8'});fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({input:JSON.parse(input),output:r.stdout,ms:Date.now()-start,code:r.status})+'\\n');process.stdout.write(r.stdout||'');process.stderr.write(r.stderr||'');process.exit(r.status??0);`,
);
const settings = JSON.parse(
  await fs.readFile(installation.settingsPath, "utf8"),
);
for (const groups of Object.values(settings.hooks))
  for (const group of groups)
    for (const h of group.hooks)
      h.command = `'${process.execPath}' '${wrapper}'`;
await fs.writeFile(installation.settingsPath, JSON.stringify(settings));
const q = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
let requests = 0,
  contextSeen = false,
  toolsSeen = [],
  failure;
const server = http.createServer(async (req, res) => {
  try {
    let data = "";
    for await (const chunk of req) data += chunk;
    if (req.url.includes("count_tokens")) {
      res.setHeader("Content-Type", "application/json");
      res.end('{"input_tokens":100}');
      return;
    }
    if (req.method !== "POST") {
      res.setHeader("Content-Type", "application/json");
      res.end('{"data":[]}');
      return;
    }
    const body = JSON.parse(data);
    contextSeen ||= data.includes("assess durable knowledge");
    toolsSeen = (body.tools ?? []).map((t) => t.name ?? t.function?.name);
    requests++;
    if (requests > 4) throw Error("Unexpected model request loop");
    let command;
    if (scenario !== "routine" && requests === 1) {
      // The scripted agent chooses a voluntary contribution through the same MCP
      // tool implementation. No assessment command or injected prompt is involved.
      const module = new URL("../src/mcp/server.ts", import.meta.url).href;
      const tsx = new URL(
        "../node_modules/tsx/dist/loader.mjs",
        import.meta.url,
      ).href;
      const script = `import {readFile} from 'node:fs/promises';import {createHash} from 'node:crypto';import {NavigatorQueries} from ${JSON.stringify(module)};const root=${JSON.stringify(root)};const text=await readFile(root+'/service.ts');const q=new NavigatorQueries(root);try{const result=await q.call('oma_knowledge_contribute',{expectedWorkspaceRoot:root,statement:'Retries retain the original operation identity for the caller.',evidence:[{file:'service.ts',fileHash:${scenario === "invalid" ? "'0'.repeat(64)" : "createHash('sha256').update(text).digest('hex')"},startLine:1,endLine:2}]});console.log(JSON.stringify(result));}finally{q.close();}`;
      command = [
        process.execPath,
        "--import",
        tsx,
        "--input-type=module",
        "-e",
        script,
      ]
        .map(q)
        .join(" ");
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
    const send = (type, event) =>
      res.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, ...event })}\n\n`,
      );
    if (provider === "codex") {
      const item = command
        ? {
            type: "function_call",
            id: "fc_" + requests,
            call_id: "call_" + requests,
            name: toolsSeen.includes("exec_command")
              ? "exec_command"
              : "shell_command",
            arguments: JSON.stringify(
              toolsSeen.includes("exec_command")
                ? { cmd: command, yield_time_ms: 1000 }
                : { command },
            ),
          }
        : {
            type: "message",
            id: "msg_" + requests,
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: "Fixture task complete.",
                annotations: [],
              },
            ],
          };
      send("response.created", {
        response: { id: "resp_" + requests, status: "in_progress", output: [] },
      });
      send("response.output_item.added", {
        output_index: 0,
        item: command ? { ...item, arguments: "" } : { ...item, content: [] },
      });
      if (command)
        send("response.function_call_arguments.delta", {
          item_id: item.id,
          output_index: 0,
          delta: item.arguments,
        });
      else {
        send("response.content_part.added", {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        });
        send("response.output_text.delta", {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          delta: item.content[0].text,
        });
      }
      send("response.output_item.done", { output_index: 0, item });
      send("response.completed", {
        response: {
          id: "resp_" + requests,
          status: "completed",
          output: [item],
          usage: {
            input_tokens: 100,
            output_tokens: 10,
            total_tokens: 110,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        },
      });
    } else {
      send("message_start", {
        message: {
          id: "msg_" + requests,
          type: "message",
          role: "assistant",
          content: [],
          model: body.model,
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 100,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      });
      send("content_block_start", {
        index: 0,
        content_block: command
          ? {
              type: "tool_use",
              id: "tool_" + requests,
              name: "Bash",
              input: {},
            }
          : { type: "text", text: "" },
      });
      send("content_block_delta", {
        index: 0,
        delta: command
          ? {
              type: "input_json_delta",
              partial_json: JSON.stringify({
                command,
                description: "Save optional fixture note",
              }),
            }
          : { type: "text_delta", text: "Fixture task complete." },
      });
      send("content_block_stop", { index: 0 });
      send("message_delta", {
        delta: {
          stop_reason: command ? "tool_use" : "end_turn",
          stop_sequence: null,
        },
        usage: { output_tokens: 10 },
      });
      send("message_stop", {});
    }
    res.end();
  } catch (e) {
    failure = String(e);
    res.statusCode = 500;
    res.end("{}");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = "http://127.0.0.1:" + server.address().port;
const env = {
  ...process.env,
  OMA_INTERNAL_CHAT: "0",
  CODEX_HOME: config,
  CLAUDE_CONFIG_DIR: config,
  ANTHROPIC_API_KEY: "fixture",
  ANTHROPIC_AUTH_TOKEN: "",
  ANTHROPIC_BASE_URL: url,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
  DISABLE_TELEMETRY: "1",
  CLAUDE_CODE_ENABLE_TELEMETRY: "0",
};
let args;
if (provider === "codex") {
  await fs.writeFile(
    path.join(config, "config.toml"),
    `model='fixture'\nmodel_provider='fixture'\n[projects.${JSON.stringify(root)}]\ntrust_level='trusted'\n[model_providers.fixture]\nname='fixture'\nbase_url='${url}/v1'\nwire_api='responses'\nrequires_openai_auth=false\nsupports_websockets=false\n`,
  );
  args = [
    "exec",
    "--skip-git-repo-check",
    "--dangerously-bypass-hook-trust",
    "-s",
    "workspace-write",
    "--json",
    "-C",
    root,
    "Complete the fixture task.",
  ];
} else
  args = [
    "-p",
    "Complete the fixture task.",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    "claude-sonnet-4-6",
    "--settings",
    installation.settingsPath,
    "--setting-sources",
    "project",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--allowedTools",
    "Bash",
    "--system-prompt",
    "Follow the fixture task and hook instructions.",
  ];
let collector;
if (watch) {
  collector = spawn(process.execPath, [cli, "changes", "watch", root], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  collector.stderr.resume();
  await new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(
      () => reject(Error("Collector readiness timeout")),
      10000,
    );
    collector.stdout.on("data", (chunk) => {
      text += chunk;
      if (text.includes('\"event\":\"ready\"')) {
        clearTimeout(timer);
        resolve();
      }
    });
    collector.on("error", reject);
  });
}
try {
  const result = await run(provider, args, { env });
  if (collector) {
    await new Promise((r) => setTimeout(r, 400));
    await new Promise((resolve) => {
      collector.once("exit", resolve);
      collector.kill("SIGTERM");
    });
    collector = undefined;
  }

  // Providers may flush their final transcript after Stop. Exercise the existing
  // dashboard usage refresh rather than assuming synchronous transcript delivery.
  const refreshScript = `import {ChangeJournal} from ${JSON.stringify(new URL("../src/changes/store.ts", import.meta.url).href)};import {syncProjectUsage} from ${JSON.stringify(new URL("../src/project-usage.ts", import.meta.url).href)};const j=new ChangeJournal(${JSON.stringify(path.join(root, ".oneminute/changes.sqlite"))},false);try{await syncProjectUsage(j,${JSON.stringify(path.join(root, ".oneminute/change-explanations"))});}finally{j.close();}`;
  const refreshed = await run(
    process.execPath,
    [
      "--import",
      new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url).href,
      "--input-type=module",
      "-e",
      refreshScript,
    ],
    { env },
  );
  assert.equal(refreshed.code, 0, refreshed.stderr);

  const hooks = (await fs.readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  const db = new Database(path.join(root, ".oneminute/changes.sqlite"), {
    readonly: true,
  });
  const assessmentTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE name='agent_assessments'")
    .get();
  const tasks = db.prepare("SELECT state,turnId FROM agent_tasks").all();
  const usage = db
    .prepare("SELECT payload FROM agent_task_usage")
    .all()
    .map((r) => JSON.parse(r.payload));
  const totals = db
    .prepare("SELECT totals FROM project_usage_daily")
    .all()
    .map((r) => JSON.parse(r.totals));
  db.close();
  const stops = hooks.filter((h) => h.input.hook_event_name === "Stop");
  const summary = {
    provider,
    version,
    scenario,
    watch,
    usage: usage.map((r) => r.usage),
    code: result.code,
    requests,
    contextSeen,
    toolsSeen,
    events: hooks.map((h) => ({
      event: h.input.hook_event_name,
      turn: h.input.turn_id,
      active: h.input.stop_hook_active,
      ms: h.ms,
      blocked: h.output.includes('"decision":"block"'),
    })),
    tasks,
    failure,
    base,
  };
  console.log(JSON.stringify(summary, null, 2));
  await fs.writeFile(
    path.join(base, "provider-output.json"),
    JSON.stringify(result),
  );
  assert.equal(result.code, 0, result.stderr.slice(-1200));
  assert.equal(failure, undefined);
  assert.equal(contextSeen, false);
  assert.equal(assessmentTable, undefined);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].state, "completed");
  assert.equal(stops.length, 1);
  assert.ok(
    hooks.every((h) => !h.output.trim()),
    "Hooks must never inject instructions or block completion",
  );
  assert.equal(requests, scenario === "routine" ? 1 : 2);
  assert.equal(usage.length, 1);
  assert.equal(usage[0].usage.inputTokens, requests * 100);
  assert.equal(usage[0].usage.outputTokens, requests * 10);
  assert.equal(
    totals.reduce((n, t) => n + t.requests, 0),
    1,
  );
  assert.equal(
    totals.reduce((n, t) => n + t.values.inputTokens, 0),
    requests * 100,
  );
  const findings = await fs
    .readdir(path.join(root, ".oneminute/change-explanations/finding"))
    .catch(() => []);
  for (const f of findings) {
    const record = JSON.parse(
      await fs.readFile(
        path.join(root, ".oneminute/change-explanations/finding", f),
        "utf8",
      ),
    );
    assert.notEqual(record.data.type, "agent-token-usage");
  }
  if (scenario === "contribute" || scenario === "invalid") {
    const knowledge = new Database(
      path.join(root, ".oneminute/knowledge.sqlite"),
      { readonly: true },
    );
    assert.equal(
      knowledge.prepare("SELECT COUNT(*) n FROM semantic_versions").get().n,
      scenario === "invalid" ? 0 : 1,
    );
    knowledge.close();
  }
} finally {
  collector?.kill("SIGTERM");
  server.closeAllConnections();
  server.close();
}
