import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import {readRegular} from './delivery.js';
import {AgentStore} from './store.js';
import type {ChangeJournal} from '../changes/store.js';
import {ProjectUsageStore,usageDay,tokenFields,type Counts,type UsageEntry} from '../project-usage.js';
const count=(v:unknown):number|undefined=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:undefined;
const safeModel=(v:unknown)=>typeof v==='string'&&/^[\w.:-]{1,100}$/.test(v)?v:'Not reported';
/** Provider-native usage only. Stable identities deduplicate replay and streaming updates. */
export function parseUsage(text:string,provider:string,sessionId:string,turnId:string|null,start:string,end:string|null){
 let currentTurn:string|null=null,model='Not reported',previous:Counts={},invalid=false;
 const records=new Map<string,UsageEntry>();
 for(const line of text.split('\n')){let row:any;try{row=JSON.parse(line);}catch{continue;}
  if(provider==='codex'){
   if(row.type==='session_meta'&&row.payload?.id!==sessionId)return null;
   if(row.type==='turn_context'){currentTurn=row.payload?.turn_id??null;model=safeModel(row.payload?.model);}
   const u=row.type==='event_msg'&&row.payload?.type==='token_count'?row.payload.info?.total_token_usage:null;
   if(!u||count(u.input_tokens)===undefined||count(u.output_tokens)===undefined)continue;
   const next:Counts={inputTokens:u.input_tokens,outputTokens:u.output_tokens};
   for(const [key,raw] of [['cachedInputTokens',u.cached_input_tokens],['reasoningTokens',u.reasoning_output_tokens],['cacheWriteTokens',u.cache_write_input_tokens]] as const)if(count(raw)!==undefined)next[key]=raw;
   const delta:Counts={};let changed=false;
   for(const key of tokenFields){if(next[key]===undefined)continue;if(previous.inputTokens!==undefined&&previous[key]===undefined)continue;const base=previous[key]??0;if(next[key]!<base){if(currentTurn===turnId)invalid=true;continue;}delta[key]=next[key]!-base;changed ||= delta[key]!>0;}
   const initial=previous.inputTokens===undefined;previous=next;
   if(currentTurn!==turnId||!turnId||(!changed&&!initial))continue;
   if(delta.cachedInputTokens!==undefined){if(delta.cachedInputTokens>delta.inputTokens!)invalid=true;else delta.uncachedInputTokens=delta.inputTokens!-delta.cachedInputTokens;}
   if(delta.reasoningTokens!==undefined&&delta.reasoningTokens>delta.outputTokens!)invalid=true;
   delta.totalTokens=delta.inputTokens!+delta.outputTokens!;
   const time=typeof row.timestamp==='string'?row.timestamp:start;
   // Cumulative counters identify the same native observation across transcript replay.
   const id=`codex:${sessionId}:${turnId}:${next.inputTokens}:${next.outputTokens}`;
   records.set(id,{id,day:Number.isFinite(Date.parse(time))?usageDay(time):'unknown',agent:'codex',model,counts:delta});
  }else if(provider==='claude'){
   if(row.sessionId!==sessionId||row.type!=='assistant'||row.isSidechain)continue;
   const time=Date.parse(row.timestamp);if(!Number.isFinite(time)||time<Date.parse(start)||(end&&time>Date.parse(end)))continue;
   const u=row.message?.usage,id=row.message?.id;
   if(!u||typeof id!=='string'||count(u.input_tokens)===undefined||count(u.output_tokens)===undefined)continue;
   const counts:Counts={outputTokens:u.output_tokens};
   const cached=count(u.cache_read_input_tokens),write=count(u.cache_creation_input_tokens);
   if(cached!==undefined)counts.cachedInputTokens=cached;
   if(write!==undefined){counts.cacheWriteTokens=write;counts.uncachedInputTokens=u.input_tokens+write;}
   if(cached!==undefined&&write!==undefined){counts.inputTokens=u.input_tokens+cached+write;counts.totalTokens=counts.inputTokens!+counts.outputTokens!;}
   const key=`claude:${sessionId}:${id}`,prior=records.get(key);
   if(prior)for(const k of tokenFields)if(prior.counts?.[k]!==undefined)counts[k]=Math.max(counts[k]??0,prior.counts[k]!);
   records.set(key,{id:key,day:prior?.day??usageDay(row.timestamp),agent:'claude',model:safeModel(row.message.model),counts});
  }
 }
 if(invalid||!records.size)return null;
 const totals:Counts={},models=new Set<string>();
 for(const record of records.values()){models.add(record.model);for(const key of tokenFields)if(record.counts?.[key]!==undefined)totals[key]=(totals[key]??0)+record.counts[key]!;}
 // A missing component in any observation makes that task-level field incomplete.
 for(const key of tokenFields)if([...records.values()].some(r=>r.counts?.[key]===undefined))delete totals[key];
 return {...totals,models:[...models],records:[...records.values()].filter(r=>r.day!=='unknown'),source:provider==='codex'?'Native Codex counter deltas':'Claude messages within captured request boundaries',coverage:provider==='codex'?'Observed turn usage; replayed cumulative counters deduplicated':'Observed main-session messages; subagents are not included'};
}
export async function captureAgentUsage(journal:ChangeJournal,root:string,taskId:string,directory=path.join(root,'.oneminute/change-explanations')){
 const store=new AgentStore(journal,false),task=store.inspect(taskId).task,start=store.evidence(task.startEventId).payload,end=task.endEventId?store.evidence(task.endEventId).payload:null;
 const usageStore=new ProjectUsageStore(journal);
 const request={id:`request:${start.provider}:${task.sessionId??task.id}:${task.turnId??task.id}`,day:usageDay(start.occurredAt),agent:start.provider,model:'Unattributed request',request:true};
 usageStore.record([{...request,hasUsage:false}],true);
 if(!task.sessionId||!/^[\w-]{1,200}$/.test(task.sessionId))return null;
 const base=start.provider==='codex'?path.join(process.env.CODEX_HOME??path.join(os.homedir(),'.codex'),'sessions'):path.join(process.env.CLAUDE_CONFIG_DIR??path.join(os.homedir(),'.claude'),'projects');
 let files:string[]=[];
 try{files=(await fs.readdir(base,{recursive:true})).filter(f=>f.endsWith('.jsonl')&&path.basename(f).includes(task.sessionId!)).map(f=>path.join(base,f));}catch{return null;}
 // A session is one main transcript. Ambiguous matches are not added together.
 if(files.length!==1)return null;
 try{
  const real=await fs.realpath(files[0]),realBase=await fs.realpath(base);if(!real.startsWith(realBase+path.sep))return null;
  const text=await readRegular(real,32*1024*1024);
  const usage=parseUsage(text,start.provider,task.sessionId!,task.turnId,start.occurredAt,end?.occurredAt??null);
  if(!usage)return null;
  const data={type:'agent-token-usage' as const,taskId,provider:start.provider,state:task.state,usage};
  journal.db.transaction(()=>{usageStore.record([{...request,hasUsage:!!usage.records.length}],true);usageStore.recordTask(data);})();return data;
 }catch{return null;}
}
