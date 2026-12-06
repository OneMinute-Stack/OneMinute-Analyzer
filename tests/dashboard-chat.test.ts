import {RequestHistory} from '../src/agents/requests.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {ChangeJournal} from '../src/changes/store.js';
import {AgentStore} from '../src/agents/store.js';
import {DashboardChat,prepareChatPrompt,type ChatInput} from '../src/dashboard-chat.js';
import {HarnessEvents,harnessArgs,harnessCounts,type ChatRunner} from '../src/chat-harness.js';
import {ProjectUsageStore} from '../src/project-usage.js';
import {RequestExplainer} from '../src/change-explanation/request.js';
async function fixture(t:import('node:test').TestContext,runner:ChatRunner){
 const root=await realpath(await mkdtemp(path.join(tmpdir(),'oma-dashboard-chat-'))),database=path.join(root,'journal.sqlite'),directory=path.join(root,'records');
 const journal=new ChangeJournal(database,false);new AgentStore(journal);
 const id=randomUUID(),event=randomUUID(),time=new Date().toISOString();
 journal.db.prepare('INSERT INTO agent_events(id,installationId,sessionId,turnId,kind,cursor,receivedAt,quality,payload) VALUES(?,?,?,?,?,?,?,?,?)').run(event,'install','session','turn','task-start',0,time,'observed',JSON.stringify({occurredAt:time,provider:'codex',source:'hook',prompt:{present:true,title:'Explain the changed greeting'}}));
 journal.db.prepare('INSERT INTO agent_tasks VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,'install','session','turn',event,null,0,0,'completed','observed');
 const chat=new DashboardChat(database,directory,root,runner);
 t.after(async()=>{chat.close();journal.close();await rm(root,{recursive:true,force:true});});
 const input=(version=0):ChatInput=>({id:randomUUID(),version,provider:'codex',question:'What changed?',nodes:[]});
 return {root,database,directory,journal,chat,id,input};
}
const success:ChatRunner=async(_provider,_prompt,_signal,onText)=>{onText('Hello.');return {answer:'Hello.',model:'fixture',counts:{inputTokens:20,cachedInputTokens:10,uncachedInputTokens:10,outputTokens:2,totalTokens:22}};};
test('successful chat retains exactly ten messages across restart and accounts as OMA only',async t=>{
 const f=await fixture(t,success);let calls=0;
 for(let i=0;i<7;i++)await f.chat.send(f.id,{...f.input(i),question:'Question '+i},new AbortController().signal,()=>calls++);
 const state=new DashboardChat(f.database,f.directory,f.root,success).read(f.id);
 assert.equal(state.messages.length,10);assert.equal(state.messages[0].content,'Question 2');assert.equal(state.version,7);assert.deepEqual(state.messages.at(-2)?.usage,{inputTokens:20,cachedInputTokens:10});assert.deepEqual(state.messages.at(-1)?.usage,{outputTokens:2});assert.equal(state.pending,false);assert.ok(calls);
 const days=new ProjectUsageStore(f.journal).read().days;assert.equal(days.length,1);assert.equal(days[0].agent,'oma');assert.equal(days[0].totals.requests,7);assert.equal(days[0].totals.values.inputTokens,140);
 assert.equal((f.journal.db.prepare('SELECT count(*) n FROM agent_tasks').get() as any).n,1);
 assert.equal((f.journal.db.prepare('SELECT messages FROM dashboard_conversations').get() as any).messages.includes('Question 0'),false);
});
test('duplicate sends and stale tabs never dispatch a second inference',async t=>{
 let calls=0;const f=await fixture(t,async(...args)=>{calls++;return success(...args);}),input=f.input();
 await f.chat.send(f.id,input,new AbortController().signal,()=>{});
 await assert.rejects(f.chat.send(f.id,input,new AbortController().signal,()=>{}),/changed/);
 await assert.rejects(f.chat.send(f.id,{...input,version:1},new AbortController().signal,()=>{}),/already submitted/);
 assert.equal(calls,1);assert.equal(f.chat.read(f.id).messages.length,2);
});
test('failed or cancelled requests preserve history and release the conversation',async t=>{
 const f=await fixture(t,success);await f.chat.send(f.id,f.input(),new AbortController().signal,()=>{});
 const prior=f.chat.read(f.id);
 const broken=new DashboardChat(f.database,f.directory,f.root,async()=>{throw Error('fixture failure');});
 await assert.rejects(broken.send(f.id,f.input(1),new AbortController().signal,()=>{}),/fixture failure/);
 assert.deepEqual(f.chat.read(f.id),prior);
 const c=new AbortController();c.abort();await assert.rejects(f.chat.send(f.id,f.input(1),c.signal,()=>{}));assert.deepEqual(f.chat.read(f.id),prior);
 await f.chat.send(f.id,f.input(1),new AbortController().signal,()=>{});assert.equal(f.chat.read(f.id).version,2);
});
test('different service instances serialize a conversation with a durable pending marker',async t=>{
 let release!:()=>void;const wait=new Promise<void>(resolve=>release=resolve);let started!:()=>void;const ready=new Promise<void>(resolve=>started=resolve);
 const f=await fixture(t,async(...args)=>{started();await wait;return success(...args);});
 const first=f.chat.send(f.id,f.input(),new AbortController().signal,()=>{});await ready;
 try{const other=new DashboardChat(f.database,f.directory,f.root,success);assert.equal(other.read(f.id).pending,true);await assert.rejects(other.send(f.id,f.input(),new AbortController().signal,()=>{}),/already running/);}finally{release();await first;}
});
test('selected nodes are resolved on the server and stale/unknown IDs fail before inference',async t=>{
 let prompt='';const f=await fixture(t,async(p,s,...rest)=>{prompt=s;return success(p,s,...rest);});
 t.mock.method(RequestExplainer.prototype,'saved',async()=>({id:'saved-1',explanation:{groups:[],story:{steps:[{title:'Validate greeting',text:'Validate before saving.',citations:[]},{title:'Unrelated',text:'Other detail',citations:[]}]}},citations:{}}));
 await assert.rejects(f.chat.send(f.id,{...f.input(),nodes:['step:0'],explanationId:'old'},new AbortController().signal,()=>{}),/changed/);
 await assert.rejects(f.chat.send(f.id,{...f.input(),nodes:['step:9'],explanationId:'saved-1'},new AbortController().signal,()=>{}),/unavailable/);
 await f.chat.send(f.id,{...f.input(),nodes:['step:0'],explanationId:'saved-1'},new AbortController().signal,()=>{});
 assert.match(prompt,/Validate before saving/);assert.doesNotMatch(prompt,/Other detail/);
});
test('context budgets omit oversized evidence and old history without extra model calls',()=>{
 const history=Array.from({length:10},(_,i)=>({role:i%2?'assistant' as const:'user' as const,content:'Old '.repeat(1500),createdAt:'now'}));
 const result=prepareChatPrompt('Why?',history,{title:'Task'},[{source:'x '.repeat(20000)},{source:'small relevant snippet'}],1000);
 assert.ok(result.estimatedInputTokens<=1000);assert.ok(result.omittedContext>0);assert.ok(result.omittedMessages>0);assert.match(result.prompt,/small relevant/);
 assert.throws(()=>prepareChatPrompt('huge '.repeat(5000),[],{},[],1000),/exceeds/);
});
test('harnesses are ephemeral, tool-restricted and never resume developer sessions',()=>{
 const codex=harnessArgs('codex'),claude=harnessArgs('claude');
 assert.ok(codex.includes('--ephemeral'));assert.ok(codex.includes('read-only'));assert.ok(codex.includes('hooks'));assert.ok(codex.includes('--ignore-user-config'));
 assert.ok(claude.includes('--no-session-persistence'));assert.ok(claude.includes('--setting-sources'));assert.equal(claude[claude.indexOf('--tools')+1],'');
 assert.ok(![...codex,...claude].includes('resume'));
});
test('provider streams normalize text and native usage without doubling cached tokens',()=>{
 const texts:string[]=[];const codex=new HarnessEvents('codex',t=>texts.push(t));
 codex.accept({type:'item.completed',item:{type:'agent_message',text:'Answer'}});codex.accept({type:'turn.completed',usage:{input_tokens:100,cached_input_tokens:80,output_tokens:5}});
 assert.equal(codex.answer,'Answer');assert.equal(codex.counts.totalTokens,105);assert.equal(codex.counts.uncachedInputTokens,20);
 const claude=new HarnessEvents('claude',()=>{});
 claude.accept({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Part'}}});
 claude.accept({type:'result',subtype:'success',result:'Part complete',usage:{input_tokens:10,cache_read_input_tokens:60,cache_creation_input_tokens:20,output_tokens:5},modelUsage:{claude:{}}});
 assert.equal(claude.answer,'Part complete');assert.equal(claude.counts.inputTokens,90);assert.equal(claude.counts.uncachedInputTokens,30);assert.equal(claude.counts.totalTokens,95);
 assert.deepEqual(harnessCounts('claude',{input_tokens:5,output_tokens:2}),{outputTokens:2});
});

test('HTTP chat streams, persists and rejects cross-origin sends',async t=>{
 const f=await fixture(t,success);
 const {startServer}=await import('../src/server.js');
 const active=await startServer({name:'fixture'} as any,0,{projectRoot:f.root,changesDatabase:f.database,changeRecords:f.directory,automaticExplanations:false,chatRunner:success});
 try{
  const url=active.url+`/api/tasks/${f.id}/chat`;
  const first=await fetch(url);assert.equal(first.status,200);assert.equal((await first.json()).messages.length,0);
  const refused=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Origin:'http://untrusted.example'},body:JSON.stringify(f.input())});assert.equal(refused.status,403);
  const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Origin:active.url},body:JSON.stringify(f.input())});
  assert.equal(response.status,200);const rows=(await response.text()).trim().split('\n').map(s=>JSON.parse(s));
  assert.deepEqual(rows.map(r=>r.type),['context','text','done']);assert.equal(rows.at(-1).messages.length,2);
  assert.equal((await (await fetch(url)).json()).messages.length,2);
 }finally{await new Promise<void>(resolve=>active.server.close(()=>resolve()));}
});

test('chat attaches server-resolved diff selection and rejects stale revisions before inference',async t=>{
 let prompt='',calls=0;
 const f=await fixture(t,async(p,s,...rest)=>{prompt=s;calls++;return success(p,s,...rest);});
 const task=new RequestHistory(f.journal).inspect(f.id);
 t.mock.method(RequestHistory.prototype,'inspect',()=>({...task,net:{...task.net,status:'available',files:[{path:'plain.txt',status:'exact',previousRevisionId:1,currentRevisionId:2,previousContent:'old value',currentContent:'new value',hunks:[]}]}}));
 const code={file:'plain.txt',previousRevisionId:1,currentRevisionId:2,ranges:[{side:'after' as const,start:1,end:1,startColumn:0,endColumn:3}]};
 await assert.rejects(f.chat.send(f.id,{...f.input(),code:{...code,currentRevisionId:3}},new AbortController().signal,()=>{}),/changed/);
 assert.equal(calls,0);
 await f.chat.send(f.id,{...f.input(),question:'Explain this snippet.',code},new AbortController().signal,()=>{});
 const context=JSON.parse(prompt).context[0].selectedCode;
 assert.equal(context.excerpts[0].text,'new');assert.equal(context.file,'plain.txt');assert.equal(calls,1);
 assert.match(f.chat.read(f.id).messages[0].context?.join(' ')??'',/plain.txt/);
});

test('generic selection send grounds the answer in the hook implementation',async t=>{
 let prompt='';
 const f=await fixture(t,async(p,s,...rest)=>{prompt=s;return success(p,s,...rest);});
 const text="import {useShop} from './shop-provider';\nexport function Cart(){const {savedForLater,removeSaved,ready}=useShop();return savedForLater;}";
 await writeFile(path.join(f.root,'cart.tsx'),text);
 await writeFile(path.join(f.root,'shop-provider.ts'),'export function useShop(){return {savedForLater:[], ready:true, removeSaved:(id:string)=>id};}');
 const {ChangeTracker}=await import('../src/changes/engine.js');
 const tracker=await ChangeTracker.open(f.root);await tracker.scan();tracker.close();
 const task=new RequestHistory(f.journal).inspect(f.id);
 t.mock.method(RequestHistory.prototype,'inspect',()=>({...task,net:{...task.net,status:'available',files:[{path:'cart.tsx',status:'exact',previousRevisionId:1,currentRevisionId:2,previousContent:'',currentContent:text,hunks:[]}]}}));
 await f.chat.send(f.id,{...f.input(),question:'Explain this code snippet in simple language.',code:{file:'cart.tsx',previousRevisionId:1,currentRevisionId:2,ranges:[{side:'after',start:3,end:3}]}},new AbortController().signal,()=>{});
 const packet=JSON.parse(prompt);
 assert.ok(packet.context[0].selectedCode);
 assert.ok(packet.context.some((c:any)=>c.implementationEvidence?.file==='shop-provider.ts'&&c.implementationEvidence.text.includes('ready:true')),JSON.stringify(packet.context));
});
