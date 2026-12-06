import {test} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {createNavigatorServer, NavigatorQueries} from '../src/mcp/server.js';
import {setupProjectAgents} from '../src/project-engine/setup.js';
const decode=(r:any)=>JSON.parse(r.content[0].text);
async function fixture(t:any){const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'oma-identity-')));t.after(()=>fs.rm(root,{recursive:true,force:true}));return root;}
async function connection(t:any,root:string){const server=createNavigatorServer(root),client=new Client({name:'codex',version:'test'}),[a,b]=InMemoryTransport.createLinkedPair();await server.connect(a);await client.connect(b);t.after(async()=>{await client.close();await server.close();});return client;}
test('identity is lightweight, canonical, available with access disabled, and versions remain accurate',async t=>{
 const root=await fixture(t),client=await connection(t,root);
 const result=decode(await client.callTool({name:'oma_identity',arguments:{expectedWorkspaceRoot:root}}));
 assert.equal(result.project.workspaceRoot,root);assert.equal(result.project.protocolVersion,1);assert.equal(result.project.serverVersion,JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url),'utf8')).version);assert.match(result.project.id,/^workspace-v1:[a-f0-9]{64}$/);
 assert.deepEqual(await fs.readdir(root),[]);
 await fs.mkdir(path.join(root,'.oneminute'));await fs.writeFile(path.join(root,'.oneminute/agent-integrations.json'),JSON.stringify({enabled:false,codex:false,claude:false}));
 assert.deepEqual((await client.listTools()).tools.map(t=>t.name),['oma_identity']);
 const denied=await client.callTool({name:'oma_context',arguments:{query:'x'}});assert.equal(denied.isError,true);assert.deepEqual(decode(denied).project,result.project);
 assert.deepEqual(decode(await client.callTool({name:'oma_identity',arguments:{}})).project,result.project);
});
test('wrong roots reject before retrieval, refresh or mutation; aliases are accepted; errors retain identity',async t=>{
 const a=await fixture(t),b=await fixture(t),queries=new NavigatorQueries(a);t.after(()=>queries.close());
 let evidenceAccess=false;(queries as any).execute=async()=>{evidenceAccess=true;throw Error('must not run');};
 for(const name of ['oma_context','oma_search','oma_graph_status']){
  const result=await queries.call(name,{...(name==='oma_graph_status'?{refresh:true}:{query:'marker'}),expectedWorkspaceRoot:b});assert.equal(result.isError,true);assert.equal(decode(result).code,'PROJECT_MISMATCH');assert.equal(decode(result).project.workspaceRoot,a);
 }
 const contribution={idempotencyKey:'test',baseSnapshotId:1,expectedVersion:null,change:'new-feature',durableReason:'A durable boundary validation test.',feature:{id:'test-feature',name:'Test',aliases:[]},claims:[{id:'test-claim',kind:'purpose',statement:'Test project identity before mutation.',evidence:[{file:'marker.ts',fileHash:'a'.repeat(64),startLine:1,endLine:1}],context:[]}],provenance:{agent:'test',sessionId:'test'},learnedFrom:[]};
 const mutation=await queries.call('oma_knowledge_contribute',{...contribution,expectedWorkspaceRoot:b});assert.equal(decode(mutation).code,'PROJECT_MISMATCH');
 assert.equal(evidenceAccess,false);assert.deepEqual(await fs.readdir(a),[]);
 const client=await connection(t,a),alias=path.join(b,'alias');await fs.symlink(a,alias,'dir');
 assert.equal((await client.callTool({name:'oma_identity',arguments:{expectedWorkspaceRoot:alias}})).isError,undefined);
 for(const request of [{name:'missing',arguments:{}},{name:'oma_context',arguments:{query:42}},{name:'oma_identity',arguments:{expectedWorkspaceRoot:path.join(b,'missing')}}]){
  const result=await client.callTool(request);assert.equal(result.isError,true);assert.equal(decode(result).project.workspaceRoot,a);
 }
});
test('concurrent projects, legacy callers and truncation preserve project identity',async t=>{
 const roots=await Promise.all([fixture(t),fixture(t)]);
 await Promise.all(roots.map(async(root,i)=>{await fs.writeFile(path.join(root,'marker.ts'),`export function marker() {return '${i?'BETA_ONLY':'ALPHA_ONLY'}';}\n`);await setupProjectAgents(root);}));
 const clients=await Promise.all(roots.map(root=>connection(t,root)));
 for(let round=0;round<2;round++){
  const results=await Promise.all(clients.map(c=>c.callTool({name:'oma_context',arguments:{query:'marker',paths:['marker.ts'],maxBytes:12000}})));
  results.forEach((r,i)=>{assert.equal(r.isError,undefined);const text=JSON.stringify(r);assert(text.includes(i?'BETA_ONLY':'ALPHA_ONLY'));assert(!text.includes(i?'ALPHA_ONLY':'BETA_ONLY'));assert.equal(decode(r).project.workspaceRoot,roots[i]);});
 }
 const identity=decode(await clients[0].callTool({name:'oma_identity',arguments:{}})).project;
 const small=await clients[0].callTool({name:'oma_context',arguments:{query:'marker',paths:['marker.ts'],maxBytes:1024}});
 assert.deepEqual(decode(small).project,identity);assert(Buffer.byteLength(JSON.stringify(small))<=1024);assert.equal(decode(small).truncated,true);
 const q=new NavigatorQueries(roots[0]);t.after(()=>q.close());(q as any).execute=async()=>({content:[{type:'text',text:JSON.stringify({sources:Array(50).fill({text:'x'.repeat(500)})})}]});
 const clipped=await q.call('oma_context',{query:'x',maxBytes:1024});assert.deepEqual(decode(clipped).project,identity);assert.equal(decode(clipped).truncated,true);assert(Buffer.byteLength(JSON.stringify(clipped))<=1024);
});
test('stdio servers use configured roots with swapped process working directories',async t=>{
 const roots=await Promise.all([fixture(t),fixture(t)]);
 for(let i=0;i<2;i++){
  const client=new Client({name:'codex',version:'test'});
  const transport=new StdioClientTransport({command:process.execPath,args:['--import',import.meta.resolve('tsx'),path.resolve('src/cli.ts'),'mcp',roots[i]],cwd:roots[1-i],stderr:'pipe'});
  await client.connect(transport);t.after(()=>client.close());
  assert.equal(decode(await client.callTool({name:'oma_identity',arguments:{}})).project.workspaceRoot,roots[i]);
  const mismatch=await client.callTool({name:'oma_context',arguments:{query:'marker',expectedWorkspaceRoot:roots[1-i]}});assert.equal(decode(mismatch).code,'PROJECT_MISMATCH');assert.deepEqual(await fs.readdir(roots[i]),[]);
 }
});

test('setup reports conflicting MCP targets, preserves custom configs, and generates verification instructions',async t=>{
 const root=await fixture(t),foreign=await fixture(t),configHome=await fixture(t);
 const previous=process.env.CODEX_HOME;process.env.CODEX_HOME=configHome;
 t.after(()=>{if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;});
 const entry={command:process.execPath,args:['/custom/dist/cli.js','mcp',foreign]};
 await fs.writeFile(path.join(configHome,'config.toml'),`[mcp_servers.oneminute]\ncommand = ${JSON.stringify(entry.command)}\nargs = ${JSON.stringify(entry.args)}\n`);
 const custom=JSON.stringify({mcpServers:{oma:entry}});await fs.writeFile(path.join(root,'.mcp.json'),custom);
 const report=await setupProjectAgents(root);assert(report.some(line=>line.includes('MCP workspace conflict')&&line.includes(foreign)));assert.equal(await fs.readFile(path.join(root,'.mcp.json'),'utf8'),custom);
 const skill=await fs.readFile(path.join(root,'.agents/skills/oma-project-intelligence/SKILL.md'),'utf8');assert(skill.includes('Never select a connection solely'));assert(skill.includes('expectedWorkspaceRoot'));
 for(const file of ['AGENTS.md','CLAUDE.md'])assert((await fs.readFile(path.join(root,file),'utf8')).includes('oma_identity'));
 const local=await fs.readFile(path.join(root,'.codex/config.toml'),'utf8');assert(local.includes(root));assert(!local.includes(foreign));
});


test('disabled access precedes argument errors without evidence access; workspace checks still run first', async t=>{
 const root=await fixture(t),foreign=await fixture(t);
 await fs.mkdir(path.join(root,'.oneminute'));
 const policy=path.join(root,'.oneminute/agent-integrations.json');
 const q=new NavigatorQueries(root,undefined,()=> 'codex');t.after(()=>q.close());
 let executions=0;(q as any).execute=async()=>{executions++;throw Error('evidence must not be accessed');};
 const message='Project intelligence is disabled for this agent. Check Settings → AI Agent Integration. If your client is unidentified, reconnect with a supported agent identity.';
 for(const value of [{enabled:false,codex:true,claude:true},{enabled:true,codex:false,claude:true},'malformed']){
  await fs.writeFile(policy,typeof value==='string'?value:JSON.stringify(value));
  for(const [name,args] of [['oma_context',{}],['oma_context',{query:42}],['oma_context',{query:'secret'}],['unknown',{}]] as const){
   const result=await q.call(name,args);const data=decode(result);
   assert.equal(result.isError,true);assert.equal(data.error,message);assert.equal(data.code,'ACCESS_DISABLED');
   assert.deepEqual(Object.keys(data).sort(),['code','error','project']);assert.equal(data.project.workspaceRoot,root);
  }
  assert.equal(decode(await q.call('oma_context',{query:42,expectedWorkspaceRoot:foreign})).code,'PROJECT_MISMATCH');
  for(const expectedWorkspaceRoot of [null,42,'']) assert.equal(decode(await q.call('oma_context',{query:42,expectedWorkspaceRoot})).code,'INVALID_ARGUMENTS');
  assert.equal(decode(await q.call('oma_identity',{})).project.workspaceRoot,root);
 }
 assert.equal(executions,0);assert.deepEqual(await fs.readdir(path.join(root,'.oneminute')),['agent-integrations.json']);
 await fs.writeFile(policy,JSON.stringify({enabled:true,codex:true,claude:true}));
 assert.equal(decode(await q.call('oma_context',{query:42,expectedWorkspaceRoot:root})).code,'INVALID_ARGUMENTS');
 assert.equal(executions,0);
});
