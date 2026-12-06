import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {ChangeTracker} from '../src/changes/engine.js';import {AgentCollector} from '../src/agents/collector.js';
import {automaticExplanations} from '../src/change-explanation/automatic.js';import {Store} from '../src/explanation/providers/store.js';
const wait=()=>new Promise(r=>setTimeout(r,270));
test('enabling mid-task takes effect live; completed requests generate once; restart does not retry',async()=>{
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'oma-auto-'))),logs=path.join(root,'.logs'),records=path.join(root,'.oneminute/change-explanations');await fs.mkdir(logs);await fs.writeFile(path.join(root,'app.ts'),'export const n=1;\n');
 const tracker=await ChangeTracker.open(root);await tracker.scan();await fs.writeFile(path.join(root,'.oneminute/automatic-explanations.json'),JSON.stringify({enabled:true}));const collector=new AgentCollector(tracker,{directory:logs,retainTitles:true});
 const file=path.join(logs,'session.jsonl');const row=(payload:any)=>JSON.stringify({type:'event_msg',timestamp:new Date().toISOString(),payload})+'\n';
 await fs.writeFile(file,JSON.stringify({type:'session_meta',payload:{id:'auto-session',cwd:root,source:'vscode',timestamp:'2020-01-01T00:00:00Z'}})+'\n');await collector.start();
 const policy={enabled:false,enabledAt:new Date(Date.now()-1000).toISOString(),maxInputTokens:8000};let calls=0;
 const fake:any=()=>({prepare:async()=>({inputBudget:2000,receiptId:'prepared'}),generate:async(_id:string,_receipt:string,consent:string)=>{assert.equal(consent,'project-automatic-explanations-consent');calls++;}});
 let worker=automaticExplanations(tracker.journal.filename,records,policy,fake);
 try{
  await fs.appendFile(file,row({type:'task_started',turn_id:'turn'})+row({type:'user_message',message:'Change the displayed value to two.'}));await wait();await collector.drain();worker.notify();await wait();assert.equal(calls,0);
  policy.enabled=true;policy.enabledAt=new Date().toISOString();worker.notify();await wait();assert.equal(calls,0);
  await fs.writeFile(path.join(root,'app.ts'),'export const n=2;\n');await tracker.scan();await fs.appendFile(file,row({type:'task_complete',turn_id:'turn',last_agent_message:'The displayed value is now two.'}));await wait();await collector.drain();
  worker.notify();worker.notify();await wait();assert.equal(calls,1);
  worker.close();worker=automaticExplanations(tracker.journal.filename,records,policy,fake);worker.notify();await wait();assert.equal(calls,1);
  const saved=await new Store(records).list<any>('finding');assert.ok(saved.some(r=>r.data.status==='done'));const context=saved.find(r=>r.data.type==='request-conversation-context')!.data;assert.equal(context.developerRequest,'Change the displayed value to two.');assert.equal(context.assistantResponse,'The displayed value is now two.');
 }finally{worker.close();await collector.close();await tracker.close();await fs.rm(root,{recursive:true,force:true});}
});
