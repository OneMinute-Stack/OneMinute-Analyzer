import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ChangeJournal} from '../src/changes/store.js';
import {ProjectUsageStore,syncProjectUsage,emptyTotals,mergeTotals,usageDay,type UsageEntry} from '../src/project-usage.js';
import {parseUsage} from '../src/agents/usage.js';
import {AgentStore} from '../src/agents/store.js';
import {Store} from '../src/explanation/providers/store.js';
import {pruneChats} from '../src/agents/retention.js';
import {activity,totalRows} from '../dashboard/projectUsageData.js';
async function fixture(t:import('node:test').TestContext){const root=await realpath(await mkdtemp(join(tmpdir(),'oma-project-usage-'))),database=join(root,'journal.sqlite'),directory=join(root,'records'),journal=new ChangeJournal(database,false);t.after(async()=>{if(journal.db.open)journal.close();await rm(root,{recursive:true,force:true});});return {root,database,directory,journal,usage:new ProjectUsageStore(journal)};}
const counts={inputTokens:100,cachedInputTokens:60,uncachedInputTokens:40,outputTokens:20,reasoningTokens:5,totalTokens:120};
const entry=(id='one'):UsageEntry=>({id,day:'2026-01-01',agent:'codex',model:'model-a',counts});
const json=(rows:unknown[])=>rows.map(r=>JSON.stringify(r)).join('\n');
const ctx=(turn:string,model='model-a')=>({type:'turn_context',payload:{turn_id:turn,model}});
const token=(input:number,output:number,cached?:number,reasoning?:number,time='2026-01-01T12:00:00Z')=>({timestamp:time,type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:input,output_tokens:output,...(cached===undefined?{}:{cached_input_tokens:cached}),...(reasoning===undefined?{}:{reasoning_output_tokens:reasoning})}}}});
test('Codex accounting uses per-event deltas across model/day changes; replay does not add usage',async t=>{
 const f=await fixture(t);
 const rows=[ctx('previous'),token(100,20,60,5),ctx('current'),token(160,30,90,7),token(160,30,90,7),ctx('current','model-b'),token(180,40,100,9,'2026-01-02T00:00:00Z')];
 const u=parseUsage(json(rows),'codex','s','current','2026-01-01T00:00:00Z',null)!;
 assert.equal(u.inputTokens,80);assert.equal(u.outputTokens,20);assert.equal(u.cachedInputTokens,40);assert.equal(u.reasoningTokens,4);assert.equal(u.totalTokens,100);
 assert.equal(u.records.length,2);assert.deepEqual(u.models,['model-a','model-b']);
 f.usage.record(u.records);f.usage.record(u.records);
 assert.equal(totalRows(f.usage.read().days).values.totalTokens,100);
 assert.deepEqual(f.usage.read().days.map(r=>r.day),['2026-01-01','2026-01-02']);
 assert.equal(parseUsage(json([ctx('a'),token(100,10),token(90,9)]),'codex','s','a','',null),null);
 assert.equal(parseUsage(json([ctx('a'),token(100,10,101)]),'codex','s','a','',null),null);
});
test('Claude deduplicates streaming messages across overlapping task windows; cache writes count once',async t=>{
 const f=await fixture(t);
 const message=(output:number)=>({type:'assistant',sessionId:'s',timestamp:'2026-01-01T12:00:00Z',message:{id:'message1',model:'claude-model',usage:{input_tokens:10,cache_read_input_tokens:50,cache_creation_input_tokens:5,output_tokens:output}}});
 const first=parseUsage(json([message(2)]),'claude','s',null,'2026-01-01T00:00:00Z',null)!;
 const final=parseUsage(json([message(2),message(8),{...message(80),isSidechain:true}]),'claude','s',null,'2026-01-01T01:00:00Z',null)!;
 f.usage.record(first.records);f.usage.record(final.records);f.usage.record(final.records);
 const totals=totalRows(f.usage.read().days);
 assert.equal(totals.values.totalTokens,73);assert.equal(totals.values.inputTokens,65);assert.equal(totals.values.uncachedInputTokens,15);assert.equal(totals.values.cacheWriteTokens,5);assert.equal(totals.reported.reasoningTokens,0);
});
test('absent telemetry stays unknown, including cached input and reasoning',()=>{
 const codex=parseUsage(json([ctx('a'),token(100,10)]),'codex','s','a','2026-01-01T00:00:00Z',null)!;
 assert.equal(codex.cachedInputTokens,undefined);assert.equal(codex.uncachedInputTokens,undefined);assert.equal(codex.reasoningTokens,undefined);
 const claude=parseUsage(json([{type:'assistant',sessionId:'s',timestamp:'2026-01-01T12:00:00Z',message:{id:'m',model:'claude',usage:{input_tokens:10,output_tokens:2}}}]),'claude','s',null,'2026-01-01T00:00:00Z',null)!;
 assert.equal(claude.inputTokens,undefined);assert.equal(claude.totalTokens,undefined);assert.equal(claude.outputTokens,2);
});
test('receipts update aggregates atomically, survive restart and do not write on replay',async t=>{
 const f=await fixture(t);f.usage.record([entry()]);
 const writes=()=> (f.journal.db.prepare('SELECT total_changes() n').get() as any).n;
 const before=writes();f.usage.record([entry()]);assert.equal(writes(),before);
 assert.throws(()=>f.usage.record([entry('new'),{...entry('invalid'),counts:{inputTokens:-1}}]));
 assert.equal(totalRows(f.usage.read().days).values.totalTokens,120);
 f.usage.record([{...entry(),day:'2026-01-02',model:'corrected',counts:{...counts,inputTokens:110,totalTokens:130}}]);
 assert.equal(f.usage.read().days.length,1);assert.equal(totalRows(f.usage.read().days).values.totalTokens,130);
 const other=new ChangeJournal(f.database,false);try{assert.equal(totalRows(new ProjectUsageStore(other).read().days).values.totalTokens,130);}finally{other.close();}
});
test('retention preserves daily usage and deduplication; OMA reservations stay separate',async t=>{
 const f=await fixture(t);new AgentStore(f.journal);const store=new Store(f.directory);
 for(let i=0;i<2;i++){
  const id=`00000000-0000-0000-0000-00000000000${i}`,event=`start${i}`;
  f.journal.db.prepare('INSERT INTO agent_events(id,installationId,sessionId,turnId,kind,cursor,receivedAt,quality,payload) VALUES(?,?,?,?,?,?,?,?,?)').run(event,'install','s',`turn${i}`,'task-start',0,'2026-01-01','observed',JSON.stringify({provider:'codex',occurredAt:`2026-01-0${i+1}T12:00:00Z`}));
  f.journal.db.prepare('INSERT INTO agent_tasks VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,'install','s',`turn${i}`,event,null,0,0,'completed','observed');
  await store.put('finding',{type:'agent-token-usage',taskId:id,usage:{inputTokens:100,outputTokens:20,records:[{...entry(`turn${i}`),day:`2026-01-0${i+1}`}]}});
 }
 const plan=await store.put('plan',{selection:{model:'oma-model',providerId:'local'}});
 const reservation=await store.put('reservation',{planId:plan.id,startedAt:'2026-01-02T12:00:00Z'});
 await store.put('completion',{planId:plan.id,reservationId:reservation.id,status:'completed',result:{usage:{inputTokens:30,outputTokens:5}}});
 const data=await syncProjectUsage(f.journal,f.directory);
 assert.equal(totalRows(data.days.filter(r=>r.agent==='oma')).values.totalTokens,35);
 assert.equal(totalRows(data.days.filter(r=>r.agent==='codex')).values.totalTokens,240);
 assert.equal(totalRows(data.days.filter(r=>r.agent==='codex')).requests,2);
 await pruneChats(f.database,f.directory,1);
 assert.equal((f.journal.db.prepare('SELECT count(*) n FROM agent_tasks').get() as any).n,1);
 const after=await syncProjectUsage(f.journal,f.directory);
 assert.equal(totalRows(after.days.filter(r=>r.agent==='codex')).values.totalTokens,240);
 assert.equal(totalRows(after.days.filter(r=>r.agent==='codex')).requests,2);
 f.usage.record([entry('turn0')]);assert.equal(totalRows(f.usage.read().days.filter(r=>r.agent==='codex')).values.totalTokens,240);
});
test('daily, weekly and cumulative activity uses UTC and includes prior-year totals',()=>{
 const totals=emptyTotals();totals.values.totalTokens=120;totals.reported.totalTokens=1;totals.samples=1;
 const rows=[{day:'2025-12-31',agent:'codex',model:'a',totals},{day:'2026-01-01',agent:'codex',model:'a',totals}];
 assert.equal(usageDay('2026-01-01T01:00:00+07:00'),'2025-12-31');
 const daily=activity(rows,2026,'daily','2026-01-08');assert.equal(daily.length,8);assert.equal(daily[0].tokens,120);
 const weekly=activity(rows,2026,'weekly','2026-01-08');assert.equal(weekly.length,2);assert.equal(weekly[0].end,'2026-01-04');
 const cumulative=activity(rows,2026,'cumulative','2026-01-08');assert.equal(cumulative.at(-1)!.tokens,240);
 assert.equal(mergeTotals(emptyTotals(),totals).values.totalTokens,120);
});

test('late partial telemetry cannot downgrade already observed usage or mark a known request missing',async t=>{
 const f=await fixture(t);
 const known={...entry('claude:s:m'),agent:'claude'};
 f.usage.record([known],true);
 f.usage.record([{...known,counts:{outputTokens:2}}],true);
 assert.equal(totalRows(f.usage.read().days).values.totalTokens,120);
 f.usage.record([{id:'request',day:'2026-01-01',agent:'claude',model:'Unattributed request',request:true,hasUsage:true}],true);
 f.usage.record([{id:'request',day:'2026-01-01',agent:'claude',model:'Unattributed request',request:true,hasUsage:false}],true);
 assert.equal(totalRows(f.usage.read().days).unreportedRequests,0);
});

test('OMA duplicate completion receipts count one attempt and preserve reported usage',async t=>{
 const f=await fixture(t),store=new Store(f.directory);
 const plan=await store.put('plan',{selection:{model:'oma-model',providerId:'local'}});
 const reservation=await store.put('reservation',{planId:plan.id,startedAt:'2026-01-02T12:00:00Z'});
 const base={planId:plan.id,reservationId:reservation.id};
 await store.put('completion',{...base,status:'completed',result:{usage:{inputTokens:10,outputTokens:5}}});
 await store.put('completion',{...base,status:'failed'});
 const first=await syncProjectUsage(f.journal,f.directory),second=await syncProjectUsage(f.journal,f.directory);
 for(const data of [first,second]){const totals=totalRows(data.days);assert.equal(totals.requests,1);assert.equal(totals.values.totalTokens,15);assert.equal(totals.unreportedRequests,0);}
});

test('OMA categories split the same model without changing totals; replay and legacy corrections stay exact',async t=>{
 const f=await fixture(t);
 const base={day:'2026-11-30',agent:'oma',model:'same-model',request:true,hasUsage:true,counts};
 f.usage.record([{...base,id:'oma:chat:task:send'},{...base,id:'oma:reservation'}]);
 let rows=f.usage.read().days;
 assert.deepEqual(rows.map(r=>r.category).sort(),['chatbot','code-explanation']);
 assert.equal(totalRows(rows).values.totalTokens,240);
 assert.equal(totalRows(rows).values.cachedInputTokens,120);
 f.usage.record([{...base,id:'oma:chat:task:send'}]);
 assert.equal(totalRows(f.usage.read().days).requests,2);
 // Simulate a receipt written before category metadata existed.
 f.journal.db.prepare("UPDATE project_usage_receipts SET payload=json_remove(payload,'$.category')").run();
 rows=f.usage.read().days;assert.equal(rows.length,1);assert.equal(rows[0].category,'other');
 f.usage.record([{...base,id:'oma:reservation'}],true);
 rows=f.usage.read().days;
 assert.equal(totalRows(rows).values.totalTokens,240);
 assert.equal(rows.find(r=>r.category==='code-explanation')?.totals.requests,1);
 assert.equal(rows.find(r=>r.category==='other')?.totals.requests,1);
});

test('native usage arriving after initial backfill reaches lifetime totals without double counting',async t=>{
 const f=await fixture(t);new AgentStore(f.journal);f.journal.setMetadata('root',f.root);
 f.journal.setMetadata('projectUsageBackfillVersion','1');
 const fs=await import('node:fs/promises');const previous=process.env.CODEX_HOME;process.env.CODEX_HOME=join(f.root,'codex');
 t.after(()=>{if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;});
 await fs.mkdir(join(process.env.CODEX_HOME,'sessions'),{recursive:true});
 await fs.writeFile(join(process.env.CODEX_HOME,'sessions','session-s.jsonl'),json([{type:'session_meta',payload:{id:'s'}},ctx('turn'),token(100,20,60,5)]));
 f.journal.db.prepare('INSERT INTO agent_events(id,installationId,sessionId,turnId,kind,cursor,receivedAt,quality,payload) VALUES(?,?,?,?,?,?,?,?,?)').run('start','install','s','turn','task-start',0,'2026-01-01','observed',JSON.stringify({provider:'codex',occurredAt:'2026-01-01T12:00:00Z'}));
 f.journal.db.prepare('INSERT INTO agent_tasks VALUES(?,?,?,?,?,?,?,?,?,?)').run('task','install','s','turn','start',null,0,0,'completed','observed');
 await new Store(f.directory).put('finding',{type:'agent-token-usage',taskId:'task',usage:{inputTokens:100,outputTokens:20}});
 for(let i=0;i<2;i++){
  const totals=totalRows((await syncProjectUsage(f.journal,f.directory)).days);
  assert.equal(totals.values.totalTokens,120);assert.equal(totals.values.cachedInputTokens,60);
 }
});
