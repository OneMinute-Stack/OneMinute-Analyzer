import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createNavigatorServer,navigatorTools} from '../src/mcp/server.js';
import {setupProjectAgents,nativeAgentSkillUrl} from '../src/project-engine/setup.js';
import {integrationPolicy,integrationSettings,integrationAllowed,saveIntegration} from '../src/project-engine/integration-policy.js';
import {openProjectIndex} from '../src/project-engine/service.js';
const temporary=()=>mkdtemp(path.join(tmpdir(),'oma-integrations-'));
async function connect(root:string,name:string){
 const server=createNavigatorServer(root),client=new Client({name,version:'1'});
 const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(a);await client.connect(b);return client;
}
const payload=(result:any)=>JSON.parse(result.content[0].text);

test('existing MCP connections enforce master and per-agent policy for every tool; re-enable reuses graph',async()=>{
 const root=await temporary();const clients:Client[]=[];
 try{
  await writeFile(path.join(root,'example.ts'),'export const example=1;');await setupProjectAgents(root);
  const codex=await connect(root,'codex_cli_rs'),claude=await connect(root,'claude-code'),unknown=await connect(root,'custom-client');clients.push(codex,claude,unknown);
  const before=await codex.callTool({name:'oma_graph_status',arguments:{}});assert.ok(!before.isError);
  await saveIntegration(root,{codex:false});
  assert.deepEqual((await codex.listTools()).tools.map(t=>t.name),['oma_identity']);
  assert.ok(!(await codex.callTool({name:'oma_identity',arguments:{}})).isError);
  for(const tool of navigatorTools.filter(t=>t.name!=='oma_identity')){const result=await codex.callTool({name:tool.name,arguments:{}});assert.equal(result.isError,true);assert.match(payload(result).error,/disabled/);}
  assert.ok(!(await claude.callTool({name:'oma_search',arguments:{query:'example'}})).isError);
  assert.equal((await unknown.callTool({name:'oma_search',arguments:{query:'example'}})).isError,true);
  await saveIntegration(root,{enabled:false});
  assert.equal((await claude.callTool({name:'oma_search',arguments:{query:'example'}})).isError,true);
  await saveIntegration(root,{enabled:true});assert.equal(await integrationAllowed(root,'codex'),false);
  await saveIntegration(root,{codex:true});
  const after=await codex.callTool({name:'oma_graph_status',arguments:{}});assert.ok(!after.isError);
  assert.equal(payload(after).generation,payload(before).generation);assert.equal(payload(after).snapshot,payload(before).snapshot);
  assert.equal((await codex.listTools()).tools.length,navigatorTools.length);
 }finally{await Promise.all(clients.map(c=>c.close()));await rm(root,{recursive:true,force:true});}
});

test('settings survive setup and restart, preserve user configuration, and update only managed instructions and skills',async()=>{
 const root=await temporary();
 try{
  await writeFile(path.join(root,'AGENTS.md'),'My custom rules\n');await setupProjectAgents(root);
  const codex=await readFile(path.join(root,'.codex/config.toml'),'utf8'),claude=await readFile(path.join(root,'.mcp.json'),'utf8');
  await saveIntegration(root,{claude:false});await saveIntegration(root,{enabled:false});
  const disabledSkill=await readFile(path.join(root,'.agents/skills/oma-project-intelligence/SKILL.md'),'utf8');assert.match(disabledSkill,/Codex disabled; Claude Code disabled/);
  await setupProjectAgents(root);
  assert.deepEqual(await integrationPolicy(root),{enabled:false,codex:true,claude:false});
  assert.equal(await readFile(path.join(root,'.codex/config.toml'),'utf8'),codex);assert.equal(await readFile(path.join(root,'.mcp.json'),'utf8'),claude);
  assert.match(await readFile(path.join(root,'AGENTS.md'),'utf8'),/^My custom rules\n/);
  assert.match(await readFile(path.join(root,'AGENTS.md'),'utf8'),/disabled for Codex/);
  await saveIntegration(root,{enabled:true});await saveIntegration(root,{claude:true});
  assert.equal(await readFile(path.join(root,'.agents/skills/oma-project-intelligence/SKILL.md'),'utf8'),await readFile(nativeAgentSkillUrl,'utf8'));
  await writeFile(path.join(root,'.agents/skills/oma-project-intelligence/SKILL.md'),'My custom skill\n');
  const result=await saveIntegration(root,{codex:false});assert.ok(result.diagnostics.some(d=>/Custom/.test(d)));
  assert.equal(await readFile(path.join(root,'.agents/skills/oma-project-intelligence/SKILL.md'),'utf8'),'My custom skill\n');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('disabled intelligence does not gate internal graph refresh or change tracking and explanation settings',async()=>{
 const root=await temporary();
 try{
  await setupProjectAgents(root);await writeFile(path.join(root,'main.ts'),'export const one=1;');
  const index=await openProjectIndex(root);
  try{
   await index.index.refresh();const generation=index.index.generation();
   await writeFile(path.join(root,'.oneminute/automatic-explanations.json'),'original policy');
   await saveIntegration(root,{enabled:false});await writeFile(path.join(root,'main.ts'),'export const two=2;');
   await index.index.refresh();assert.ok((index.index.generation()??0)>(generation??0));
   assert.equal(await readFile(path.join(root,'.oneminute/automatic-explanations.json'),'utf8'),'original policy');
   assert.equal(await integrationAllowed(root,'codex'),false);
  }finally{index.close();}
 }finally{await rm(root,{recursive:true,force:true});}
});

test('malformed policies fail closed and concurrent toggles retain both preferences',async()=>{
 const root=await temporary();
 try{
  assert.deepEqual((await integrationSettings(root)).configured,{codex:false,claude:false});
  await setupProjectAgents(root);assert.deepEqual((await integrationSettings(root)).configured,{codex:true,claude:true});
  await Promise.all([saveIntegration(root,{codex:false}),saveIntegration(root,{claude:false})]);
  assert.deepEqual(await integrationPolicy(root),{enabled:true,codex:false,claude:false});
  await assert.rejects(saveIntegration(root,{enabled:'false'}));
  await writeFile(path.join(root,'.oneminute/agent-integrations.json'),'broken');
  assert.equal(await integrationAllowed(root,'codex'),false);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('instruction symlinks and custom text survive while access is disabled',async()=>{
 const root=await temporary();
 try{
  await setupProjectAgents(root);await rm(path.join(root,'AGENTS.md'));await writeFile(path.join(root,'user.md'),'User instructions');await symlink(path.join(root,'user.md'),path.join(root,'AGENTS.md'));
  const result=await saveIntegration(root,{enabled:false});assert.ok(result.diagnostics.some(d=>/could not be updated/.test(d)));
  assert.equal(await integrationAllowed(root,'codex'),false);assert.equal(await readFile(path.join(root,'user.md'),'utf8'),'User instructions');
 }finally{await rm(root,{recursive:true,force:true});}
});
