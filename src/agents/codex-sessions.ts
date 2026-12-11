import {ProjectUsageStore} from '../project-usage.js';
import fs from 'node:fs/promises';
import {constants,readFileSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import type {ChangeJournal} from '../changes/store.js';
import type {AgentEvent,BoundaryQuality} from './types.js';
import {promptTitle} from './adapters.js';
import {Store} from '../explanation/providers/store.js';

type Counts={inputTokens:number;outputTokens:number;cachedInputTokens:number;cacheWriteTokens:number;reasoningTokens:number};
const zero=():Counts=>({inputTokens:0,outputTokens:0,cachedInputTokens:0,cacheWriteTokens:0,reasoningTokens:0});
const count=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:0;
type State={session:string;version:string;turn:string|null;startedAt:string;title?:string;requestText?:string;closed:boolean;model:string;models?:string[];total:Counts;base:Counts;usageSeen:boolean;reset:boolean};
type Cursor={file:string;identity:string;offset:number;state:State};
const id=(v:unknown):v is string=>typeof v==='string'&&/^[\w-]{1,200}$/.test(v);
const eventId=(session:string,turn:string,kind:string)=>{const h=createHash('sha256').update(`codex-session:${session}:${turn}:${kind}`).digest('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20,32)}`;};
/** Complete bounded JSONL lines, with byte offsets. Oversized content is skipped, never retained. */
export async function readSessionLines(file:string,offset:number,onLine:(row:any,end:number)=>Promise<void>,maxBytes=Infinity){
 const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const stat=await handle.stat();if(!stat.isFile()||stat.uid!==process.getuid!())throw Error('Invalid session file');
  let position=offset,committed=offset,parts:Buffer[]=[],length=0,skipping=false;const buffer=Buffer.alloc(65536);
  // Finish the current line even when it exceeds the per-poll budget.
  // Otherwise an oversized entry is reread forever from the same offset.
  while(position<stat.size){
   const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,stat.size-position),position);if(!bytesRead)break;
   let from=0;
   for(let i=0;i<bytesRead;i++)if(buffer[i]===10){
    const piece=buffer.subarray(from,i);length+=piece.length;
    if(!skipping&&length<=2_000_000){parts.push(Buffer.from(piece));let row;try{row=JSON.parse(Buffer.concat(parts).toString('utf8'));}catch{}if(row)await onLine(row,position+i+1);}
    committed=position+i+1;parts=[];length=0;skipping=false;from=i+1;
    if(committed-offset>=maxBytes)return committed;
   }
   const rest=buffer.subarray(from,bytesRead);length+=rest.length;if(length>2_000_000){skipping=true;parts=[];}else if(!skipping)parts.push(Buffer.from(rest));
   position+=bytesRead;
  }
  return committed;
 }finally{await handle.close();}
}

/** A nested OMA project or Git checkout belongs to its own collector. */
export async function sessionBelongsToProject(cwd:string,root:string){
 let current=await fs.realpath(cwd);
 if(current!==root&&!current.startsWith(root+path.sep))return false;
 while(current!==root){
  for(const marker of ['.git',path.join('.oneminute','changes.sqlite')]){
   try{await fs.lstat(path.join(current,marker));return false;}catch(e:any){if(e.code!=='ENOENT')return false;}
  }
  current=path.dirname(current);
 }
 return true;
}

/** Observe native local logs; no hook execution, credential access, or model requests. */
export class CodexSessions {
 private cursors=new Map<string,Cursor>();private ignored=new Map<string,string>();private discoveredAt=0;private lastPoll=0;
 private retainContext(){try{return JSON.parse(readFileSync(path.join(this.root,'.oneminute/automatic-explanations.json'),'utf8')).enabled===true;}catch(e:any){return e.code==='ENOENT';}}
 private readonly installedAt=Date.now();private readonly installationId:string;
 constructor(private journal:ChangeJournal,private root:string,private emit:(event:AgentEvent,quality:BoundaryQuality)=>Promise<void>,private options:{directory?:string;retainTitles?:boolean}={}){
  journal.db.exec('CREATE TABLE IF NOT EXISTS agent_codex_streams(file TEXT PRIMARY KEY,identity TEXT NOT NULL,offset INTEGER NOT NULL,state TEXT NOT NULL)');
  this.installationId=journal.metadata('codexSessionObserverId')??randomUUID();journal.setMetadata('codexSessionObserverId',this.installationId);
 }
 private event(s:State,kind:AgentEvent['kind'],time:string):AgentEvent{
  return {schemaVersion:1,id:eventId(s.session,s.turn!,kind),provider:'codex',installationId:this.installationId,providerVersion:s.version,
   sessionId:s.session,turnId:s.turn,toolId:null,kind,nativeEvent:kind==='task-start'?'task_started':kind==='task-completed'?'task_complete':'turn_aborted',
   source:'codex-session-log',outcome:kind==='task-completed'?'succeeded':kind==='task-interrupted'?'interrupted':'unknown',occurredAt:time,deadline:0,tool:null,files:[],
   prompt:{retained:false,present:!!s.title,...(s.title?{title:s.title}:{})},capabilities:{profile:'codex-session-log',taskBoundaries:true,providerTurnIds:true,toolIds:false,verification:'documented',runtimeVerifiedEvents:[],diagnostics:['Asynchronous native log observation; not a synchronized command hook.']}};
 }
 private save(c:Cursor){if(c.state.closed&&!this.journal.db.prepare('SELECT 1 FROM agent_tasks WHERE sessionId=? AND turnId=?').get(c.state.session,c.state.turn)){delete c.state.requestText;delete c.state.title;}this.journal.db.prepare('INSERT OR REPLACE INTO agent_codex_streams VALUES(?,?,?,?)').run(c.file,c.identity,c.offset,JSON.stringify(c.state));}
 private async usage(s:State){
  if(!s.turn||!s.usageSeen||s.reset)return;
  const task=this.journal.db.prepare("SELECT t.id,t.state FROM agent_tasks t JOIN agent_events e ON e.id=t.startEventId WHERE t.sessionId=? AND t.turnId=? AND json_extract(e.payload,'$.provider')='codex' LIMIT 1").get(s.session,s.turn) as {id:string;state:string}|undefined;
  if(!task)return;
  const totals=zero();for(const key of Object.keys(totals) as (keyof Counts)[]){if(s.total[key]<s.base[key])return;totals[key]=s.total[key]-s.base[key];}
  new ProjectUsageStore(this.journal).recordTask({type:'agent-token-usage',taskId:task.id,provider:'codex',state:task.state,usage:{...totals,models:s.models?.length?s.models:[s.model],source:'Native Codex turn totals',coverage:'Reported turn usage'}});
 }
 private async row(c:Cursor,r:any,live:boolean){
  const s=c.state,p=r.payload??{},time=typeof r.timestamp==='string'?r.timestamp:'';
  if(r.type==='session_meta'){if(p.id!==s.session||!(await sessionBelongsToProject(p.cwd??'',this.root)))throw Error('Session identity changed');return;}
  if(r.type==='turn_context'&&(!p.turn_id||p.turn_id===s.turn)){
   if(typeof p.model==='string'&&/^[\w.:-]{1,100}$/.test(p.model)){s.model=p.model;s.models=[...new Set([...(s.models??[]),p.model])];}return;
  }
  if(r.type!=='event_msg')return;
  if(p.type==='task_started'&&id(p.turn_id)){
   if(s.turn===p.turn_id)return;
   if(live&&s.turn&&!s.closed)await this.emit({...this.event(s,'task-interrupted',time),kind:'session-end',id:eventId(s.session,s.turn,'missing-stop')},'missing');
   s.turn=p.turn_id;s.startedAt=time;s.closed=false;s.models=[];delete s.title;delete s.requestText;s.base={...s.total};s.usageSeen=false;s.reset=false;
   if(live)await this.emit(this.event(s,'task-start',time),Math.abs(Date.now()-Date.parse(time))<5000?'observed':'late');
  }else if(p.type==='user_message'&&s.turn&&!s.closed){
   if(this.retainContext()&&typeof p.message==='string')s.requestText=(s.requestText?s.requestText+'\n':'')+p.message.slice(0,12000);
   if(s.requestText)s.requestText=s.requestText.slice(0,12000);
   if(!s.title&&this.options.retainTitles&&typeof p.message==='string')s.title=promptTitle(p.message);
   if(live&&s.title){
    // A title can arrive just after task_started. Keep the original boundary event immutable.
    this.journal.db.prepare('INSERT OR REPLACE INTO agent_request_titles VALUES(?,?,?)').run(s.session,s.turn,s.title);
   }
  }else if(p.type==='token_count'&&p.info?.total_token_usage){
   const u=p.info.total_token_usage;if(!Number.isSafeInteger(u.input_tokens)||!Number.isSafeInteger(u.output_tokens))return;
   const next={inputTokens:count(u.input_tokens),outputTokens:count(u.output_tokens),cachedInputTokens:count(u.cached_input_tokens),cacheWriteTokens:count(u.cache_write_input_tokens),reasoningTokens:count(u.reasoning_output_tokens)};
   if(next.inputTokens<s.total.inputTokens||next.outputTokens<s.total.outputTokens)s.reset=true;
   s.total=next;s.usageSeen=true;if(live)await this.usage(s);
  }else if(['task_complete','turn_aborted'].includes(p.type)&&s.turn&&p.turn_id===s.turn){
   if(live&&this.retainContext()&&p.type==='task_complete'){await new Store(path.join(this.root,'.oneminute/change-explanations')).put('finding',{type:'request-conversation-context',sessionId:s.session,turnId:s.turn,developerRequest:s.requestText??'',assistantResponse:typeof p.last_agent_message==='string'?p.last_agent_message.slice(0,12000):'',retention:'At most 12000 characters per request/response; no reasoning or tool outputs.'});}
   if(live){await this.emit(this.event(s,p.type==='task_complete'?'task-completed':'task-interrupted',time),Math.abs(Date.now()-Date.parse(time))<5000?'observed':'late');await this.usage(s);}
   s.closed=true;
  }
 }
 async poll(force=false){
  if(!force&&Date.now()-this.lastPoll<200)return;this.lastPoll=Date.now();
  const directory=this.options.directory??path.join(process.env.CODEX_HOME??path.join(os.homedir(),'.codex'),'sessions');
  if(force||Date.now()-this.discoveredAt>2000){
   this.discoveredAt=Date.now();let files:string[]=[];try{files=await fs.readdir(directory,{recursive:true});}catch{return;}
   for(const name of files.filter(f=>f.endsWith('.jsonl'))){
    const file=path.join(directory,name);if(this.cursors.has(file))continue;
    try{
     const stat=await fs.lstat(file);if(!stat.isFile()||stat.isSymbolicLink())continue;const identity=`${stat.dev}:${stat.ino}`;if(this.ignored.get(file)===identity)continue;
     const real=await fs.realpath(file);if(!real.startsWith((await fs.realpath(directory))+path.sep))continue;
     let meta:any;await readSessionLines(file,0,async r=>{if(!meta&&r.type==='session_meta')meta=r.payload;},65536);
     if(!meta||typeof meta.source==='object'||meta.source==='subagent'||!id(meta.id)||typeof meta.cwd!=='string'||!(await sessionBelongsToProject(meta.cwd,this.root))){this.ignored.set(file,identity);continue;}
     const persisted=this.journal.db.prepare('SELECT * FROM agent_codex_streams WHERE file=?').get(file) as {identity:string;offset:number;state:string}|undefined;
     const restored=persisted&&persisted.identity===identity&&persisted.offset<=stat.size;
     const c:Cursor=restored?{file,identity,offset:persisted.offset,state:JSON.parse(persisted.state)}:{file,identity,offset:0,state:{session:meta.id,version:typeof meta.cli_version==='string'?meta.cli_version:'unknown',turn:null,startedAt:'',closed:true,model:'Not reported',total:zero(),base:zero(),usageSeen:false,reset:false}};
     if(restored&&this.options.retainTitles){
      // Recover only titles for already captured turns, never create history.
      const missing=this.journal.db.prepare("SELECT t.turnId FROM agent_tasks t LEFT JOIN agent_request_titles r ON r.sessionId=t.sessionId AND r.turnId=t.turnId WHERE t.sessionId=? AND r.title IS NULL").all(c.state.session) as {turnId:string}[];
      const turns=new Set(missing.map(t=>t.turnId));let turn:string|undefined;
      if(turns.size)await readSessionLines(file,0,async row=>{
       const p=row.payload;
       if(row.type!=='event_msg')return;
       if(p?.type==='task_started')turn=p.turn_id;
       if(p?.type==='user_message'&&turn&&turns.has(turn)&&typeof p.message==='string'){
        const title=promptTitle(p.message);
        if(title){this.journal.db.prepare('INSERT OR REPLACE INTO agent_request_titles VALUES(?,?,?)').run(c.state.session,turn,title);turns.delete(turn);}
       }
      });
     }
     this.cursors.set(file,c);
     if(!restored&&(!Number.isFinite(Date.parse(meta.timestamp??''))||Date.parse(meta.timestamp)<this.installedAt)){
      c.offset=await readSessionLines(file,0,async r=>this.row(c,r,false));
      if(c.state.turn&&!c.state.closed){await this.emit(this.event(c.state,'task-start',c.state.startedAt),'missing');await this.usage(c.state);}
      this.save(c);
     }
    }catch{this.cursors.delete(file);/* Retry bootstrap without replaying historical rows as live events. */}
   }
  }
  for(const [file,c] of this.cursors){
   try{
    const stat=await fs.lstat(file);if(!stat.isFile()||stat.isSymbolicLink()||`${stat.dev}:${stat.ino}`!==c.identity||stat.size<c.offset){
     if(c.state.turn&&!c.state.closed)await this.emit({...this.event(c.state,'task-interrupted',new Date().toISOString()),kind:'session-end',id:eventId(c.state.session,c.state.turn,'log-replaced')},'missing');
     this.cursors.delete(file);continue;
    }
    if(stat.size===c.offset)continue;
    c.offset=await readSessionLines(file,c.offset,async (r,end)=>{const previous=structuredClone(c.state);try{await this.row(c,r,true);c.offset=end;}catch(e){c.state=previous;throw e;}},8*1024*1024);this.save(c);
   }catch(e:any){
    if(e.code==='ENOENT'){
     if(c.state.turn&&!c.state.closed)await this.emit({...this.event(c.state,'task-interrupted',new Date().toISOString()),kind:'session-end',id:eventId(c.state.session,c.state.turn,'log-removed')},'missing');
     this.cursors.delete(file);
    }
    // Other read errors are retried without advancing the durable offset.
   }
  }
 }
}
