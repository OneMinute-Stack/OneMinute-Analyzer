import {USAGE_RECEIPT_LIMIT,USAGE_RECEIPT_BYTES} from './usage-retention.js';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {ChangeJournal} from './changes/store.js';
import {Store,canonical} from './explanation/providers/store.js';
import type {Completion,Plan,Reservation} from './explanation/providers/types.js';
import {tokenFields,emptyTotals,mergeTotals,entryTotals,type Counts,type UsageEntry,type UsageTotals} from './usage-types.js';
export * from './usage-types.js';
export function usageDay(time:string){const date=new Date(time);if(!Number.isFinite(date.getTime()))throw Error('Invalid usage timestamp');return date.toISOString().slice(0,10);}
/** Compact numeric receipts provide idempotence and correction deltas after task pruning.
 * No prompts, transcripts, source, prices or inferred subscription charges are stored. */
export class ProjectUsageStore {
 constructor(readonly journal:ChangeJournal){journal.db.exec(`CREATE TABLE IF NOT EXISTS project_usage_daily(day TEXT NOT NULL,agent TEXT NOT NULL,model TEXT NOT NULL,totals TEXT NOT NULL,PRIMARY KEY(day,agent,model));
 CREATE TABLE IF NOT EXISTS project_usage_receipts(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS project_usage_categories(day TEXT NOT NULL,model TEXT NOT NULL,category TEXT NOT NULL,totals TEXT NOT NULL,PRIMARY KEY(day,model,category));
 CREATE TABLE IF NOT EXISTS agent_task_usage(taskId TEXT PRIMARY KEY,payload TEXT NOT NULL);`);
 if(!journal.metadata('usageCategoriesMigrated'))journal.db.transaction(()=>{
  if(journal.metadata('usageCategoriesMigrated'))return;
  for(const row of journal.db.prepare("SELECT payload FROM project_usage_receipts WHERE json_extract(payload,'$.agent')='oma'").all() as {payload:string}[])this.category(JSON.parse(row.payload),1);
  journal.setMetadata('usageCategoriesMigrated','1');
 })();
 }
 private category(entry:UsageEntry,sign:number){
  const db=this.journal.db,category=entry.category??'other',row=db.prepare('SELECT totals FROM project_usage_categories WHERE day=? AND model=? AND category=?').get(entry.day,entry.model,category) as {totals:string}|undefined;
  const totals=mergeTotals(row?JSON.parse(row.totals):emptyTotals(),entryTotals(entry),sign);
  if(!totals.requests&&!totals.samples)db.prepare('DELETE FROM project_usage_categories WHERE day=? AND model=? AND category=?').run(entry.day,entry.model,category);
  else db.prepare('INSERT OR REPLACE INTO project_usage_categories VALUES(?,?,?,?)').run(entry.day,entry.model,category,JSON.stringify(totals));
 }
 task(taskId:string):TaskUsageSnapshot|null {
  const row=this.journal.db.prepare('SELECT payload FROM agent_task_usage WHERE taskId=?').get(taskId) as {payload:string}|undefined;
  return row?JSON.parse(row.payload):null;
 }
 /** One compact task snapshot; globally deduplicated native receipts remain the lifetime authority. */
 recordTask(data:TaskUsageSnapshot) {
  if(data.type!=='agent-token-usage'||!data.taskId||!['codex','claude'].includes(data.provider)||!data.usage)throw Error('Invalid task usage');
  for(const key of tokenFields){const n=data.usage[key];if(n!==undefined&&(!Number.isSafeInteger(n)||n<0))throw Error('Invalid token count');}
  this.journal.db.transaction(()=>{
   const records=data.usage.records??[];
   this.record(records,true);
   const old=this.task(data.taskId),{records:_,...summary}=data.usage;
   const score=(u:TaskUsageSnapshot['usage'])=>(u.inputTokens??0)+(u.outputTokens??0);
   const native=!!records.length||!!data.hasNativeRecords;
   const useOld=old&&(score(old.usage)>score(summary)||(score(old.usage)===score(summary)&&old.hasNativeRecords&&!native));
   const next={...data,usage:useOld?old.usage:summary,hasNativeRecords:useOld?!!old.hasNativeRecords:native};
   this.journal.db.prepare('INSERT INTO agent_task_usage VALUES(?,?) ON CONFLICT(taskId) DO UPDATE SET payload=excluded.payload WHERE payload!=excluded.payload').run(data.taskId,canonical(next));
  })();
 }
 record(entries:UsageEntry[],monotonic=false){const db=this.journal.db;db.transaction(()=>{for(const raw of entries){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(raw.day)||usageDay(raw.day)!==raw.day||!raw.id||!raw.agent||!raw.model)throw Error('Invalid usage identity');
  for(const value of Object.values(raw.counts??{}))if(!Number.isSafeInteger(value)||value!<0)throw Error('Invalid token count');
  if(raw.day<(this.journal.metadata('usageSealedBefore')??''))continue;
  if(raw.agent.length>100||raw.model.length>200||Buffer.byteLength(JSON.stringify(raw))>4096)throw Error('Usage receipt exceeds storage budget');
  const id=createHash('sha256').update(raw.id).digest('hex');
  const {id:_,...entry}=raw;
  if(entry.agent==='oma'&&!entry.category)entry.category=raw.id.startsWith('oma:chat:')?'chatbot':raw.id.startsWith('oma:')?'code-explanation':'other';
  const old=db.prepare('SELECT payload FROM project_usage_receipts WHERE id=?').get(id) as {payload:string}|undefined;
  if(old&&monotonic){
   const prior=JSON.parse(old.payload) as UsageEntry;
   if(entry.request)entry.hasUsage=entry.hasUsage||prior.hasUsage;
   if(!entry.counts&&prior.counts)entry.counts=prior.counts;
   if(entry.model==='Not reported'&&prior.model)entry.model=prior.model;
   if(entry.counts&&prior.counts){
    entry.counts={...entry.counts};
    for(const key of tokenFields)if(prior.counts[key]!==undefined)entry.counts[key]=Math.max(entry.counts[key]??0,prior.counts[key]!);
    entry.day=prior.day<entry.day?prior.day:entry.day;
   }
  }
  const payload=canonical(entry);
  if(old?.payload===payload)continue;
  const size=JSON.parse(this.journal.metadata('usageReceiptSize')??JSON.stringify(db.prepare('SELECT COUNT(*) count,COALESCE(SUM(length(CAST(payload AS BLOB))),0) bytes FROM project_usage_receipts').get())) as {count:number;bytes:number};
  size.count+=old?0:1;size.bytes+=Buffer.byteLength(payload)-Buffer.byteLength(old?.payload??'');
  if(size.count>USAGE_RECEIPT_LIMIT||size.bytes>USAGE_RECEIPT_BYTES)throw Error('Usage receipt quota reached; lifetime totals preserved. Retention or archival is required before recording additional telemetry.');
  this.journal.setMetadata('usageReceiptSize',JSON.stringify(size));
  for(const [value,sign] of [...(old?[[JSON.parse(old.payload),-1] as const]:[]),[entry,1] as const]){
   if(value.agent==='oma')this.category({...value,id},sign);
   const row=db.prepare('SELECT totals FROM project_usage_daily WHERE day=? AND agent=? AND model=?').get(value.day,value.agent,value.model) as {totals:string}|undefined;
   const totals=mergeTotals(row?JSON.parse(row.totals):emptyTotals(),entryTotals({...value,id}),sign);
   if(!totals.requests&&!totals.samples)db.prepare('DELETE FROM project_usage_daily WHERE day=? AND agent=? AND model=?').run(value.day,value.agent,value.model);
   else db.prepare('INSERT OR REPLACE INTO project_usage_daily VALUES(?,?,?,?)').run(value.day,value.agent,value.model,JSON.stringify(totals));
  }
  db.prepare('INSERT OR REPLACE INTO project_usage_receipts VALUES(?,?)').run(id,payload);
 }})();}
 read(){
  const rows=this.journal.db.prepare("SELECT * FROM project_usage_daily WHERE agent!='oma' ORDER BY day,agent,model").all() as {day:string;agent:string;model:string;totals:string}[];
  const days=rows.map(r=>({...r,category:undefined as UsageEntry['category'],totals:JSON.parse(r.totals) as UsageTotals}));
  // Category aggregates survive receipt expiry; no receipt scan on retrieval.
  for(const row of this.journal.db.prepare('SELECT * FROM project_usage_categories').all() as {day:string;model:string;category:UsageEntry['category'];totals:string}[])days.push({...row,agent:'oma',totals:JSON.parse(row.totals)});
  days.sort((a,b)=>a.day.localeCompare(b.day)||a.agent.localeCompare(b.agent)||a.model.localeCompare(b.model));
  return {timezone:'UTC',days,sealedBefore:this.journal.metadata('usageSealedBefore')??null,receiptRetentionDays:90,coverage:'Recorded telemetry only. Earlier deleted history and unobserved sessions cannot be reconstructed. Late corrections/backfills before sealedBefore are excluded; sealed lifetime aggregates remain authoritative. Claude sidechains are excluded. Reasoning is part of output; cache reads and writes are part of input.'};
 }

}
export interface TaskUsageSnapshot {type:'agent-token-usage';taskId:string;provider:string;state:string;hasNativeRecords?:boolean;usage:Counts&{records?:UsageEntry[];models:string[];source:string;coverage:string}}
/** Commit before unlink. Replaying after a crash cannot count native receipts twice.
 * Invalid/unrelated findings are retained; no timestamp or filename heuristic deletes them. */
export async function migrateAgentUsage(journal:ChangeJournal,directory:string){
 const usage=new ProjectUsageStore(journal),store=new Store(directory),warnings:string[]=[];
 let names:string[];try{names=await fs.readdir(path.join(directory,'finding'));}catch(e:any){if(e.code==='ENOENT')return {migrated:0,warnings};throw e;}
 let migrated=0;
 for(const name of names.filter(n=>/^finding-[a-f0-9]{64}\.json$/.test(n))){
  try{
   const record=await store.get<TaskUsageSnapshot>(name.slice(0,-5));
   if(record.data.type!=='agent-token-usage')continue;
   usage.recordTask(record.data);
   await fs.unlink(path.join(directory,'finding',name));migrated++;
  }catch(e:any){if(e.code!=='ENOENT')warnings.push(`Usage finding retained: ${name}`);}
 }
 return {migrated,warnings};
}
/** Ingest existing receipts before retention, and backfill surviving history on demand. */
export async function syncProjectUsage(journal:ChangeJournal,directory:string){
 const usage=new ProjectUsageStore(journal),store=new Store(directory);
 const warnings:string[]=[];
 const tasks=journal.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_tasks'").get()
  ? journal.db.prepare('SELECT t.id,t.sessionId,t.turnId,e.payload FROM agent_tasks t JOIN agent_events e ON e.id=t.startEventId').all() as {id:string;sessionId:string|null;turnId:string|null;payload:string}[] : [];
 warnings.push(...(await migrateAgentUsage(journal,directory)).warnings);
 const root=journal.metadata('root');
 for(const task of tasks){
  const start=JSON.parse(task.payload);if(!['codex','claude'].includes(start.provider))continue;
  let captured=usage.task(task.id);
  if(root&&!captured?.hasNativeRecords){
   const {captureAgentUsage}=await import('./agents/usage.js');
   await captureAgentUsage(journal,root,task.id,directory);captured=usage.task(task.id);
  }
  const id=`request:${start.provider}:${task.sessionId??task.id}:${task.turnId??task.id}`;
  usage.record([{id,day:usageDay(start.occurredAt),agent:start.provider,model:'Unattributed request',request:true,hasUsage:!!captured?.hasNativeRecords}],true);
  // Legacy aggregates without native identities remain task-only, never estimated lifetime usage.
 }
 for(const {data:c} of await store.list<Completion>('completion')){
  if(!c.planId||!c.reservationId)continue;
  let plan:Plan,reservation:Reservation;
  try{plan=(await store.get<Plan>(c.planId)).data;reservation=(await store.get<Reservation>(c.reservationId)).data;}
  catch{warnings.push('A OneMinute Analyzer receipt is missing its plan or timestamp; it was not estimated.');continue;}
  if(!reservation.startedAt||!plan.selection?.model)continue;
  const u=c.result?.usage as any,counts:Counts={};
  for(const key of tokenFields)if(typeof u?.[key]==='number'&&Number.isSafeInteger(u[key])&&u[key]>=0)counts[key]=u[key];
  if(counts.cacheWriteTokens===undefined&&(u?.cacheWrite30mTokens!==undefined||u?.cacheWrite12hTokens!==undefined))counts.cacheWriteTokens=(u.cacheWrite30mTokens??0)+(u.cacheWrite12hTokens??0);
  if(counts.inputTokens!==undefined&&counts.outputTokens!==undefined)counts.totalTokens=counts.inputTokens+counts.outputTokens;
  usage.record([{id:`oma:${c.reservationId}`,day:usageDay(reservation.startedAt),agent:'oma',model:plan.selection.model,request:true,hasUsage:!!Object.keys(counts).length,...(Object.keys(counts).length?{counts}:{})}],true);
 }
 if(journal.db.prepare("SELECT 1 FROM sqlite_master WHERE name='dashboard_conversations'").get()){
  const chats=journal.db.prepare('SELECT taskId,lastAttempt FROM dashboard_conversations WHERE lastAttempt IS NOT NULL').all() as {taskId:string;lastAttempt:string}[];
  for(const chat of chats){const id=`oma:chat:${chat.taskId}:${chat.lastAttempt}`,hash=createHash('sha256').update(id).digest('hex');
   const row=journal.db.prepare('SELECT payload FROM project_usage_receipts WHERE id=?').get(hash) as {payload:string}|undefined;
   if(row)usage.record([{...JSON.parse(row.payload),id,category:'chatbot'}],true);
  }
 }
 return {...usage.read(),warnings:[...new Set(warnings)]};
}
