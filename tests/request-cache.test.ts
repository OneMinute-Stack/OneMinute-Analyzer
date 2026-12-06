import test from 'node:test';
import assert from 'node:assert/strict';
import {cachedRequest,peekRequest,invalidateTask,invalidateRequest,storeRequest} from '../dashboard/requestCache.js';
test('GET cache shares concurrent loads and revisits, while invalidation rejects stale publication',async()=>{
 const original=globalThis.fetch;let calls=0;
 const pending:((response:Response)=>void)[]=[];
 globalThis.fetch=(()=>{calls++;return new Promise<Response>(resolve=>pending.push(resolve));}) as typeof fetch;
 const url='/api/tasks/cache-fixture/explanation';
 try{
  const first=cachedRequest(url),second=cachedRequest(url);assert.equal(first,second);assert.equal(calls,1);
  pending.shift()!(Response.json({id:'old'}));await first;
  assert.equal((await cachedRequest(url)).id,'old');assert.equal(calls,1);
  invalidateTask('cache-fixture');
  const stale=cachedRequest(url);invalidateTask('cache-fixture');const fresh=cachedRequest(url);
  pending.pop()!(Response.json({id:'new'}));await fresh;
  pending.pop()!(Response.json({id:'stale'}));await stale;
  assert.equal(peekRequest(url).id,'new');
  storeRequest(url,{id:'generated'});assert.equal((await cachedRequest(url)).id,'generated');
  invalidateRequest(url);const failure=cachedRequest(url);pending.pop()!(Response.json({error:'failed'},{status:500}));await assert.rejects(failure,/failed/);
  const retry=cachedRequest(url);pending.pop()!(Response.json(null));assert.equal(await retry,null);assert.equal(await cachedRequest(url),null);
 }finally{globalThis.fetch=original;invalidateRequest(url);}
});

test('expired data revalidates once and cache storage stays bounded',async()=>{
 const original=globalThis.fetch,clock=Date.now;let now=1000,calls=0;
 Date.now=()=>now;globalThis.fetch=(async()=>{calls++;return Response.json({version:calls});}) as typeof fetch;
 const url='/api/tasks/expiry/explanation';
 try{
  await cachedRequest(url);now+=60_001;
  assert.equal(peekRequest(url).version,1);
  const [a,b]=await Promise.all([cachedRequest(url),cachedRequest(url)]);assert.equal(a.version,2);assert.equal(b.version,2);assert.equal(calls,2);
  for(let i=0;i<81;i++)storeRequest('/bounded/'+i,{i});
  assert.equal(peekRequest('/bounded/0'),undefined);assert.equal(peekRequest('/bounded/80').i,80);
 }finally{globalThis.fetch=original;Date.now=clock;invalidateRequest(url);for(let i=0;i<81;i++)invalidateRequest('/bounded/'+i);}
});
