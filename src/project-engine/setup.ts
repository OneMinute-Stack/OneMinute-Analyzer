import os from 'node:os';
import {runtimeFile,packageFile} from '../runtime-paths.js';
import {setupVersion} from '../agents/setup-version.js';
import {legacyMcp,codexMcpBlock,legacyCodexBlock} from './managed-mcp.js';
import {integrationPolicy,type IntegrationPolicy} from './integration-policy.js';
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Only known, unmodified legacy defaults are migrated; user-written skills are retained.
const legacySkillHashes = new Set([
  "8bdd47f77a644ca95daea5efbe60f351d623dae843a83145537c027bae226142",
  "4b5187fd1d1f2721749b0588763596a58cead3b75269d8279c3d56484a5e3814",
  "82ed88fc7fc143bac8c7dbaa90b113c1045c43519ad0904d134974bb3fbf77bb",
  "aa1d0a12602283eeedf56f853426486f9bf1beb9f40c411a85efc471cf88af87",
]);
export const nativeAgentSkillUrl = packageFile('.agents/skills/oma-project-intelligence/SKILL.md');

/** Project-local setup only. Preserve existing server entries and user skills. */
export async function setupProjectAgents(root: string, database?: string) {
  root = await fs.realpath(root);
  const nativeAgentSkill = await fs.readFile(nativeAgentSkillUrl, "utf8");
  const report: string[] = [];
  // Validate both files before writing either managed section or agent configuration.
  for (const file of ["AGENTS.md", "CLAUDE.md"]) managedRange(await instructionText(root, file) ?? "");
  const command = process.execPath;
  const args = [
    fileURLToPath(runtimeFile("./cli.js")),
    "mcp",
    root,
    ...(database ? ["--db", path.resolve(database)] : []),
  ];
  async function prepare(relative: string) {
    let current = root;
    for (const part of path.dirname(relative).split(path.sep)) {
      if (part === ".") continue;
      current = path.join(current, part);
      await fs.mkdir(current, { recursive: true });
      if ((await fs.lstat(current)).isSymbolicLink())
        throw Error("Agent setup refuses symlink directories");
    }
    const target = path.join(root, relative);
    try {
      if (
        !(await fs.lstat(target)).isFile() ||
        (await fs.lstat(target)).isSymbolicLink()
      )
        throw Error("Agent settings must be regular files");
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
    return target;
  }
  async function read(file: string) {
    try {
      return await fs.readFile(file, "utf8");
    } catch (error: any) {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }
  }
  async function replace(
    file: string,
    before: string | undefined,
    after: string,
  ) {
    if ((await read(file)) !== before)
      throw Error("Agent settings changed during setup");
    if (before === undefined) {
      await fs.writeFile(file, after, { flag: "wx", mode: 0o600 });
      return;
    }
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, after, { mode: 0o600 });
      await fs.rename(temp, file);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }
  const receiptFile=await prepare('.oneminute/project-agent-setup.json');
  const receiptText=await read(receiptFile);
  const previous=receiptText?JSON.parse(receiptText):{};
  const managed:any={schemaVersion:1,version:await setupVersion()};
  const claude = await prepare(".mcp.json"),
    claudeText = await read(claude);
  const config = claudeText === undefined ? {} : JSON.parse(claudeText);
  if (
    !config ||
    typeof config !== "object" ||
    Array.isArray(config) ||
    (config.mcpServers !== undefined &&
      (!config.mcpServers ||
        typeof config.mcpServers !== "object" ||
        Array.isArray(config.mcpServers)))
  )
    throw Error("Invalid project MCP settings");
  const desired={command,args};
  const current=config.mcpServers?.oma;
  const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
  const claudeManaged=!current||same(current,previous.claude)||same(current,desired)||
    (legacyMcp(current,root)&&Object.keys(current).every(k=>['command','args'].includes(k)));
  if(claudeManaged){
    if(!same(current,desired)){
      config.mcpServers={...config.mcpServers,oma:desired};
      await replace(claude,claudeText,JSON.stringify(config,null,2)+'\n');
      report.push(`Claude MCP: ${current?'updated':'configured'}`);
    }else report.push('Claude MCP: up to date');
    managed.claude=desired;
  }else report.push('Claude MCP: custom oma entry retained');
  const codex=await prepare(path.join('.codex','config.toml')),codexText=await read(codex);
  const block=codexMcpBlock(codexText??'');
  const desiredBlock=`[mcp_servers.oma]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\nstartup_timeout_sec = 30\ntool_timeout_sec = 120\n`;
  const hasOma=/^\s*\[mcp_servers\.(?:oma|"oma")\]/m.test(codexText??'');
  if(!hasOma||block&&(block.text===previous.codex||block.text.trim()===desiredBlock.trim()||legacyCodexBlock(block.text,root))){
    if(block?.text.trim()!==desiredBlock.trim()){
      const next=block?codexText!.slice(0,block.start)+desiredBlock+codexText!.slice(block.end):`${codexText??''}\n${desiredBlock}`;
      await replace(codex,codexText,next);
      report.push(`Codex MCP: ${hasOma?'updated':'configured'}`);
    }else report.push('Codex MCP: up to date');
    managed.codex=block?.text.trim()===desiredBlock.trim()?block.text:desiredBlock;
  }else report.push('Codex MCP: custom oma entry retained');
  const nextReceipt=JSON.stringify(managed,null,2)+'\n';
  if(receiptText!==nextReceipt)await replace(receiptFile,receiptText,nextReceipt);
  const skill = await prepare(
    path.join(".agents", "skills", "oma-project-intelligence", "SKILL.md"),
  );
  const priorSkill = await read(skill);
  const priorBaseSkill = priorSkill?.replace(/<!-- oneminute:integration-skill:start -->[\s\S]*?<!-- oneminute:integration-skill:end -->\n/, '');
  if (priorSkill === nativeAgentSkill) report.push("Agent skill: up to date");
  else if (
    priorSkill === undefined ||
    legacySkillHashes.has(createHash("sha256").update(priorBaseSkill!).digest("hex"))
  ) {
    await replace(skill, priorSkill, nativeAgentSkill);
    report.push(
      priorSkill === undefined
        ? "Agent skill: installed"
        : "Agent skill: updated legacy default",
    );
  } else report.push("Agent skill: custom instructions retained");
  report.push(...await syncIntegrationInstructions(root,await integrationPolicy(root)));
  report.push("Existing Codex/Claude sessions: reconnect the project MCP server and start a new session to load project instructions and tools; approve project MCP access if prompted.");
  report.push(...await mcpConflictDiagnostics(root));
  return report;
}

/** Read only: report conflicting known OMA launchers without exposing settings or credentials. */
async function mcpConflictDiagnostics(root:string) {
  const reports:string[]=[];
  const files=[path.join(root,'.codex/config.toml'),path.join(root,'.mcp.json'),
    path.join(process.env.CODEX_HOME ?? path.join(os.homedir(),'.codex'),'config.toml'),
    path.join(process.env.CLAUDE_CONFIG_DIR ?? os.homedir(),'.claude.json')];
  for (const file of new Set(files)) {
    try {
      if ((await fs.stat(file)).size > 2_000_000) continue;
      const text=await fs.readFile(file,'utf8');
      const entries:any[]=[];
      if (file.endsWith('.toml')) {
        for (const block of text.matchAll(/^\s*\[mcp_servers\.(?:oma|oneminute|"oma"|"oneminute")\]\s*\n([\s\S]*?)(?=^\s*\[|(?![\s\S]))/gm)) {
          const args=/^\s*args\s*=\s*(\[[^\n]*\])/m.exec(block[1]);
          if(args) {try {entries.push({args:JSON.parse(args[1])});}catch{/* Unrecognized TOML remains untouched. */}}
        }
      } else {
        const config=JSON.parse(text);for(const name of ['oma','oneminute'])if(config.mcpServers?.[name])entries.push(config.mcpServers[name]);
      }
      for(const entry of entries) {
        const args=entry.args;
        if(!Array.isArray(args)||args[1]!=='mcp'||typeof args[2]!=='string'||!path.isAbsolute(args[2]))continue;
        let target:string;try{target=await fs.realpath(args[2]);}catch{target=path.normalize(args[2]);}
        if(target!==root)reports.push(`MCP workspace conflict in ${file}: configured root ${target}; expected ${root}. Configuration retained. Verify oma_identity in the client before using evidence.`);
      }
    } catch {/* Missing/unreadable global configuration is not a setup failure. */}
  }
  return reports;
}

const instructionStart = "<!-- oneminute:graph-first:start";
const instructionEnd = "<!-- oneminute:graph-first:end -->";
const graphInstructions = `## Optional OMA project context
OMA is available to Codex and Claude Code when enabled for that agent. Use it when
you judge that project context, relationships or change history would help the task.
Direct source inspection and other tools are equally valid; no preliminary OMA call
is required. Persistent knowledge contributions are optional too.

If you use OMA, first verify the connection with oma_identity and an independently
determined expectedWorkspaceRoot. Verify the returned root and project ID, include
expectedWorkspaceRoot on subsequent project requests, and stop using a mismatched
connection. Never switch roots or remove the guard to bypass a mismatch.
Use oma_context with focused paths or targeted graph tools as useful. Treat graph
edges and semantic claims as qualified evidence; check freshness and inspect source
where needed. If OMA is unavailable or unhelpful, continue with ordinary tools.
Examples: search a command and use neighbors/impact before changing its callers;
use oma_context with a module path or browse named notes to reuse prior knowledge.
Optionally save an evidence-backed purpose or invariant already learned during work;
routine edits need no note, assessment or completion report.
For OMA usage details, see .agents/skills/oma-project-intelligence/SKILL.md.`;

function managedRange(text: string) {
  const start = text.indexOf(instructionStart);
  const end = text.indexOf(instructionEnd);
  if (start < 0 && end < 0) return undefined;
  const marker = /^<!-- oneminute:graph-first:start padding=(0|1|2) -->/.exec(text.slice(start));
  if (start < 0 || !marker || end < start || text.indexOf(instructionStart, start + 1) >= 0
    || text.indexOf(instructionEnd, end + 1) >= 0)
    throw Error("Malformed OMA managed instructions; preserve the file and repair the markers before retrying");
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const padding = newline.repeat(Number(marker[1]));
  const from = padding && text.slice(start - padding.length, start) === padding ? start - padding.length : start;
  let to = end + instructionEnd.length;
  if (text.slice(to, to + newline.length) === newline) to += newline.length;
  return { from, start, to, newline, marker: marker[0] };
}
async function instructionText(root: string, file: string) {
  const { captureFile } = await import("../changes/capture.js");
  try { return (await captureFile(root, file, 2_000_000, "internal")).bytes.toString("utf8"); }
  catch (error: any) { if (error.code === "ENOENT") return undefined; throw error; }
}
async function updateInstructions(root: string, file: string, remove: boolean, instructions=graphInstructions) {
  const before = await instructionText(root, file);
  const text = before ?? "", range = managedRange(text);
  if (remove && !range) return false;
  const newline = range?.newline ?? (text.includes("\r\n") ? "\r\n" : "\n");
  const padding = text.length ? (text.endsWith(newline) ? 1 : 2) : 0;
  const block = `${range?.marker ?? `${instructionStart} padding=${padding} -->`}${newline}${instructions.replace(/\n/g, newline)}${newline}${instructionEnd}${newline}`;
  const after = remove ? text.slice(0, range!.from) + text.slice(range!.to)
    : range ? text.slice(0, range.start) + block + text.slice(range.to)
    : text + newline.repeat(padding) + block;
  if (before === after) return false;
  if (await instructionText(root, file) !== before) throw Error("Project instructions changed during setup; retry");
  const target = path.join(root, file);
  if (before === undefined) await fs.writeFile(target, after, {flag:"wx", mode:0o600});
  else {
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, after, {mode:(await fs.stat(target)).mode});
      await fs.rename(temporary, target);
    } finally { await fs.rm(temporary, {force:true}); }
  }
  return true;
}

export async function removeProjectInstructions(root: string, provider: "codex" | "claude") {
  root = await fs.realpath(root);
  return updateInstructions(root, provider === "codex" ? "AGENTS.md" : "CLAUDE.md", true);
}


/** Change only owned sections/default skills; never change MCP configuration or tracking hooks. */
export async function syncIntegrationInstructions(root:string,policy:IntegrationPolicy){
 const report:string[]=[];
 for(const file of ["AGENTS.md","CLAUDE.md"])managedRange(await instructionText(root,file)??"");
 for(const [agent,file] of [['codex','AGENTS.md'],['claude','CLAUDE.md']] as const){
  const enabled=policy.enabled&&policy[agent];
  const instructions=enabled?graphInstructions
   :`## OneMinute Analyzer project intelligence\nProject intelligence is disabled for ${agent==='codex'?'Codex':'Claude Code'} in this project. Do not request OneMinute Analyzer MCP context, graph navigation or knowledge contributions. Use normal source inspection. Other agents follow their own integration setting. Code tracking, token accounting and visual explanations remain independent.`;
  if(await updateInstructions(root,file,false,instructions))
   report.push(`${agent==='codex'?'Codex':'Claude'} project instructions: updated`);
 }
 const skillPath='.agents/skills/oma-project-intelligence/SKILL.md';
 const current=await instructionText(root,skillPath);
 const canonical=await fs.readFile(nativeAgentSkillUrl,'utf8');
 const mark='<!-- oneminute:integration-skill:start -->';
 const end='<!-- oneminute:integration-skill:end -->';
 const strip=(text:string)=>text.replace(/<!-- oneminute:integration-skill:start -->[\s\S]*?<!-- oneminute:integration-skill:end -->\n/,'');
 if(current===undefined)return report;
 if(strip(current)!==canonical){report.push('Custom agent skill preserved; MCP access settings still apply.');return report;}
 // The development project may itself own the canonical package source. Do not rewrite it as installation output.
 if(await fs.realpath(path.join(root,skillPath))===await fs.realpath(fileURLToPath(nativeAgentSkillUrl))){
  report.push('Canonical development skill preserved; project instructions reflect integration settings.');return report;
 }
 const guidance=`${mark}\nProject integration access: Codex ${policy.enabled&&policy.codex?'enabled':'disabled'}; Claude Code ${policy.enabled&&policy.claude?'enabled':'disabled'}. Disabled agents must skip this skill and all OneMinute Analyzer MCP tools. Use ordinary source inspection instead.\n${end}\n`;
 const after=policy.enabled&&policy.codex&&policy.claude?canonical:canonical.replace(/^(---\r?\n[\s\S]*?\r?\n---\r?\n)/,`$1${guidance}`);
 if(current===after)return report;
 if(await instructionText(root,skillPath)!==current)throw Error('Agent skill changed during update.');
 const target=path.join(root,skillPath),temp=target+'.'+crypto.randomUUID()+'.tmp';
 try{await fs.writeFile(temp,after,{mode:(await fs.stat(target)).mode});await fs.rename(temp,target);}finally{await fs.rm(temp,{force:true});}
 report.push('Managed agent skill updated.');return report;
}


/** Setup and maintenance share the existing change tracker and journal. */
export async function initializeProjectAgents(root: string, options: import("../changes/types.js").TrackingOptions & {detectAgent?:typeof import("../agents/setup.js").detect;retentionManagedExternally?:boolean} = {}) {
  const report = await setupProjectAgents(root, options.databasePath);
  const {setupCaptureHooks}=await import('../agents/auto-setup.js');
  report.push(...await setupCaptureHooks(root,options.detectAgent));
  const { ChangeTracker } = await import("../changes/engine.js");
  const tracker = await ChangeTracker.open(root, options);
  const { AgentCollector } = await import("../agents/collector.js");
  const collector = new AgentCollector(tracker,{},!options.retentionManagedExternally);
  const close = async () => {
    try { await collector.close(); } finally { await tracker.close(); }
  };
  try {
    await tracker.start();
    await collector.start();
    report.unshift("Agent request capture active; native sessions and configured hooks are observed independently of explanation settings.");
    const status = await tracker.graphStatus();
    report.unshift(`Persistent graph: ${status?.status} · generation ${status && "generation" in status ? status.generation : "unknown"}; automatic maintenance active`);
    return { tracker, collector, close, report, status };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
