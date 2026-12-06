import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {ChangeTracker} from '../src/changes/engine.js';
import {AgentCollector} from '../src/agents/collector.js';
import {RequestHistory} from '../src/agents/requests.js';
import {normalize,capabilities} from '../src/agents/adapters.js';
import {deliver,agentDirectory} from '../src/agents/delivery.js';
import type {Installation} from '../src/agents/types.js';

test('short-lived hook capture preserves exact net changes with no dashboard or watcher',async()=>{
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'oma-offline-')));
 const install:Installation={schemaVersion:1,id:randomUUID(),provider:'codex',version:'0.172.0',root,settingsPath:'',command:'',events:[],capabilities:capabilities('codex','0.172.0'),secret:'fixture-secret'};
 const dir=agentDirectory(root);
 await fs.mkdir(dir,{recursive:true});await fs.writeFile(path.join(dir,install.id+'.json'),JSON.stringify(install));
 const capture=async(name:string,late=false)=>{
  const event=normalize({hook_event_name:name,session_id:'session',turn_id:'turn'},install);
  event.deadline=late?0:Date.now()+1000;
  await deliver(event,install,0);
  const tracker=await ChangeTracker.open(root),collector=new AgentCollector(tracker);
  try{
   await collector.start({oneShotEventId:event.id});
   // Re-delivery is idempotent and cannot create duplicate transitions.
   await deliver(event,install,0);await collector.drain();
   return new RequestHistory(tracker.journal).inspect(collector.store.tasks()[0].id);
  }finally{await collector.close();await tracker.close();}
 };
 try{
  await fs.writeFile(path.join(root,'app.ts'),'export const oldValue = 1;\n');
  const start=await capture('UserPromptSubmit');assert.equal(start.request.state,'active');
  await fs.writeFile(path.join(root,'app.ts'),'export const newValue = 2;\nexport const added = true;\n');
  await fs.writeFile(path.join(root,'created.ts'),'export const created = true;\n');
  const end=await capture('Stop');assert.equal(end.net.status,'available');
  assert.equal(end.net.files.length,2);assert.equal(end.net.files.reduce((n,f)=>n+f.addedLines!,0),3);assert.equal(end.net.files.reduce((n,f)=>n+f.removedLines!,0),1);
  assert.equal(end.transitions.length,2);
 }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('installed hook executable records boundaries while the dashboard is closed',async()=>{
 const {spawn}=await import('node:child_process');
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'oma-hook-offline-')));
 const install:Installation={schemaVersion:1,id:randomUUID(),provider:'codex',version:'0.172.0',root,settingsPath:'',command:'',events:[],capabilities:capabilities('codex','0.172.0'),secret:'fixture-secret'};
 const dir=agentDirectory(root),file=path.join(dir,install.id+'.json');
 await fs.mkdir(dir,{recursive:true});await fs.writeFile(file,JSON.stringify(install));
 const hook=(name:string)=>new Promise<void>((resolve,reject)=>{
  const child=spawn(process.execPath,[path.resolve('dist/hook.js'),file],{stdio:['pipe','ignore','pipe'],env:{...process.env,OMA_INTERNAL_CHAT:''}});
  let error='';child.stderr.on('data',b=>error+=b);child.on('error',reject);child.on('close',code=>code===0&&!error?resolve():reject(Error(error||`Exit ${code}`)));
  child.stdin.end(JSON.stringify({hook_event_name:name,session_id:'session',turn_id:'turn'}));
 });
 try{
  await fs.writeFile(path.join(root,'app.ts'),'const value = 1;\n');await hook('UserPromptSubmit');
  await fs.writeFile(path.join(root,'app.ts'),'const value = 2;\n');await hook('Stop');
  const tracker=await ChangeTracker.open(root);
  try{
   const history=new RequestHistory(tracker.journal),task=history.inspect(history.list().requests[0].id);
   assert.equal(task.net.status,'available');assert.equal(task.net.files[0].addedLines,1);assert.equal(task.net.files[0].removedLines,1);
   tracker.journal.db.prepare("UPDATE agent_tasks SET boundaryQuality='missing'").run();
   assert.equal(history.inspect(task.request.id).net.status,'available','valid persisted snapshots recover legacy restart downgrade');
  }finally{await tracker.close();}
 }finally{await fs.rm(root,{recursive:true,force:true});}
});
