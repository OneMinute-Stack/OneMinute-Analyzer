import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {ChangeJournal} from '../src/changes/store.js';
import {AgentStore} from '../src/agents/store.js';
import {Store} from '../src/explanation/providers/store.js';
import {chatLimit,pruneChats,validateChatLimit} from '../src/agents/retention.js';

test('retention deletes older chats and linked payloads, preserves running tasks and shared source history',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'oma-retention-')),database=path.join(root,'changes.sqlite'),directory=path.join(root,'records');
 const journal=new ChangeJournal(database,false);new AgentStore(journal);
 const store=new Store(directory);
 try{
  assert.equal(chatLimit(journal),15);
  for(let i=0;i<18;i++){
   const id=`00000000-0000-0000-0000-${String(i).padStart(12,'0')}`,event=`event-${i}`,time=new Date(1700000000000+i*1000).toISOString();
   journal.db.prepare('INSERT INTO agent_events(id,installationId,sessionId,turnId,kind,cursor,receivedAt,quality,payload) VALUES(?,?,?,?,?,?,?,?,?)').run(event,'install','session',`turn-${i}`,'task-start',0,time,'observed',JSON.stringify({occurredAt:time}));
   journal.db.prepare('INSERT INTO agent_tasks VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,'install','session',`turn-${i}`,event,null,0,0,i===0?'active':'completed','observed');
   journal.db.prepare('INSERT INTO agent_request_titles VALUES(?,?,?)').run('session',`turn-${i}`,`Prompt ${i}`);
   const plan=await store.put('plan',{messages:[{content:`Secret prompt ${i}`}]});
   await store.put('finding',{type:'request-explanation-plan',packet:{taskId:id,planId:plan.id}});
   const reservation=await store.put('reservation',{planId:plan.id});
   await store.put('completion',{reservationId:reservation.id,output:`Answer ${i}`});
   await store.put('finding',{type:'request-conversation-context',sessionId:'session',turnId:`turn-${i}`,developerRequest:`Prompt ${i}`});
  }
  journal.db.exec("CREATE TABLE agent_codex_streams(state TEXT NOT NULL)");
  journal.db.prepare('INSERT INTO agent_codex_streams VALUES(?)').run(JSON.stringify({session:'session',turn:'turn-1',closed:true,requestText:'old prompt',title:'old title'}));
  const content=journal.storeContent(Buffer.from('shared source'));
  const first=await pruneChats(database,directory);
  assert.equal(JSON.parse((journal.db.prepare('SELECT state FROM agent_codex_streams').get() as any).state).requestText,undefined);
  assert.equal(first.deleted,2); // Latest fifteen plus the older running request.
  assert.equal((journal.db.prepare('SELECT COUNT(*) AS n FROM agent_tasks').get() as any).n,16);
  assert.equal((await store.list('plan')).length,16);
  assert.equal((await store.list('completion')).length,16);
  assert.equal((await store.list<any>('finding')).filter(r=>r.data.type==='request-conversation-context').length,16);
  assert.ok(journal.db.prepare('SELECT 1 FROM blobs WHERE hash=?').get(content));
  assert.deepEqual(journal.db.pragma('foreign_key_check'),[]);
  assert.equal((await pruneChats(database,directory)).deleted,0);
  journal.db.prepare("UPDATE agent_tasks SET state='completed' WHERE state='active'").run();
  assert.equal((await pruneChats(database,directory)).deleted,1);
  assert.equal((await pruneChats(database,directory,5)).deleted,10);
  assert.equal(chatLimit(journal),5);
  assert.equal((await store.list('plan')).length,5);
  assert.equal((await store.list('completion')).length,5);
  assert.equal((journal.db.prepare('SELECT COUNT(*) AS n FROM agent_request_titles').get() as any).n,5);
  assert.deepEqual(journal.db.pragma('foreign_key_check'),[]);
  assert.equal((await pruneChats(database,directory,20)).deleted,0);
  assert.equal((await store.list('plan')).length,5); // Raising the limit cannot restore deleted chats.
 }finally{journal.close();await fs.rm(root,{recursive:true,force:true});}
});
test('retention rejects invalid limits',()=>{for(const value of [0,-1,1.5,1001,'15',null,NaN])assert.throws(()=>validateChatLimit(value));});
