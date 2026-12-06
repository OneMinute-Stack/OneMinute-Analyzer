import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, realpath, writeFile, rename, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {ChangeTracker} from "../src/changes/engine.js";
import {openProjectIndex} from "../src/project-engine/service.js";
import type {EventAdapter} from "../src/changes/types.js";

class Adapter implements EventAdapter {
  hint: (file?:string)=>void = ()=>{};
  starts=0;
  async start(_root:string, hint:(file?:string)=>void){this.hint=hint;this.starts++;}
  async close(){}
}
async function fixture(t: import("node:test").TestContext) {
  const root=await realpath(await mkdtemp(join(tmpdir(),"oma-maintenance-")));
  await writeFile(join(root,"a.ts"),"export function target(){return 1;}");
  await writeFile(join(root,"b.ts"),"import {target} from './a'; export function caller(){return target();}");
  const adapter=new Adapter();
  const tracker=await ChangeTracker.open(root,{adapter,settleMs:25,reconcileMs:60000});
  await tracker.start();
  const reader=await openProjectIndex(root);
  t.after(async()=>{await tracker.close();reader.close();await rm(root,{recursive:true,force:true});});
  return {root,adapter,tracker,reader};
}
test("batched edit/create/delete/rename incrementally publish and reconcile dependents",async t=>{
  const {root,tracker,reader,adapter}=await fixture(t);
  const initial=reader.index.generation()!;
  await writeFile(join(root,"a.ts"),"export function target(){return 2;}");
  await writeFile(join(root,"c.ts"),"export const created = 1;");
  await tracker.scan();
  const edited=await tracker.flushGraph();
  assert.equal(edited.generation,initial+1);
  assert.deepEqual(edited.parsing.extractedFiles.sort(),["a.ts","c.ts"]);
  assert(edited.parsing.reusedExtractionFiles.includes("b.ts"));
  assert.equal(edited.graph.shortestPath("caller","target",edited.graph.snapshot).status,"found");
  await rename(join(root,"a.ts"),join(root,"renamed.ts"));
  await rm(join(root,"c.ts"));
  await tracker.scan();
  const renamed=await tracker.flushGraph();
  assert.equal(renamed.graph.shortestPath("caller","target",renamed.graph.snapshot).status,"no-path");
  assert(!renamed.navigator.nodes.some(n=>n.file==="a.ts"||n.file==="c.ts"));
  assert.equal(adapter.starts,1);
});
test("debounced hints publish one generation and shutdown drains pending notifications",async t=>{
  const {root,tracker,reader,adapter}=await fixture(t);
  const initial=reader.index.generation()!;
  await writeFile(join(root,"a.ts"),"export function target(){return 3;}");
  for(let i=0;i<10;i++)adapter.hint("a.ts");
  const deadline=Date.now()+5000;
  while(reader.index.generation()===initial && Date.now()<deadline)await new Promise(r=>setTimeout(r,20));
  assert.equal(reader.index.generation(),initial+1);
  await writeFile(join(root,"late.ts"),"export const late = true;");
  adapter.hint("late.ts");
  await tracker.close();
  assert(reader.index.committed()!.navigator.nodes.some(n=>n.file==="late.ts"));
});
test("failed update retains atomic generation; freshness reports updating and error then recovers",async t=>{
  const {root,tracker,reader}=await fixture(t);
  const initial=reader.index.generation();
  await writeFile(join(root,"a.ts"),"export function target(){return 4;}");
  await tracker.scan();
  const index=(tracker as any).graph;
  const refresh=index.refresh.bind(index);
  let release!:()=>void;
  const barrier=new Promise<void>(r=>release=r);
  index.refresh=async()=>{await barrier;throw Error("injected failure");};
  const pending=tracker.flushGraph();
  await new Promise(r=>setImmediate(r));
  assert.equal((await reader.index.status()).status,"updating");
  assert.equal(reader.index.generation(),initial);
  release();
  await assert.rejects(pending,/injected/);
  assert.equal(reader.index.maintenance()?.state,"error");
  assert.equal(reader.index.generation(),initial);
  index.refresh=refresh;
  await tracker.flushGraph();
  assert.equal((await reader.index.status()).status,"current");
  assert.equal(reader.index.generation(),initial!+1);
});
test("restart reconciles offline edits from persisted per-file extraction",async t=>{
  const {root,tracker,reader}=await fixture(t);
  await tracker.close();
  await writeFile(join(root,"a.ts"),"export function target(){return 9;}");
  const restarted=await ChangeTracker.open(root,{adapter:new Adapter()});
  try{
    await restarted.start();
    const current=reader.index.committed()!;
    assert.equal((await restarted.graphStatus())?.status,"current");
    assert.match(current.inspect(current.navigator.nodes.find(n=>n.name==="target")!.id,current.graph.snapshot).text,/return 9/);
    assert.equal((await restarted.flushGraph()).extraction,"none");
  } finally{await restarted.close();}
});


import {NavigatorQueries} from "../src/mcp/server.js";
test("existing MCP sessions adopt committed generations without an explicit refresh",async t=>{
  const {root,tracker}=await fixture(t);
  const queries=new NavigatorQueries(root);
  const decode=(packet:any)=>JSON.parse(packet.content[0].text);
  try {
    const before=decode(await queries.call("oma_search",{query:"target"}));
    await writeFile(join(root,"new.ts"),"export function added(){return 1;}");
    await tracker.scan();
    await tracker.flushGraph();
    const after=decode(await queries.call("oma_search",{query:"added"}));
    assert.notEqual(after.snapshot,before.snapshot);
    assert.match(JSON.stringify(after),/added/);
    assert.equal(after.freshness.status,"current");
  } finally {await queries.close();}
});

test("idle recovery, unchanged hints and irrelevant files cause zero graph refreshes, including shutdown",async t=>{
  t.mock.timers.enable({apis:["setTimeout","setInterval"]});
  const {root,tracker,adapter}=await fixture(t);
  const index=(tracker as any).graph;
  const refresh=t.mock.method(index,"refresh");
  // Exercise the actual periodic recovery timer, not only explicit scans.
  for(let i=0;i<3;i++){
    t.mock.timers.tick(60000);
    t.mock.timers.tick(25);
    await tracker.serialized(()=>{});
    t.mock.timers.tick(15000);
    await tracker.serialized(()=>{});
  }
  adapter.hint("a.ts");
  t.mock.timers.tick(25);
  await tracker.serialized(()=>{});
  await writeFile(join(root,"ignored.log"),"log output");
  await tracker.scan("recovery");
  t.mock.timers.tick(15000);
  await tracker.serialized(()=>{});
  assert.equal(refresh.mock.callCount(),0);
  await tracker.close();
  assert.equal(refresh.mock.callCount(),0);
  t.mock.timers.reset();
});

test("source capture precedes graph quiet period; only changed scans reset the 3-second timer",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const {root,tracker,reader,adapter}=await fixture(t);
  const refresh=t.mock.method((tracker as any).graph,"refresh");
  await writeFile(join(root,"a.ts"),"export function target(){return 11;}");
  const cursor=await tracker.committedCursor();
  adapter.hint("a.ts");
  t.mock.timers.tick(25);
  await tracker.serialized(()=>{});
  assert.equal(await tracker.committedCursor(),cursor+1);
  assert.equal(reader.index.maintenance()?.state,"pending");
  t.mock.timers.tick(2000);
  await writeFile(join(root,"a.ts"),"export function target(){return 12;}");
  assert.equal((await tracker.scan()).changes.length,1);
  t.mock.timers.tick(2999);
  await tracker.scan("recovery"); // unchanged: must not extend the deadline
  assert.equal(refresh.mock.callCount(),0);
  t.mock.timers.tick(1);
  await tracker.serialized(()=>{});
  assert.equal(refresh.mock.callCount(),1);
  assert.equal(reader.index.maintenance()?.state,"current");
  t.mock.timers.reset();
});

test("continuous captured edits queue a graph update within 15 seconds",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const {root,tracker}=await fixture(t);
  const refresh=t.mock.method((tracker as any).graph,"refresh");
  for(let i=0;i<8;i++){
    await writeFile(join(root,"a.ts"),`export function target(){return ${100+i};}`);
    await tracker.scan();
    if(i<7)t.mock.timers.tick(2000);
  }
  assert.equal(refresh.mock.callCount(),0);
  t.mock.timers.tick(1000);
  await tracker.serialized(()=>{});
  assert.equal(refresh.mock.callCount(),1);
  t.mock.timers.reset();
});

test("ignore-only changes, scope changes and configuration edits schedule maintenance; unchanged recovery does not",async t=>{
  const {root,tracker,reader}=await fixture(t);
  const refresh=t.mock.method((tracker as any).graph,"refresh");
  await writeFile(join(root,".gitignore"),"# changed rules, same source scope\n");
  assert.equal((await tracker.scan("recovery")).changes.length,0);
  assert.equal(reader.index.maintenance()?.state,"pending");
  await tracker.flushGraph();
  await writeFile(join(root,".gitignore"),"a.ts\n");
  await tracker.scan("recovery");
  await tracker.flushGraph();
  assert(!reader.index.committed()!.navigator.nodes.some(n=>n.file==="a.ts"));
  await rm(join(root,".gitignore"));
  await tracker.scan("recovery");
  await tracker.flushGraph();
  assert(reader.index.committed()!.navigator.nodes.some(n=>n.file==="a.ts"));
  await writeFile(join(root,"tsconfig.json"),'{"compilerOptions":{"baseUrl":"."}}');
  await tracker.scan();
  await tracker.flushGraph();
  await rm(join(root,"b.ts"));
  await tracker.scan();
  await tracker.flushGraph();
  const count=refresh.mock.callCount();
  await tracker.scan("recovery");
  assert.equal((tracker as any).graphPending,false);
  await tracker.close();
  assert.equal(refresh.mock.callCount(),count);
});

test("failed maintenance retries on recovery even without another content change",async t=>{
  t.mock.timers.enable({apis:["setTimeout","setInterval"]});
  const {root,tracker,reader}=await fixture(t);
  const index=(tracker as any).graph;
  const original=index.refresh.bind(index);
  await writeFile(join(root,"a.ts"),"export function target(){return 42;}");
  await tracker.scan();
  index.refresh=async()=>{throw Error("transient");};
  await assert.rejects(tracker.flushGraph(),/transient/);
  index.refresh=original;
  assert.equal(reader.index.maintenance()?.state,"error");
  assert.equal((await tracker.scan("recovery")).changes.length,0);
  assert.equal(reader.index.maintenance()?.state,"pending");
  t.mock.timers.tick(3000);
  await tracker.serialized(()=>{});
  assert.equal(reader.index.maintenance()?.state,"current");
  t.mock.timers.reset();
});
