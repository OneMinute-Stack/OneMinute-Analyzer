import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {removeLegacyKnowledge,legacyKnowledgeFiles} from '../scripts/cleanup-legacy-knowledge.mjs';
import {NavigatorQueries,navigatorTools} from '../src/mcp/server.js';
import {ChangeTracker} from '../src/changes/engine.js';
import {setupProjectAgents} from '../src/project-engine/setup.js';
import {retrieveChatEvidence} from '../src/dashboard-chat-retrieval.js';

const run=promisify(execFile);
async function fixture(t:any){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'oma-upgrade-')));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 await fs.mkdir(path.join(root,'.oneminute'));
 await fs.writeFile(path.join(root,'api.ts'),'export function allowance(){return 1;}\nexport function dispatch(){return allowance();}\n');
 return root;
}
async function legacy(root:string){
 for(const name of legacyKnowledgeFiles)await fs.writeFile(path.join(root,'.oneminute',name),'legacy semantic data');
}
async function absent(root:string){
 for(const name of legacyKnowledgeFiles)await assert.rejects(fs.lstat(path.join(root,'.oneminute',name)),{code:'ENOENT'});
}

test('installation removes only legacy semantic files, including orphan sidecars, and is repeatable',async t=>{
 const root=await fixture(t);
 await legacy(root);
 const preserved=['changes.sqlite','project-usage.json','change-explanations/finding/one.json','agents/session.json','custom-notes.md'];
 for(const file of preserved){const target=path.join(root,'.oneminute',file);await fs.mkdir(path.dirname(target),{recursive:true});await fs.writeFile(target,'preserve '+file);}
 for(let i=0;i<2;i++)await run(process.execPath,[path.resolve('scripts/postinstall.mjs')],{cwd:os.tmpdir(),env:{...process.env,INIT_CWD:root}});
 await absent(root);
 for(const file of preserved)assert.equal(await fs.readFile(path.join(root,'.oneminute',file),'utf8'),'preserve '+file);
 await fs.writeFile(path.join(root,'.oneminute','knowledge.sqlite-wal'),'orphan');
 assert.deepEqual(await removeLegacyKnowledge(root),['knowledge.sqlite-wal']);
});

test('cleanup neither follows a symlinked .oneminute nor deletes symlink targets',async t=>{
 const root=await fixture(t),outside=await fixture(t);
 await legacy(outside);
 await fs.rmdir(path.join(root,'.oneminute'));
 await fs.symlink(path.join(outside,'.oneminute'),path.join(root,'.oneminute'));
 await assert.rejects(removeLegacyKnowledge(root),/symlink/);
 assert.equal(await fs.readFile(path.join(outside,'.oneminute','knowledge.sqlite'),'utf8'),'legacy semantic data');
 await fs.unlink(path.join(root,'.oneminute'));
 await fs.mkdir(path.join(root,'.oneminute'));
 await fs.symlink(path.join(outside,'.oneminute','knowledge.sqlite'),path.join(root,'.oneminute','knowledge.sqlite'));
 await removeLegacyKnowledge(root);
 await absent(root);
 assert.equal(await fs.readFile(path.join(outside,'.oneminute','knowledge.sqlite'),'utf8'),'legacy semantic data');
 await fs.mkdir(path.join(root,'.oneminute','knowledge.sqlite'));
 await fs.writeFile(path.join(root,'.oneminute','knowledge.sqlite','user-file'),'keep');
 await assert.rejects(removeLegacyKnowledge(root),/expected a file/);
 assert.equal(await fs.readFile(path.join(root,'.oneminute','knowledge.sqlite','user-file'),'utf8'),'keep');
});

test('fresh projects create no semantic data; tracking and setup migrate upgrades and install graph guidance',async t=>{
 const root=await fixture(t);
 await fs.rmdir(path.join(root,'.oneminute'));
 assert.deepEqual(await removeLegacyKnowledge(root),[]);
 await assert.rejects(fs.stat(path.join(root,'.oneminute')),{code:'ENOENT'});
 let tracker=await ChangeTracker.open(root);await tracker.scan();await tracker.close();
 await absent(root);
 await legacy(root);
 tracker=await ChangeTracker.open(root);await tracker.close();await absent(root);
 await legacy(root);
 await fs.writeFile(path.join(root,'AGENTS.md'),'User instructions.\n');
 await setupProjectAgents(root);
 await absent(root);
 for(const file of ['AGENTS.md','CLAUDE.md','.agents/skills/oma-project-intelligence/SKILL.md']){
  const text=await fs.readFile(path.join(root,file),'utf8');
  assert.match(text,/optional/i);assert.doesNotMatch(text,/oma_context|oma_knowledge_/);
  if(file.endsWith('SKILL.md'))assert.match(text,/oma_search/);
  else assert.match(text,/never a prerequisite/);
 }
 assert.match(await fs.readFile(path.join(root,'AGENTS.md'),'utf8'),/^User instructions\./);
 const receipt=JSON.parse(await fs.readFile(path.join(root,'.oneminute/project-agent-setup.json'),'utf8'));
 assert.match(receipt.version,/^0\.1\.7:/);
});

test('MCP identity and wrong-workspace requests do not migrate; graph access does, without note enrichment',async t=>{
 const root=await fixture(t),other=await fixture(t);
 await legacy(root);
 const queries=new NavigatorQueries(root);t.after(()=>queries.close());
 const identity=JSON.parse((await queries.call('oma_identity',{expectedWorkspaceRoot:root})).content[0].text);
 assert.equal(identity.project.serverVersion,'0.1.7');
 assert.equal((await queries.call('oma_search',{query:'allowance',expectedWorkspaceRoot:other})).isError,true);
 assert.equal(await fs.readFile(path.join(root,'.oneminute','knowledge.sqlite'),'utf8'),'legacy semantic data');
 const call=async(name:string,args:any={})=>{
  const response=await queries.call(name,{...args,expectedWorkspaceRoot:root});
  assert.ok(!response.isError,response.content[0].text);const data=JSON.parse(response.content[0].text);
  assert.equal(data.knowledge,undefined);assert.equal(data.knowledgeOmitted,undefined);return data;
 };
 const found=await call('oma_search',{query:'allowance'});await absent(root);
 const target=found.results.find((n:any)=>n.name==='allowance');assert.ok(target);
 const dispatch=(await call('oma_search',{query:'dispatch'})).results.find((n:any)=>n.name==='dispatch');
 const args={snapshot:found.snapshot,id:target.id};
 assert.ok((await call('oma_neighbors',args)).results.length);
 assert.match((await call('oma_inspect',args)).excerpt.text,/allowance/);
 assert.equal((await call('oma_path',{snapshot:found.snapshot,source:dispatch.id,target:target.id})).result.status,'found');
 assert.equal((await call('oma_impact',args)).result.status,'ok');
 await call('oma_communities',{snapshot:found.snapshot});await call('oma_graph_status');
 for(const name of ['oma_context','oma_knowledge_contribute','oma_knowledge_inspect']){
  assert.ok(!navigatorTools.some(t=>t.name===name));
  assert.equal((await queries.call(name,{expectedWorkspaceRoot:root})).isError,true);
 }
 await absent(root);
});

test('independent Codex and Claude stdio clients expose only graph tools',async t=>{
 const root=await fixture(t);
 for(const provider of ['codex','claude-code']){
  const client=new Client({name:provider,version:'1.0'});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve('dist/cli.js'),'mcp',root],stderr:'pipe'}));
  try{
   const {tools}=await client.listTools();
   assert.deepEqual(tools.map(t=>t.name).sort(),['oma_identity','oma_search','oma_neighbors','oma_inspect','oma_path','oma_impact','oma_communities','oma_graph_status'].sort());
   const response=await client.callTool({name:'oma_search',arguments:{query:'allowance',expectedWorkspaceRoot:root}});
   assert.ok(!response.isError);assert.ok(JSON.parse((response.content as any)[0].text).results.length);
   assert.equal((await client.callTool({name:'oma_context',arguments:{expectedWorkspaceRoot:root}})).isError,true);
  }finally{await client.close();}
 }
 await absent(root);
});

test('dashboard source and dependency lookup keeps current and captured behavior without a semantic store',async t=>{
 const root=await fixture(t);
 await fs.writeFile(path.join(root,'caller.ts'),'import {allowance} from "./api.js";\nexport function call(){return allowance();}\n');
 const tracker=await ChangeTracker.open(root);t.after(()=>tracker.close());await tracker.scan();
 const snapshotId=(tracker.journal.db.prepare('SELECT MAX(id) id FROM observations').get() as any).id;
 await fs.writeFile(path.join(root,'api.ts'),'export function allowance(){return 9;}\n');
 const selection={file:'caller.ts',after:'export function call(){return allowance();}'};
 const current=await retrieveChatEvidence(root,'How does allowance work?',['caller.ts'],undefined,selection);
 assert.ok(current.some((s:any)=>s.implementationEvidence.file==='api.ts'&&s.implementationEvidence.text.includes('return 9')));
 const historical=await retrieveChatEvidence(root,'allowance',['api.ts'],snapshotId);
 assert.ok(historical.some((s:any)=>s.implementationEvidence.text.includes('return 1')&&s.implementationEvidence.freshness==='historical'));
 await absent(root);
});

test('upgrade preserves an existing graph checkpoint and exact visual change evidence',async t=>{
 const root=await fixture(t),file=path.join(root,'api.ts');
 const before=await fs.readFile(file,'utf8'),after=before.replace('return 1','return 2');
 let tracker=await ChangeTracker.open(root);await tracker.scan();
 await fs.writeFile(file,after);await tracker.scan();
 const change=tracker.journal.changes(0,100,'api.ts').at(-1)!;
 const expected=tracker.journal.diff(change.id);
 assert.equal(expected.diffStatus,'exact');assert.equal(expected.previousContent,before);assert.equal(expected.currentContent,after);
 await tracker.close();
 const first=new NavigatorQueries(root);
 const found=JSON.parse((await first.call('oma_search',{query:'allowance',expectedWorkspaceRoot:root})).content[0].text);first.close();
 await legacy(root);
 const second=new NavigatorQueries(root);
 const restored=JSON.parse((await second.call('oma_search',{query:'allowance',expectedWorkspaceRoot:root})).content[0].text);second.close();
 assert.equal(restored.snapshot,found.snapshot);assert.deepEqual(restored.results,found.results);await absent(root);
 tracker=await ChangeTracker.open(root);
 try{assert.deepEqual(tracker.journal.diff(change.id),expected);}finally{await tracker.close();}
});

test('built package removes semantic library exports and knowledge CLI',async()=>{
 const api=await import('../dist/index.js');
 for(const name of ['ChangeKnowledge','KnowledgeStore','assessKnowledge','FeatureKnowledge','FeatureStore','withFeatureKnowledge'])assert.ok(!(name in api));
 assert.ok('NativeProjectIndex' in api);
 await assert.rejects(run(process.execPath,[path.resolve('dist/cli.js'),'knowledge','change']),/Usage:/);
});
