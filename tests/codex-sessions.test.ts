import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {ChangeTracker} from '../src/changes/engine.js';
import {AgentCollector} from '../src/agents/collector.js';
import {RequestHistory} from '../src/agents/requests.js';
import {normalize,capabilities} from '../src/agents/adapters.js';
import {readSessionLines,sessionBelongsToProject} from '../src/agents/codex-sessions.js';
const line=(type:string,payload:any,time=new Date().toISOString())=>JSON.stringify({type,timestamp:time,payload})+'\n';
const event=(type:string,turn:string)=>line('event_msg',{type,turn_id:turn});
const wait=()=>new Promise(r=>setTimeout(r,260));
async function fixture(run:(root:string,logs:string,t:ChangeTracker,c:AgentCollector)=>Promise<void>){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'oma-session-'))),logs=path.join(root,'.logs');await fs.mkdir(logs);await fs.writeFile(path.join(root,'app.ts'),'export const value=1;\n');
 const t=await ChangeTracker.open(root);await t.scan();const c=new AgentCollector(t,{directory:logs,retainTitles:true});
 try{await run(root,logs,t,c);}finally{await c.close();await t.close();await fs.rm(root,{recursive:true,force:true});}
}
async function session(logs:string,root:string,id:string){const file=path.join(logs,id+'.jsonl');await fs.writeFile(file,line('session_meta',{id,cwd:root,source:'vscode',cli_version:'test',timestamp:'2020-01-01T00:00:00Z'}));return file;}
test('all matching sessions are observed; other projects are ignored; title and net diff reach request history',async()=>fixture(async(root,logs,t,c)=>{
 const a=await session(logs,root,'session-a'),b=await session(logs,root,'session-b'),other=await session(logs,os.tmpdir(),'other');await c.start();
 await fs.appendFile(a,event('task_started','turn-a')+line('event_msg',{type:'user_message',message:'Add a readable display for changes private remainder'}));
 await fs.appendFile(b,event('task_started','turn-b'));await fs.appendFile(other,event('task_started','foreign'));
 await wait();await c.drain();assert.equal(c.store.tasks().length,2);
 await fs.writeFile(path.join(root,'app.ts'),'export const value=2;\n');await t.scan();
 await fs.appendFile(a,event('task_complete','turn-a'));await fs.appendFile(b,event('task_complete','turn-b'));await wait();await c.drain();
 const history=new RequestHistory(t.journal),tasks=history.list().requests;const task=tasks.find(t=>t.turnId==='turn-a')!;
 assert.equal(task.title,'Add a readable display for changes…');assert.equal(task.state,'completed');assert.equal(task.boundaryQuality,'observed');
 const detail=history.inspect(task.id);assert.equal(detail.net.status,'available');assert.equal(detail.net.files[0].addedLines,1);assert.match(detail.net.reason,/asynchronous/);
 assert.equal(detail.transitions[0].attribution,'ambiguous');
 const payloads=JSON.stringify(t.journal.db.prepare('SELECT payload FROM agent_events').all());assert.ok(!payloads.includes('private remainder'));
}));
test('history is not replayed; joining an active turn is marked missing and cannot claim a complete net diff',async()=>fixture(async(root,logs,t,c)=>{
 const a=await session(logs,root,'session-a');await fs.appendFile(a,event('task_started','old')+event('task_complete','old')+event('task_started','live'));
 await c.start();assert.equal(c.store.tasks().length,1);assert.equal(c.store.tasks()[0].turnId,'live');assert.equal(c.store.tasks()[0].boundaryQuality,'missing');
 await fs.appendFile(a,event('task_complete','live'));await wait();await c.drain();assert.equal(new RequestHistory(t.journal).inspect(c.store.tasks()[0].id).net.status,'unavailable');
}));
test('hook and log copies of the same native turn produce one request',async()=>fixture(async(root,logs,t,c)=>{
 const a=await session(logs,root,'session-a');await c.start();await fs.appendFile(a,event('task_started','turn-a'));await wait();await c.drain();
 const install:any={id:'hook-installation',provider:'codex',version:'0.172.0',root,capabilities:capabilities('codex','0.172.0')};
 c.store.ingest(normalize({hook_event_name:'UserPromptSubmit',session_id:'session-a',turn_id:'turn-a'},install),0,'synchronized');
 c.store.ingest(normalize({hook_event_name:'Stop',session_id:'session-a',turn_id:'turn-a'},install),0,'synchronized');await fs.appendFile(a,event('task_complete','turn-a'));await wait();await c.drain();
 assert.equal(c.store.tasks().length,1);assert.equal(c.store.tasks()[0].state,'completed');
}));
test('restart restores offsets without replay and preserves verified boundary snapshots',async()=>fixture(async(root,logs,t,c)=>{
 const a=await session(logs,root,'session-a');await c.start();await fs.appendFile(a,event('task_started','turn-a'));await wait();await c.drain();await c.close();
 const next=new AgentCollector(t,{directory:logs,retainTitles:true});try{await next.start();assert.equal(next.store.tasks().length,1);await fs.appendFile(a,event('task_complete','turn-a'));await wait();await next.drain();assert.equal(next.store.tasks()[0].boundaryQuality,'observed');assert.equal(new RequestHistory(t.journal).inspect(next.store.tasks()[0].id).net.status,'available');}finally{await next.close();}
}));
test('partial JSONL lines wait for completion; oversized content is skipped without losing the next boundary',async()=>{
 const file=path.join(os.tmpdir(),`oma-jsonl-${Date.now()}.jsonl`);try{
  await fs.writeFile(file,'{"type":');let rows:any[]=[];assert.equal(await readSessionLines(file,0,async r=>{rows.push(r);}),0);assert.equal(rows.length,0);
  await fs.appendFile(file,'"first"}\n'+JSON.stringify({text:'x'.repeat(2_000_001)})+'\n'+JSON.stringify({type:'last'})+'\n');
  const offset=await readSessionLines(file,0,async r=>{rows.push(r);});assert.deepEqual(rows.map(r=>r.type),['first','last']);assert.equal(offset,(await fs.stat(file)).size);
 }finally{await fs.rm(file,{force:true});}
});

test('subfolders match but nested projects and other roots do not',async()=>fixture(async(root,logs)=>{
 const sub=path.join(root,'src');await fs.mkdir(sub);assert.equal(await sessionBelongsToProject(sub,root),true);
 await fs.mkdir(path.join(sub,'.oneminute'));await fs.writeFile(path.join(sub,'.oneminute','changes.sqlite'),'');assert.equal(await sessionBelongsToProject(sub,root),false);
 assert.equal(await sessionBelongsToProject(os.tmpdir(),root),false);
}));
test('new sessions are discovered while running; removed logs close capture as incomplete',async()=>fixture(async(root,logs,t,c)=>{
 await c.start();const file=path.join(logs,'new-session.jsonl');await fs.writeFile(file,line('session_meta',{id:'new-session',cwd:root,source:'vscode',timestamp:new Date().toISOString()})+event('task_started','new-turn'));
 await new Promise(r=>setTimeout(r,2150));await c.drain();assert.equal(c.store.tasks().length,1);assert.equal(c.store.tasks()[0].boundaryQuality,'observed');
 await fs.rm(file);await wait();await c.drain();assert.equal(c.store.tasks()[0].state,'incomplete');assert.equal(c.store.tasks()[0].boundaryQuality,'missing');
}));

test('a line larger than the poll budget cannot trap the durable cursor',async()=>{
 const file=path.join(os.tmpdir(),`oma-budget-${Date.now()}.jsonl`);try{
  await fs.writeFile(file,JSON.stringify({text:'x'.repeat(9*1024*1024)})+'\n'+event('task_complete','finished'));
  const rows:any[]=[];const offset=await readSessionLines(file,0,async r=>{rows.push(r);},8*1024*1024);
  assert.ok(offset>8*1024*1024);assert.equal(rows.length,0);
  const end=await readSessionLines(file,offset,async r=>{rows.push(r);},8*1024*1024);
  assert.equal(end,(await fs.stat(file)).size);assert.equal(rows[0].payload.type,'task_complete');
 }finally{await fs.rm(file,{force:true});}
});

test('restart recovers missing titles for captured turns without replaying requests',async()=>fixture(async(root,logs,t,c)=>{
 const a=await session(logs,root,'session-a');await c.start();
 await fs.appendFile(a,event('task_started','turn-a')+line('event_msg',{type:'user_message',message:'Add coupon support'})+event('task_complete','turn-a'));
 await wait();await c.drain();await c.close();
 t.journal.db.prepare('DELETE FROM agent_request_titles').run();
 const next=new AgentCollector(t,{directory:logs});
 try{await next.start();const tasks=new RequestHistory(t.journal).list().requests;assert.equal(tasks.length,1);assert.equal(tasks[0].title,'Add coupon support…');}finally{await next.close();}
}));
