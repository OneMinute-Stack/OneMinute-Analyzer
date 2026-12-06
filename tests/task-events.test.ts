import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';import {EventEmitter} from 'node:events';
import {ChangeJournal} from '../src/changes/store.js';import {AgentStore} from '../src/agents/store.js';import {taskEvents} from '../src/task-events.js';
const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const until=async(check:()=>boolean)=>{const end=Date.now()+5000;while(!check()&&Date.now()<end)await pause(100);assert.ok(check(),'Expected filesystem notification');};
test('one initial manifest; unchanged writes are silent; actual task and usage changes push once',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'oma-events-')),database=path.join(root,'changes.sqlite'),records=path.join(root,'change-explanations');await fs.mkdir(path.join(records,'finding'),{recursive:true});
 const j=new ChangeJournal(database,false);new AgentStore(j);const feed=taskEvents(database,records);
 const res=new EventEmitter() as any;const chunks:string[]=[];res.writeHead=()=>{};res.flushHeaders=()=>{};res.write=(chunk:string)=>chunks.push(chunk);res.end=()=>res.emit('close');
 try{
  feed.connect(res);assert.equal(chunks.filter(c=>c.startsWith('event: tasks')).length,1);
  feed.settingsChanged();assert.equal(chunks.filter(c=>c.startsWith('event: settings')).length,1);assert.equal(chunks.filter(c=>c.startsWith('event: tasks')).length,1);
  j.setMetadata('irrelevant','first');await pause(650);assert.equal(chunks.filter(c=>c.startsWith('event: tasks')).length,1);
  j.db.prepare('INSERT INTO agent_events VALUES(1,?,?,?,?,?,?,?,?,?)').run('event','install','session','turn','task-start',0,'now','observed','{}');
  j.db.prepare('INSERT INTO agent_tasks VALUES(?,?,?,?,?,?,?,?,?,?)').run('task','install','session','turn','event',null,0,null,'active','observed');
  await until(()=>chunks.filter(c=>c.startsWith('event: tasks')).length===2);
  j.setMetadata('irrelevant','second');await pause(650);assert.equal(chunks.filter(c=>c.startsWith('event: tasks')).length,2);
  j.db.prepare('INSERT INTO agent_events VALUES(2,?,?,?,?,?,?,?,?,?)').run('session-only','install','session',null,'session-start',0,'later','observed','{}');
  await until(()=>chunks.filter(c=>c.startsWith('event: tasks')).length===3);
  const update=chunks.filter(c=>c.startsWith('event: tasks')).at(-1)!;assert.ok(update.includes('\"sessions\":2'));
  await fs.writeFile(path.join(records,'finding','finding-'+ 'a'.repeat(64)+'.json'),JSON.stringify({data:{taskId:'task'}}));await until(()=>chunks.some(c=>c.startsWith('event: usage')));
  assert.equal(chunks.filter(c=>c.startsWith('event: usage')).length,1);assert.ok(chunks.at(-1)?.includes('task'));
 }finally{feed.close();j.close();await fs.rm(root,{recursive:true,force:true});}
});
