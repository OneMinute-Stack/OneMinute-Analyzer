import test from 'node:test';
import assert from 'node:assert/strict';
import {disconnectNativeAccount} from '../src/native-disconnect.js';
test('native sign-out requires an allowed provider and explicit confirmation',async()=>{
 let calls=0;
 for(const body of [null,{}, {provider:'codex'}, {provider:'claude',confirmNativeSignOut:false},{provider:'other',confirmNativeSignOut:true}]){
  await assert.rejects(disconnectNativeAccount(body,async()=>{calls++;}),/Confirm native/);
 }
 assert.equal(calls,0);
});
test('disconnect targets only the confirmed provider',async()=>{
 const calls:string[]=[];
 for(const provider of ['codex','claude'])assert.deepEqual(await disconnectNativeAccount({provider,confirmNativeSignOut:true},async p=>{calls.push(p);}),{disconnected:true});
 assert.deepEqual(calls,['codex','claude']);
});
test('failed logout does not report success or expose subprocess details',async()=>{
 await assert.rejects(disconnectNativeAccount({provider:'codex',confirmNativeSignOut:true},async()=>{throw Error('private output');}),/^Error: Could not disconnect the account\. Please try again\.$/);
});
