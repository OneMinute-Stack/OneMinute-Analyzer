import {compactUsage} from '../usage-retention.js';
import {pruneHistory} from '../changes/retention.js';
import {syncProjectUsage} from '../project-usage.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import {ChangeJournal} from '../changes/store.js';
import {Store} from '../explanation/providers/store.js';
export const DEFAULT_CHAT_LIMIT=15;
export const MAX_CHAT_LIMIT=1000;
export function validateChatLimit(value:unknown):number {
 if(!Number.isSafeInteger(value)||(value as number)<1||(value as number)>MAX_CHAT_LIMIT)throw Error(`Enter a whole number from 1 to ${MAX_CHAT_LIMIT}.`);
 return value as number;
}
export function chatLimit(journal:ChangeJournal){return validateChatLimit(Number(journal.metadata('chatRetentionLimit')??DEFAULT_CHAT_LIMIT));}
type Retired={id:string;sessionId:string|null;turnId:string|null};
/** Delete conversation records, retaining shared source history used by the relationship graph. */
export async function pruneChats(database:string,directory:string,limit?:number){
 if(limit!==undefined)validateChatLimit(limit);
 await fs.mkdir(path.dirname(database),{recursive:true});
 const journal=new ChangeJournal(database,false),db=journal.db,store=new Store(directory);
 try{return await store.exclusive(async()=>{
  // Capture final native usage before deleting the task boundaries needed to attribute it.
  const root=journal.metadata('root');
  if(root&&db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_tasks'").get()){
   const retiring=db.prepare("SELECT id FROM agent_tasks WHERE state!='active' AND id NOT IN (SELECT id FROM agent_tasks ORDER BY rowid DESC LIMIT ?)").all(limit??chatLimit(journal)) as {id:string}[];
   if(retiring.length){const {captureAgentUsage}=await import('./usage.js');for(const task of retiring)await captureAgentUsage(journal,root,task.id,directory);}
  }
  await syncProjectUsage(journal,directory);
  compactUsage(journal);
  const retired:Retired[]=db.transaction(()=>{
   if(limit!==undefined)journal.setMetadata('chatRetentionLimit',String(limit));
   const pending=JSON.parse(journal.metadata('chatRetentionPending')??'[]') as Retired[];
   if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_tasks'").get())return pending;
   const rows=db.prepare("SELECT id,sessionId,turnId FROM agent_tasks WHERE state!='active' AND id NOT IN (SELECT id FROM agent_tasks ORDER BY rowid DESC LIMIT ?)").all(chatLimit(journal)) as Retired[];
   if(!rows.length)return pending;
   const cutoff=db.prepare("SELECT MIN(json_extract(e.payload,'$.occurredAt')) AS time FROM (SELECT startEventId FROM agent_tasks ORDER BY rowid DESC LIMIT ?) t JOIN agent_events e ON e.id=t.startEventId").get(chatLimit(journal)) as {time:string|null};
   if(cutoff.time)journal.setMetadata('chatRetentionCutoff',cutoff.time);
   for(const row of rows){
    db.prepare('DELETE FROM agent_associations WHERE taskId=?').run(row.id);
    db.prepare('DELETE FROM agent_task_usage WHERE taskId=?').run(row.id);
    db.prepare('DELETE FROM agent_tasks WHERE id=?').run(row.id);
    if(row.sessionId&&row.turnId)db.prepare('DELETE FROM agent_request_titles WHERE sessionId=? AND turnId=? AND NOT EXISTS (SELECT 1 FROM agent_tasks WHERE sessionId=? AND turnId=?)').run(row.sessionId,row.turnId,row.sessionId,row.turnId);
   }
   if(rows.length){
    // Retain events referenced by surviving boundaries or operation evidence, even across turns.
    db.exec(`CREATE TEMP TABLE retention_events(id TEXT PRIMARY KEY);
      INSERT INTO retention_events SELECT e.id FROM agent_events e WHERE e.sequence < (SELECT MIN(s.sequence) FROM agent_tasks t JOIN agent_events s ON s.id=t.startEventId)
      AND NOT EXISTS(SELECT 1 FROM agent_tasks t WHERE t.startEventId=e.id OR t.endEventId=e.id)
      AND NOT EXISTS(SELECT 1 FROM agent_associations a,json_each(a.evidence) j WHERE j.value=e.id);`);
    for(const row of rows)if(row.sessionId&&row.turnId)db.prepare(`INSERT OR IGNORE INTO retention_events SELECT e.id FROM agent_events e WHERE e.sessionId=? AND e.turnId=?
      AND NOT EXISTS(SELECT 1 FROM agent_tasks t WHERE t.startEventId=e.id OR t.endEventId=e.id OR (t.sessionId=e.sessionId AND t.turnId=e.turnId))
      AND NOT EXISTS(SELECT 1 FROM agent_associations a,json_each(a.evidence) j WHERE j.value=e.id)`).run(row.sessionId,row.turnId);
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_delivery_metrics'").get())db.exec('DELETE FROM agent_delivery_metrics WHERE eventId IN (SELECT id FROM retention_events)');
    db.exec('DELETE FROM event_snapshots WHERE eventId IN (SELECT id FROM retention_events); DELETE FROM agent_events WHERE id IN (SELECT id FROM retention_events); DROP TABLE retention_events');
   }
   if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_codex_streams'").get())db.exec(`UPDATE agent_codex_streams SET state=json_remove(state,'$.requestText','$.title') WHERE json_extract(state,'$.closed')=1 AND NOT EXISTS(SELECT 1 FROM agent_tasks t WHERE t.sessionId=json_extract(agent_codex_streams.state,'$.session') AND t.turnId=json_extract(agent_codex_streams.state,'$.turn'))`);
   const all=[...pending,...rows];journal.setMetadata('chatRetentionPending',JSON.stringify(all));return all;
  })();
  const collect=()=>{try{pruneHistory(journal,directory);journal.db.prepare("DELETE FROM metadata WHERE key='historyRetentionError'").run();}catch(error){journal.setMetadata('historyRetentionError',String(error));}};
  if(!retired.length){collect();return {limit:chatLimit(journal),deleted:0};}
  const kinds=['finding','plan','approval','reservation','completion','evidence'];
  const records=(await Promise.all(kinds.map(kind=>store.list<any>(kind)))).flat();
  const roots=new Set(records.filter(r=>retired.some(t=>r.data.taskId===t.id||r.data.packet?.taskId===t.id||(t.sessionId&&t.turnId&&r.data.type==='request-conversation-context'&&r.data.sessionId===t.sessionId&&r.data.turnId===t.turnId))).map(r=>r.id));
  const references=(value:unknown):string[]=>typeof value==='string'&&/^(finding|plan|approval|reservation|completion|evidence)-[a-f0-9]{64}$/.test(value)?[value]:Array.isArray(value)?value.flatMap(references):value&&typeof value==='object'?Object.values(value).flatMap(references):[];
  // Expand related receipts in both directions, but preserve anything shared with a retained task.
  const connected=(seeds:Set<string>)=>{let changed=true;while(changed){changed=false;for(const r of records){const refs=references(r.data);if(seeds.has(r.id)||refs.some(id=>seeds.has(id))){for(const id of [r.id,...refs])if(!seeds.has(id)){seeds.add(id);changed=true;}}}}return seeds;};
  const keep=connected(new Set(records.filter(r=>!roots.has(r.id)&&(r.data.taskId||r.data.packet?.taskId||r.data.type==='request-conversation-context')).map(r=>r.id)));
  const remove=connected(roots);
  for(const r of records)if(remove.has(r.id)&&!keep.has(r.id))await fs.rm(path.join(directory,r.kind,r.id+'.json'),{force:true});
  for(const t of retired)if(/^[a-f0-9-]{36}$/.test(t.id))await fs.rm(path.join(directory,'automatic-claims',t.id),{force:true});
  journal.setMetadata('chatRetentionPending','[]');
  collect();
  // Freed pages can be reused by subsequent chats; avoid a blocking full VACUUM on the live journal.
  return {limit:chatLimit(journal),deleted:retired.length};
 });}finally{journal.close();}
}
