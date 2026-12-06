import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setupTerminalAccounts,type AccountSetupIO} from '../src/terminal-accounts.js';
import {preferredAccount,savePreferredAccount} from '../src/account-preference.js';
import type {ChatProvider} from '../src/chat-harness.js';
async function fixture(run:(root:string)=>Promise<void>){const root=await mkdtemp(path.join(os.tmpdir(),'oma-onboarding-'));try{await run(root);}finally{await rm(root,{recursive:true,force:true});}}
function io(connected:ChatProvider[]=[],answers:string[]=[]){
 const lines:string[]=[],logins:ChatProvider[]=[];let questions=0;
 const options:AccountSetupIO={interactive:true,color:false,write:s=>lines.push(s),ask:async()=>{questions++;return answers.shift()??'s';},status:async()=>({available:true}),signedIn:async p=>connected.includes(p),login:async p=>{logins.push(p);connected.push(p);}};
 return {options,lines,logins,questions:()=>questions};
}
test('single signed-in provider is selected without prompting or login',()=>fixture(async root=>{const f=io(['claude']);assert.equal(await setupTerminalAccounts(root,f.options),'claude');assert.equal(f.questions(),0);assert.deepEqual(f.logins,[]);assert.equal(await preferredAccount(root),'claude');}));
test('both connected: choose and remember account on subsequent init',()=>fixture(async root=>{const f=io(['claude','codex'],['2']);assert.equal(await setupTerminalAccounts(root,f.options),'codex');assert.equal(f.questions(),1);assert.equal(await setupTerminalAccounts(root,f.options),'codex');assert.equal(f.questions(),1);}));
test('login uses selected provider and verifies connection before saving',()=>fixture(async root=>{const f=io([],['bad','1']);assert.equal(await setupTerminalAccounts(root,f.options),'claude');assert.deepEqual(f.logins,['claude']);assert.equal(f.questions(),2);assert.equal(await preferredAccount(root),'claude');}));
test('failed verification and cancelled login do not save selection',()=>fixture(async root=>{const f=io([],['2']);f.options.login=async()=>{};assert.equal(await setupTerminalAccounts(root,f.options),undefined);assert.equal(await preferredAccount(root),undefined);assert.ok(f.lines.some(s=>s.includes('could not be verified')));const g=io([],['1']);g.options.login=async()=>{throw Error('Cancelled');};await setupTerminalAccounts(root,g.options);assert.equal(await preferredAccount(root),undefined);}));
test('skip and noninteractive runs never open login',()=>fixture(async root=>{const f=io();await setupTerminalAccounts(root,f.options);assert.deepEqual(f.logins,[]);const g=io([],['1']);g.options.interactive=false;await setupTerminalAccounts(root,g.options);assert.equal(g.questions(),0);assert.deepEqual(g.logins,[]);}));
test('unavailable clients are not offered and disconnected preference is replaced',()=>fixture(async root=>{const f=io();f.options.status=async()=>({available:false});await setupTerminalAccounts(root,f.options);assert.equal(f.questions(),0);await savePreferredAccount(root,'codex');const g=io(['claude']);await setupTerminalAccounts(root,g.options);assert.equal(await preferredAccount(root),'claude');}));
test('color can be enabled and plain output contains no escape codes',()=>fixture(async root=>{const f=io(['claude']);await setupTerminalAccounts(root,f.options);assert.ok(f.lines.every(s=>!s.includes('\x1b')));f.options.color=true;await setupTerminalAccounts(root,f.options);assert.ok(f.lines.some(s=>s.includes('\x1b[32m')));}));
