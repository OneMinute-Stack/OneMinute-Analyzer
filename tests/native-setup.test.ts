import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, appendFile, mkdir, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  setupProjectAgents,
  nativeAgentSkillUrl,
} from "../src/project-engine/setup.js";
const noAgents=async(provider:'codex'|'claude')=>({provider,executable:provider,version:'unknown',capabilities:{profile:'unsupported' as const,taskBoundaries:false,providerTurnIds:false,toolIds:false,verification:'unsupported' as const,runtimeVerifiedEvents:[],diagnostics:[]}});
test("project setup installs configurations and preserves existing server/skill choices", async () => {
  const root = await mkdtemp(join(tmpdir(), "oma-setup-"));
  try {
    await setupProjectAgents(root);
    const config = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"));
    assert.equal(config.mcpServers.oma.args.at(-1), await realpath(root));
    assert.match(
      await readFile(join(root, ".codex/config.toml"), "utf8"),
      /mcp_servers.oma/,
    );
    assert.match(
      await readFile(
        join(root, ".agents/skills/oma-project-intelligence/SKILL.md"),
        "utf8",
      ),
      /oma_context/,
    );
    const custom = '[mcp_servers.oma]\ncommand = "custom-server"\n';
    await writeFile(join(root, ".codex/config.toml"), custom);
    const second = await setupProjectAgents(root);
    assert(second.some((message) => message.includes("retained")));
    assert.equal(
      await readFile(join(root, ".codex/config.toml"), "utf8"),
      custom,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("development and installed skills use the canonical packaged file; legacy defaults migrate and custom text survives", async () => {
  const root = await mkdtemp(join(tmpdir(), "oma-skill-"));
  const skill = join(root, ".agents/skills/oma-project-intelligence/SKILL.md");
  try {
    const canonical = await readFile(nativeAgentSkillUrl, "utf8");
    const pkg = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    );
    assert(
      pkg.files.includes(".agents/skills/oma-project-intelligence/SKILL.md"),
    );
    await setupProjectAgents(root);
    assert.equal(await readFile(skill, "utf8"), canonical);
    assert(
      (await setupProjectAgents(root)).includes("Agent skill: up to date"),
    );
    await writeFile(
      skill,
      await readFile(
        new URL("./fixtures/legacy-native-skill.md", import.meta.url),
        "utf8",
      ),
    );
    assert(
      (await setupProjectAgents(root)).includes(
        "Agent skill: updated legacy default",
      ),
    );
    assert.equal(await readFile(skill, "utf8"), canonical);
    await writeFile(skill, "User-maintained project instructions\n");
    assert(
      (await setupProjectAgents(root)).includes(
        "Agent skill: custom instructions retained",
      ),
    );
    assert.equal(
      await readFile(skill, "utf8"),
      "User-maintained project instructions\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

import { removeProjectInstructions, initializeProjectAgents } from "../src/project-engine/setup.js";
test('dashboard initialization captures active native turns with automatic explanations disabled', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'oma-live-init-')));
  const previousHome = process.env.CODEX_HOME;
  let app: Awaited<ReturnType<typeof initializeProjectAgents>> | undefined;
  try {
    process.env.CODEX_HOME = join(root, 'agent-home');
    await mkdir(join(process.env.CODEX_HOME, 'sessions'), {recursive:true});
    await mkdir(join(root, '.oneminute'), {recursive:true});
    await writeFile(join(root, '.oneminute/automatic-explanations.json'), '{"enabled":false}');
    const file = join(process.env.CODEX_HOME, 'sessions', 'live.jsonl');
    const row = (type:string,payload:unknown) => JSON.stringify({type,payload,timestamp:new Date().toISOString()})+'\n';
    await writeFile(file, row('session_meta', {id:'live-session',cwd:root,source:'vscode',timestamp:'2020-01-01T00:00:00Z'})+row('event_msg',{type:'task_started',turn_id:'live-turn'}));
    app = await initializeProjectAgents(root, {detectAgent:noAgents,adapter:{async start(){},async close(){}}});
    assert.equal(app.collector.store.tasks()[0]?.state, 'active');
    assert.equal(app.collector.store.tasks()[0]?.boundaryQuality, 'missing');
    await appendFile(file, row('event_msg', {type:'task_complete',turn_id:'live-turn'}));
    const deadline=Date.now()+3000;
    while(app.collector.store.tasks()[0]?.state==='active' && Date.now()<deadline) await new Promise(r=>setTimeout(r,50));
    assert.equal(app.collector.store.tasks()[0]?.state, 'completed');
  } finally {
    await app?.close();
    if(previousHome===undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME=previousHome;
    await rm(root,{recursive:true,force:true});
  }
});
test("managed instructions preserve exact user content, are idempotent and disconnect independently", async () => {
  const root = await mkdtemp(join(tmpdir(), "oma-instructions-"));
  try {
    for (const original of ["User rules", "User rules\n", "User rules\r\n", ""]) {
      await writeFile(join(root, "AGENTS.md"), original);
      const report = await setupProjectAgents(root);
      assert(report.some(x => x.includes("reconnect")));
      const first = await readFile(join(root, "AGENTS.md"), "utf8");
      await setupProjectAgents(root);
      assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), first);
      await writeFile(join(root, "AGENTS.md"), first + "Added by user\n");
      assert(await removeProjectInstructions(root, "codex"));
      assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), original + "Added by user\n");
      assert.match(await readFile(join(root, "CLAUDE.md"), "utf8"), /oma_context/);
      assert.equal(await removeProjectInstructions(root, "codex"), false);
    }
    await writeFile(join(root, "CLAUDE.md"), "<!-- oneminute:graph-first:start broken -->");
    const before = await readFile(join(root, "AGENTS.md"), "utf8");
    await assert.rejects(setupProjectAgents(root), /Malformed/);
    assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), before);
  } finally { await rm(root, {recursive:true, force:true}); }
});

test("init returns only after persistent graph readiness and configures custom journal", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "oma-init-")));
  let starts = 0, closes = 0;
  const adapter = {async start(){ starts++; }, async close(){ closes++; }};
  try {
    await writeFile(join(root, "main.ts"), "export const ready = true;");
    const databasePath = join(root, ".oneminute", "custom.sqlite");
    const first = await initializeProjectAgents(root, {databasePath, adapter,detectAgent:noAgents});
    assert.equal(first.status?.status, "current");
    const generation = first.status && "generation" in first.status ? first.status.generation : undefined;
    assert.deepEqual(JSON.parse(await readFile(join(root, ".mcp.json"), "utf8")).mcpServers.oma.args.slice(-2), ["--db", databasePath]);
    assert.match(first.report.join('\n'), /Agent request capture active/);
    assert.equal(Number(await readFile(join(root, '.oneminute/agents/collector.lock'), 'utf8')), process.pid);
    await first.close();
    await assert.rejects(readFile(join(root, '.oneminute/agents/collector.lock')), {code:'ENOENT'});
    const next = await initializeProjectAgents(root, {databasePath, adapter,detectAgent:noAgents});
    try {
      assert.equal(next.status && "generation" in next.status ? next.status.generation : undefined, generation);
      assert.equal(starts, 2);
    } finally { await next.close(); }
    assert.equal(closes, 2);
  } finally { await rm(root, {recursive:true, force:true}); }
});

import {symlink} from "node:fs/promises";
import {disconnect} from "../src/agents/setup.js";
test("disconnect removes only the selected managed instructions without a hook receipt",async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),"oma-disconnect-")));
  try{
    await writeFile(join(root,"AGENTS.md"),"Keep my instructions\n");
    await setupProjectAgents(root);
    const mcp=await readFile(join(root,".mcp.json"),"utf8");
    const result=await disconnect(root,"codex");
    assert.equal(result.instructionsRemoved,true);
    assert.equal(await readFile(join(root,"AGENTS.md"),"utf8"),"Keep my instructions\n");
    assert.match(await readFile(join(root,"CLAUDE.md"),"utf8"),/oma_context/);
    assert.equal(await readFile(join(root,".mcp.json"),"utf8"),mcp);
  }finally{await rm(root,{recursive:true,force:true});}
});
test("setup refuses symlinked instructions before changing agent configuration",async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),"oma-symlink-")));
  try{
    await writeFile(join(root,"user.md"),"User owned");
    await symlink(join(root,"user.md"),join(root,"AGENTS.md"));
    await assert.rejects(setupProjectAgents(root));
    assert.equal(await readFile(join(root,"user.md"),"utf8"),"User owned");
    await assert.rejects(readFile(join(root,".mcp.json")),{code:"ENOENT"});
  }finally{await rm(root,{recursive:true,force:true});}
});
