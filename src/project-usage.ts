import {createHash} from 'node:crypto';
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
 CREATE TABLE IF NOT EXISTS project_usage_receipts(id TEXT PRIMARY KEY,payload TEXT NOT NULL);`);}
 record(entries:UsageEntry[],monotonic=false){const db=this.journal.db;db.transaction(()=>{for(const raw of entries){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(raw.day)||usageDay(raw.day)!==raw.day||!raw.id||!raw.agent||!raw.model)throw Error('Invalid usage identity');
  for(const value of Object.values(raw.counts??{}))if(!Number.isSafeInteger(value)||value!<0)throw Error('Invalid token count');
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
  for(const [value,sign] of [...(old?[[JSON.parse(old.payload),-1] as const]:[]),[entry,1] as const]){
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
  // Split OMA receipts without changing lifetime totals or duplicating cached input.
  const grouped=new Map<string,typeof days[number]>();
  const receipts=this.journal.db.prepare("SELECT payload FROM project_usage_receipts WHERE json_extract(payload,'$.agent')='oma'").all() as {payload:string}[];
  for(const row of receipts){const entry=JSON.parse(row.payload) as UsageEntry,category=entry.category??'other';
   const key=JSON.stringify([entry.day,entry.model,category]);
   let group=grouped.get(key);if(!group){group={day:entry.day,agent:'oma',model:entry.model,category,totals:emptyTotals()};grouped.set(key,group);}
   mergeTotals(group.totals,entryTotals(entry));
  }
  days.push(...grouped.values());days.sort((a,b)=>a.day.localeCompare(b.day)||a.agent.localeCompare(b.agent)||a.model.localeCompare(b.model));
  return {timezone:'UTC',days,coverage:'Recorded telemetry only. Earlier deleted history and unobserved sessions cannot be reconstructed. Claude sidechains are excluded. Reasoning is part of output; cache reads and writes are part of input.'};
 }

}
/** Ingest existing receipts before retention, and backfill surviving history on demand. */
export async function syncProjectUsage(journal:ChangeJournal,directory:string){
 const usage=new ProjectUsageStore(journal),store=new Store(directory);
 const warnings:string[]=[];
 const tasks=journal.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_tasks'").get()
  ? journal.db.prepare('SELECT t.id,t.sessionId,t.turnId,e.payload FROM agent_tasks t JOIN agent_events e ON e.id=t.startEventId').all() as {id:string;sessionId:string|null;turnId:string|null;payload:string}[] : [];
 let findings=await store.list<any>('finding');
 const root=journal.metadata('root');
 if(root){
  const {captureAgentUsage}=await import('./agents/usage.js');
  // Native log snapshots may arrive after the first page visit. Import their
  // native observation IDs before considering them covered by lifetime totals.
  let refreshed=false;
  for(const task of tasks){
   const snapshots=findings.filter(r=>r.data.type==='agent-token-usage'&&r.data.taskId===task.id);
   const latest=snapshots.sort((a,b)=>(b.data.usage.inputTokens??0)+(b.data.usage.outputTokens??0)-(a.data.usage.inputTokens??0)-(a.data.usage.outputTokens??0)||Number(!!b.data.usage.records?.length)-Number(!!a.data.usage.records?.length))[0];
   if(!latest?.data.usage.records?.length){
    if(await captureAgentUsage(journal,root,task.id,directory))refreshed=true;
   }
  }
  if(refreshed)findings=await store.list<any>('finding');
 }
 for(const task of tasks){const start=JSON.parse(task.payload);if(!['codex','claude'].includes(start.provider))continue;
  const snapshots=findings.filter(r=>r.data.type==='agent-token-usage'&&r.data.taskId===task.id).map(r=>r.data);
  const captured=snapshots.sort((a,b)=>Number(!!b.usage.records?.length)-Number(!!a.usage.records?.length)||(b.usage.inputTokens??0)+(b.usage.outputTokens??0)-(a.usage.inputTokens??0)-(a.usage.outputTokens??0))[0];
  const id=`request:${start.provider}:${task.sessionId??task.id}:${task.turnId??task.id}`;
  usage.record([{id,day:usageDay(start.occurredAt),agent:start.provider,model:'Unattributed request',request:true,hasUsage:!!captured?.usage.records?.length}],true);
  if(captured?.usage.records)usage.record(captured.usage.records,true);
  // Old task-level findings lack globally deduplicable message IDs. Do not promote
  // them into lifetime usage; the per-task view remains available.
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
