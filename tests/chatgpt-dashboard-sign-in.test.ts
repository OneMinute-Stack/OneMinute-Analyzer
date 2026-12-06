import test from 'node:test';
import assert from 'node:assert/strict';
import {dashboardSignIn} from '../src/chatgpt/dashboard-sign-in.js';
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
const url='https://auth.openai.com/api/accounts/authorize?state=test';

test('duplicate starts share authorization; completion clears the public URL',async()=>{
 let calls=0,events=0,finish!:()=>void;
 const flow=dashboardSignIn(()=>events++,async authorize=>{
  calls++;authorize(url);await new Promise<void>(resolve=>{finish=resolve;});
 });
 const first=flow.start();assert.equal(flow.start(),first);
 assert.equal(await first,url);assert.equal(calls,1);
 assert.deepEqual(flow.status(),{state:'pending',url});
 finish();await tick();
 assert.deepEqual(flow.status(),{state:'connected'});assert.ok(events>=3);
});

test('cancellation aborts authorization and allows retry',async()=>{
 let calls=0;
 const flow=dashboardSignIn(()=>{},async(authorize,signal)=>{
  calls++;authorize(url);
  await new Promise<void>((_,reject)=>signal.addEventListener('abort',()=>reject(Error('cancel')),{once:true}));
 });
 await flow.start();flow.cancel();await tick();
 assert.deepEqual(flow.status(),{state:'idle'});
 await flow.start();assert.equal(calls,2);flow.close();await tick();
 assert.equal(flow.status().state,'idle');
});

test('provider failures never expose secret error details and may be retried',async()=>{
 const flow=dashboardSignIn(()=>{},async()=>{throw Error('secret-token');});
 await assert.rejects(flow.start(),/Sign-in could not be completed/);await tick();
 assert.equal(JSON.stringify(flow.status()).includes('secret-token'),false);
 await assert.rejects(flow.start(),/Sign-in could not be completed/);await tick();
});

test('unexpected authorization destinations are rejected',async()=>{
 const flow=dashboardSignIn(()=>{},async authorize=>authorize('https://example.com/'));
 await assert.rejects(flow.start(),/Sign-in could not be completed/);await tick();
 assert.equal(flow.status().url,undefined);
});
