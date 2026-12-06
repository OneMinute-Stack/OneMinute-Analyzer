import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChangeTracker } from "../src/changes/engine.js";
import { ChokidarAdapter } from "../src/changes/watcher.js";
import type { EventAdapter } from "../src/changes/types.js";

class Adapter implements EventAdapter {
  hint: (file?:string)=>void = ()=>{};
  error: (error:Error)=>void = ()=>{};
  async start(_root:string,hint:(file?:string)=>void,error:(error:Error)=>void){this.hint=hint;this.error=error;}
  async close(){}
}
async function fixture(t: import("node:test").TestContext, adapter:EventAdapter=new Adapter()) {
  const root=await fs.realpath(await fs.mkdtemp(join(tmpdir(),"oma-event-lifecycle-")));
  await fs.writeFile(join(root,"a.ts"),"export const value = 1;");
  const warnings:string[]=[];
  const tracker=await ChangeTracker.open(root,{adapter,onWarning:m=>warnings.push(m),settleMs:20});
  await tracker.start();
  t.after(async()=>{await tracker.close();await fs.rm(root,{recursive:true,force:true});});
  return {root,tracker,warnings};
}
const writes=(tracker:ChangeTracker)=>(tracker.journal.db.prepare("SELECT total_changes() n").get() as {n:number}).n;
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function until(predicate:()=>boolean){
  const deadline=Date.now()+5000;
  while(!predicate()){if(Date.now()>deadline)throw Error("Timed out");await sleep(20);}
}

test("default idle tracker does no traversal, content capture/hashing, SQL writes or graph refreshes over virtual hours",async t=>{
  t.mock.timers.enable({apis:["setTimeout","setInterval"]});
  const {tracker}=await fixture(t);
  const before=writes(tracker);
  const open=t.mock.method(fs,"open"), read=t.mock.method(fs,"readFile"), walk=t.mock.method(fs,"readdir");
  const capture=t.mock.method(tracker.journal,"storeContent");
  const refresh=t.mock.method((tracker as any).graph,"refresh");
  const scan=t.mock.method(tracker,"scan");
  for(let i=0;i<12;i++){t.mock.timers.tick(600000);await tracker.serialized(()=>{});}
  assert.equal(open.mock.callCount(),0);
  assert.equal(read.mock.callCount(),0);
  assert.equal(walk.mock.callCount(),0);
  assert.equal(capture.mock.callCount(),0);
  assert.equal(refresh.mock.callCount(),0);
  assert.equal(scan.mock.callCount(),0);
  assert.equal(writes(tracker),before);
  t.mock.timers.reset();
});

test("native observer stays idle and coalesces chunked writes into stable content",async t=>{
  const adapter=new ChokidarAdapter();
  const {root,tracker}=await fixture(t,adapter);
  assert.equal(adapter.status()?.mode,"native");
  const before=writes(tracker), cursor=await tracker.committedCursor();
  const open=t.mock.method(fs,"open"), read=t.mock.method(fs,"readFile");
  const capture=t.mock.method(tracker.journal,"storeContent");
  await sleep(350);
  assert.equal(open.mock.callCount(),0);
  assert.equal(read.mock.callCount(),0);
  assert.equal(capture.mock.callCount(),0);
  assert.equal(writes(tracker),before);
  await fs.writeFile(join(root,"a.ts"),"export const value = ");
  await sleep(60);
  await fs.appendFile(join(root,"a.ts"),"2");
  await sleep(60);
  await fs.appendFile(join(root,"a.ts"),";");
  await until(()=>Number((tracker.journal.db.prepare("SELECT count(*) n FROM changes").get() as any).n)>0);
  assert.equal(await tracker.committedCursor(),cursor+1);
  assert.equal(capture.mock.callCount(),1);
});

test("polling override is explicit and cannot request aggressive polling",async t=>{
  const oldPoll=process.env.CHOKIDAR_USEPOLLING,oldInterval=process.env.CHOKIDAR_INTERVAL;
  const root=await fs.realpath(await fs.mkdtemp(join(tmpdir(),"oma-polling-")));
  const reports:string[]=[];
  const adapter=new ChokidarAdapter(m=>reports.push(m));
  try{
    process.env.CHOKIDAR_USEPOLLING="1";process.env.CHOKIDAR_INTERVAL="1";
    await adapter.start(root,()=>{},error=>{throw error;});
    assert.deepEqual(adapter.status(),{mode:"polling",intervalMs:5000});
    assert.match(reports.join("\n"),/polling fallback active.*5000ms/);
  } finally {
    await adapter.close();await fs.rm(root,{recursive:true,force:true});
    if(oldPoll===undefined)delete process.env.CHOKIDAR_USEPOLLING;else process.env.CHOKIDAR_USEPOLLING=oldPoll;
    if(oldInterval===undefined)delete process.env.CHOKIDAR_INTERVAL;else process.env.CHOKIDAR_INTERVAL=oldInterval;
  }
});

test("watcher errors reconcile missed edits; failed recovery backs off and stops after three retries",async t=>{
  t.mock.timers.enable({apis:["setTimeout","setInterval"]});
  const adapter=new Adapter();
  const {root,tracker,warnings}=await fixture(t,adapter);
  await fs.writeFile(join(root,"a.ts"),"export const value = 8;");
  adapter.error(Error("lost events"));
  t.mock.timers.tick(20);await tracker.serialized(()=>{});
  assert.equal(await tracker.committedCursor(),1);
  await tracker.flushGraph();
  const scan=t.mock.method(tracker,"scan",async()=>{throw Error("temporary scan failure");});
  adapter.error(Error("lost events again"));
  t.mock.timers.tick(20);await tracker.serialized(()=>{});
  for(const delay of [1000,5000,30000]){
    t.mock.timers.tick(delay);t.mock.timers.tick(20);await tracker.serialized(()=>{});
  }
  assert.equal(scan.mock.callCount(),4);
  t.mock.timers.tick(3600000);await tracker.serialized(()=>{});
  assert.equal(scan.mock.callCount(),4);
  assert(warnings.some(m=>m.includes("exhausted")));
  scan.mock.restore();t.mock.timers.reset();
});

import chokidar from "chokidar";
import { EventEmitter } from "node:events";
test("native resource failure replaces the observer with one reported slow fallback",async t=>{
  let active=0, maximum=0;
  const instances:any[]=[];
  t.mock.method(chokidar,"watch",(_root:any,options:any)=>{
    active++;maximum=Math.max(maximum,active);
    const watcher=Object.assign(new EventEmitter(),{
      options:{...options,usePolling:instances.length>0,interval:5000},
      async close(){if(!(this as any).closed){active--; (this as any).closed=true;}},
    });
    instances.push(watcher);
    process.nextTick(()=>watcher.emit("ready"));
    return watcher as any;
  });
  const reports:string[]=[],errors:Error[]=[];
  let reconciles=0;
  const adapter=new ChokidarAdapter(m=>reports.push(m));
  try{
    await adapter.start("/unused",()=>reconciles++,e=>errors.push(e));
    instances[0].emit("error",Object.assign(Error("watch unavailable"),{code:"ENOSPC"}));
    await until(()=>adapter.status()?.mode==="polling"&&reconciles===1);
    assert.equal(maximum,1);
    assert.equal(instances.length,2);
    assert.equal(errors.length,1);
    assert.match(reports.join("\n"),/polling fallback active.*5000ms/);
  }finally{await adapter.close();}
  assert.equal(active,0);
});

test("graph failure retries without a full source recovery scan",async t=>{
  t.mock.timers.enable({apis:["setTimeout","setInterval"]});
  const {tracker,root}=await fixture(t);
  await fs.writeFile(join(root,"a.ts"),"export const value=3;");
  await tracker.scan();
  const index=(tracker as any).graph, original=index.refresh.bind(index);
  index.refresh=async()=>{throw Error("transient graph failure");};
  await assert.rejects(tracker.flushGraph(),/transient/);
  const scan=t.mock.method(tracker,"scan");
  index.refresh=original;
  t.mock.timers.tick(1000);await tracker.serialized(()=>{});
  assert.equal(scan.mock.callCount(),0);
  assert.equal((await tracker.graphStatus())?.status,"current");
  t.mock.timers.reset();
});
