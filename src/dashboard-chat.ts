import {retrieveChatEvidence} from './dashboard-chat-retrieval.js';
import {questionContext} from './code-questions/context.js';
import type {CodeRange} from './code-questions/format.js';
import {relevantChoices,relevance,continuity,compactChatSources,type ChatSource} from './dashboard-chat-context.js';
import {createHash} from 'node:crypto';
import {ChangeJournal} from './changes/store.js';
import {RequestHistory} from './agents/requests.js';
import {RequestExplainer} from './change-explanation/request.js';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {estimateTokens} from './inference/tokens.js';
import {ProjectUsageStore,usageDay} from './project-usage.js';
import {runChatHarness,harnessStatus,type ChatProvider,type ChatRunner} from './chat-harness.js';
export type ChatMessage={role:'user'|'assistant';content:string;createdAt:string;context?:string[];usage?:{inputTokens?:number;cachedInputTokens?:number;outputTokens?:number}};
export type CodeAttachment={file:string;ranges:CodeRange[];previousRevisionId:number|null;currentRevisionId:number|null};
export type ChatInput={id:string;version:number;provider:ChatProvider;question:string;nodes:string[];explanationId?:string;code?:CodeAttachment};
export type ChatState={messages:ChatMessage[];version:number;provider:ChatProvider;pending:boolean};
type Stored={messages:string;version:number;provider:ChatProvider;pending:string|null;lastAttempt:string|null};
export const CHAT_MESSAGES=10,CHAT_CONVERSATIONS=15,CHAT_CONTEXT_LIMIT=6000;
import {CHAT_INSTRUCTIONS as instruction} from './chat-instructions.js';
export function prepareChatPrompt(question:string,messages:ChatMessage[],request:unknown,candidates:unknown[],limit:number){
 const history=continuity(question,messages).map(m=>({...m,content:m.content.length>1600?m.content.slice(0,1600)+' [Earlier message excerpt; remainder omitted.]':m.content})),context:unknown[]=[];
 let included=0;
 const encode=()=>JSON.stringify({instruction,question,request,context,history,coverage:{omittedContext:candidates.length-included,omittedMessages:messages.length-history.length}});
 const estimate=()=>estimateTokens({messages:[{role:'user',content:encode()}],schema:{type:'object'}},'unknown').safetyBound;
 while(history.length&&estimate()>limit)history.splice(0,2);
 if(estimate()>limit)throw Error('The question exceeds the chat context budget. Shorten it before sending.');
 for(const candidate of candidates.slice(0,200)){
  const source=candidate as {chatSources?:ChatSource[];query?:string};
  if(source.chatSources){
   // Try complete evidence first, regardless of the wording of the question.
   let size=Math.max(...source.chatSources.map(s=>s.text.length));
   while(size>=180){
    context.push(compactChatSources(source.chatSources,source.query??question,size));
    if(estimate()<=limit){included++;break;}
    context.pop();size=Math.floor(size/2);
   }
  }else{context.push(candidate);if(estimate()>limit)context.pop();else included++;}
 }
 return {prompt:encode(),estimatedInputTokens:estimate(),limit,omittedContext:candidates.length-included,omittedMessages:messages.length-history.length};
}
function valid(input:ChatInput){
 if(!input||!/^[-a-f0-9]{36}$/.test(input.id)||!Number.isSafeInteger(input.version)||input.version<0||!['codex','claude'].includes(input.provider))throw Error('Invalid chat request.');
 if(typeof input.question!=='string'||!input.question.trim()||input.question.length>4000)throw Error('Enter a question up to 4,000 characters.');
 if(!Array.isArray(input.nodes)||input.nodes.length>12||input.nodes.some(n=>typeof n!=='string'||n.length>100)||new Set(input.nodes).size!==input.nodes.length)throw Error('Invalid node selection.');
}
export class DashboardChat {
 private active=new Map<string,AbortController>();
 constructor(private database:string,private directory:string,private root:string,private runner:ChatRunner=runChatHarness){}
 private open(){
  const journal=new ChangeJournal(this.database,false);
  journal.db.exec(`CREATE TABLE IF NOT EXISTS dashboard_conversations(taskId TEXT PRIMARY KEY,messages TEXT NOT NULL DEFAULT '[]',version INTEGER NOT NULL DEFAULT 0,provider TEXT NOT NULL,pending TEXT,lastAttempt TEXT,updatedAt TEXT NOT NULL);`);
  return journal;
 }
 read(taskId:string):ChatState{
  const j=this.open();try{
   new RequestHistory(j).inspect(taskId);
   const row=j.db.prepare('SELECT * FROM dashboard_conversations WHERE taskId=?').get(taskId) as Stored|undefined;
   if(row?.pending){const pending=JSON.parse(row.pending);let alive=true;try{process.kill(pending.pid,0);}catch(e:any){if(e.code==='ESRCH')alive=false;}
    if(!alive){j.db.prepare('UPDATE dashboard_conversations SET pending=NULL WHERE taskId=? AND pending=?').run(taskId,row.pending);row.pending=null;}
   }
   return {messages:row?JSON.parse(row.messages):[],version:row?.version??0,provider:row?.provider??'codex',pending:!!row?.pending};
  }finally{j.close();}
 }
 async send(taskId:string,input:ChatInput,signal:AbortSignal,emit:(event:unknown)=>void){
  valid(input);
  if(this.active.has(taskId))throw Error('A response is already running for this request.');
  const controller=new AbortController(),abort=()=>controller.abort();signal.addEventListener('abort',abort,{once:true});
  if(signal.aborted)abort();
  let j:ChangeJournal;
  try{j=this.open();}catch(error){signal.removeEventListener('abort',abort);throw error;}
  this.active.set(taskId,controller);
  const usage=new ProjectUsageStore(j),receipt=`oma:chat:${taskId}:${input.id}`,receiptHash=createHash('sha256').update(receipt).digest('hex');
  let reserved=false,day=usageDay(new Date().toISOString());
  try{
   const task=new RequestHistory(j).inspect(taskId),state=this.read(taskId);
   if(state.pending)throw Error('Another chat response is already running.');
   if(state.version!==input.version)throw Error('This conversation changed in another tab. Reload it before sending.');
   const explainer=new RequestExplainer(j,this.directory,this.root),saved=await explainer.saved(taskId);
   if(input.nodes.length&&(!saved?.explanation||saved.id!==input.explanationId))throw Error('The selected explanation changed. Select its nodes again.');
   const explanation=saved?.explanation;
   const choices=explanation?.story?explanation.story.steps.map((s:any,i:number)=>({id:`step:${i}`,title:s.title,text:s.text,citations:s.citations}))
    :(explanation?.groups??[]).map((g:any)=>({id:`group:${g.id}`,title:g.title,text:g.after,before:g.before,citations:g.citations}));
   const selected=input.nodes.map(id=>{const choice=choices.find((c:any)=>c.id===id);if(!choice)throw Error('A selected node is unavailable.');return choice;});
   const followup=continuity(input.question,state.messages);
   const query=[input.question,...(selected.length?[]:followup.filter(m=>m.role==='user').map(m=>m.content))].join(' ');
   let codeContext:{selectedCode:Awaited<ReturnType<typeof questionContext>>}|undefined;
   if(input.code){
    const code=input.code;
    const file=[...task.net.files,...task.transitions.map(t=>({...t.diff,status:t.diff.diffStatus}))].find(f=>f.path===code.file&&f.previousRevisionId===code.previousRevisionId&&f.currentRevisionId===code.currentRevisionId);
    if(!file||file.status!=='exact')throw Error('The selected diff changed. Select the code again.');
    if(!Array.isArray(code.ranges)||!code.ranges.length)throw Error('Select code lines to attach.');
    codeContext={selectedCode:await questionContext(file,code.ranges)};
   }
   const relevant=input.code?[]:relevantChoices(choices,selected,query);
   const storyClaims:any[]=[];
   if(explanation?.story&&!input.code){
    if(/\b(purpose|intent|goal)\b|\bwhy\b.*\b(change|task|request)\b/i.test(input.question)&&explanation.story.why)storyClaims.push({kind:'purpose',...explanation.story.why});
    if(!selected.length&&/\b(before|original|previously)\b/i.test(input.question)&&explanation.story.before)storyClaims.push({kind:'before',...explanation.story.before});
   }
   const aliases=new Set<string>([...relevant,...storyClaims].flatMap((n:any)=>n.citations??[]));
   const sources:ChatSource[]=[];
   for(const id of aliases){const c=saved?.citations?.[id];if(!c)continue;
    let text:string;try{text=j.content(c.revision).toString('utf8');}catch{continue;}
    // Resolve against captured bytes, never current working-tree source.
    if(text.slice(c.start,c.end)!==c.text)continue;
    sources.push({file:c.file,side:c.side,revision:c.revision,hash:c.hash,start:c.start,end:c.end,startLine:text.slice(0,c.start).split('\n').length,text:c.text,aliases:[id]});
   }
   const candidates:unknown[]=relevant.map((n:any)=>({title:n.title,text:n.text,...(n.before?{before:n.before}:{}),citations:n.citations,qualification:'Saved interpretation; verify project behavior against source.'}));
   if(codeContext)candidates.unshift(codeContext);
   for(const claim of storyClaims)candidates.push({...claim,qualification:'Saved interpretation; purpose is unknown unless its basis is request.'});
   const evidenceQuery=[query,...relevant.map((n:any)=>n.title)].join(' ');
   const byFile=new Map<string,ChatSource[]>();
   for(const source of sources)byFile.set(source.file,[...(byFile.get(source.file)??[]),source]);
   const capturedSources=[...byFile].sort((a,b)=>relevance(b[0]+' '+b[1].map(s=>s.text).join(' '),query)-relevance(a[0]+' '+a[1].map(s=>s.text).join(' '),query)).map(([,chatSources])=>({chatSources,query:evidenceQuery}));
   candidates.splice(codeContext?1:0,0,...capturedSources);
   if(!input.code&&!sources.length&&!relevant.length){
    // Without saved citations, choose matching captured hunks rather than attaching every file.
    const hunks=task.net.files.flatMap(f=>(f.hunks??[]).map(h=>({file:f.path,beforeRevision:f.previousRevisionId,afterRevision:f.currentRevisionId,h,score:relevance(f.path+' '+h.removed.join('')+' '+h.added.join(''),query)}))).sort((a,b)=>b.score-a.score);
    const broad=/\b(changed|changes|summary|overview|task|request)\b/i.test(input.question);
    for(const {file,h,beforeRevision,afterRevision} of hunks.filter(h=>h.score>0||broad).slice(0,3)){
     const chatSources:ChatSource[]=[];
     for(const [side,lines,startLine] of [['before',h.removed,h.oldStart],['after',h.added,h.newStart]] as const){const text=lines.join('');if(text)chatSources.push({file,side,revision:(side==='before'?beforeRevision:afterRevision)!,hash:'captured-diff',start:0,end:text.length,startLine,text,aliases:[]});}
     candidates.push({chatSources,query});
    }
   }
   // Source and dependency retrieval complements saved cards even when they match.
   // Keep explicit attachments first and ground interpretations after implementation.
   try{
    const historical=/\b(before|previously|original|at the time)\b/i.test(input.question);
    const retrieved=historical&&!task.net.beforeSnapshotId?null:await retrieveChatEvidence(this.root,query,
     input.code?[input.code.file]:[...byFile.keys()],historical?task.net.beforeSnapshotId??undefined:undefined,codeContext?.selectedCode);
    if(retrieved?.length)candidates.splice(codeContext?1:0,0,...retrieved);
   }catch{/* Captured evidence remains usable when the project index is unavailable. */}
   const asksIntent=/\b(original|intent|asked|requested|prompt)\b/i.test(input.question);
   const records=asksIntent?await explainer.store.list<any>('finding'):[];
   const request=records.find(r=>r.data.type==='request-conversation-context'&&r.data.sessionId===task.request.sessionId&&r.data.turnId===task.request.turnId)?.data;
   let policy:any={};
   try{policy=JSON.parse(await readFile(path.join(this.root,'.oneminute/automatic-explanations.json'),'utf8'));}catch(e:any){if(e.code!=='ENOENT')throw e;}
   const limit=Math.min(CHAT_CONTEXT_LIMIT,policy.maxInputTokens??CHAT_CONTEXT_LIMIT);
   if(!Number.isSafeInteger(limit)||limit<1000)throw Error('Invalid chat input budget.');
   const packet=prepareChatPrompt(input.question.trim(),state.messages,{title:task.request.title,...(/\b(changed|changes|diff|complete|all)\b/i.test(input.question)?{changeCoverage:task.net.reason}:{}),...(asksIntent?{prompt:(request?.developerRequest??task.request.title).slice(0,2400),promptCoverage:request?.developerRequest?'captured excerpt; may be incomplete':'title only'}:{})},candidates,limit);
   if(codeContext&&!JSON.parse(packet.prompt).context.some((c:any)=>c.selectedCode))throw Error('Selected code exceeds the chat context budget. Select a smaller snippet.');
   if(this.runner===runChatHarness){const status=await harnessStatus(input.provider);if(!status.available)throw Error(status.message);}
   controller.signal.throwIfAborted();
   j.db.transaction(()=>{
    const row=j.db.prepare('SELECT * FROM dashboard_conversations WHERE taskId=?').get(taskId) as Stored|undefined;
    if(row?.pending||(row?.version??0)!==input.version)throw Error('Conversation changed. Reload before sending.');
    if(j.db.prepare('SELECT 1 FROM project_usage_receipts WHERE id=?').get(receiptHash))throw Error('This send was already submitted. No automatic retry was made.');
    j.db.prepare(`INSERT INTO dashboard_conversations(taskId,provider,pending,updatedAt) VALUES (?,?,?,?) ON CONFLICT(taskId) DO UPDATE SET provider=excluded.provider,pending=excluded.pending,updatedAt=excluded.updatedAt`).run(taskId,input.provider,JSON.stringify({id:input.id,pid:process.pid}),new Date().toISOString());
    usage.record([{id:receipt,day,agent:'oma',model:'Not reported',request:true,hasUsage:false}]);
   }).immediate();reserved=true;
   emit({type:'context',estimatedInputTokens:packet.estimatedInputTokens,limit:packet.limit,omittedContext:packet.omittedContext,omittedMessages:packet.omittedMessages});
   const result=await this.runner(input.provider,packet.prompt,controller.signal,text=>emit({type:'text',text}));
   usage.record([{id:receipt,day,agent:'oma',model:result.model,request:true,hasUsage:!!Object.keys(result.counts).length,counts:result.counts}]);
   controller.signal.throwIfAborted();
   if(!result.answer.trim()||result.answer.length>32000)throw Error('Invalid agent answer.');
   const now=new Date().toISOString(),messages:ChatMessage[]=[...state.messages,{role:'user',content:input.question.trim(),createdAt:now,context:[...selected.map((n:any)=>n.title),...(input.code?[input.code.file+' · selected code']:[])],usage:{inputTokens:result.counts.inputTokens,cachedInputTokens:result.counts.cachedInputTokens}},{role:'assistant',content:result.answer,createdAt:now,usage:{outputTokens:result.counts.outputTokens}}].slice(-CHAT_MESSAGES) as ChatMessage[];
   j.db.transaction(()=>{
    j.db.prepare('UPDATE dashboard_conversations SET messages=?,version=version+1,pending=NULL,lastAttempt=?,updatedAt=? WHERE taskId=?').run(JSON.stringify(messages),input.id,now,taskId);
    usage.record([{id:receipt,day,agent:'oma',model:result.model,request:true,hasUsage:!!Object.keys(result.counts).length,counts:result.counts}]);
    j.db.prepare(`DELETE FROM dashboard_conversations WHERE pending IS NULL AND taskId NOT IN (SELECT taskId FROM dashboard_conversations ORDER BY updatedAt DESC LIMIT ?)`).run(CHAT_CONVERSATIONS);
   }).immediate();
   emit({type:'done',messages,version:input.version+1,provider:input.provider,usage:result.counts,model:result.model});
  }catch(error:any){
   if(reserved&&error.usage&&Object.keys(error.usage).length)usage.record([{id:receipt,day,agent:'oma',model:error.model??'Not reported',request:true,hasUsage:true,counts:error.usage}]);
   throw error;
  }finally{
   if(reserved)j.db.prepare('UPDATE dashboard_conversations SET pending=NULL WHERE taskId=? AND json_extract(pending,\'$.id\')=?').run(taskId,input.id);
   j.close();signal.removeEventListener('abort',abort);this.active.delete(taskId);
  }
 }
 close(){for(const controller of this.active.values())controller.abort();}
}
