import test from 'node:test';
import assert from 'node:assert/strict';
import {claudeSignIn} from '../src/claude-sign-in.js';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('Claude connection is pending once, then connected only after native authentication completes',async()=>{
 let calls=0,finish!:()=>void,notifications=0;
 const connection=claudeSignIn(()=>notifications++,async()=>{calls++;await new Promise<void>(resolve=>finish=resolve);});
 connection.start();connection.start();await tick();
 assert.equal(calls,1);assert.equal(connection.status().state,'pending');
 finish();await tick();assert.equal(connection.status().state,'connected');assert.equal(notifications,2);
});
test('a failed Claude connection remains retryable',async()=>{
 let calls=0;
 const connection=claudeSignIn(()=>{},async()=>{if(++calls===1)throw Error('Install or update Claude Code, then try again.');});
 connection.start();await tick();assert.equal(connection.status().state,'failed');assert.match(connection.status().error!,/Install or update/);
 connection.start();await tick();assert.equal(connection.status().state,'connected');assert.equal(connection.status().error,undefined);
});
test('cancelling stops the native login without claiming a connected account',async()=>{
 const connection=claudeSignIn(()=>{},signal=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('raw process output')))));
 connection.start();await tick();connection.cancel();await tick();
 assert.deepEqual(connection.status(),{state:'idle',error:undefined});
});
