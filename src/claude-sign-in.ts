import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import {executable,harnessStatus,nativeSignedIn} from './chat-harness.js';
const exec=promisify(execFile);
async function authenticate(signal:AbortSignal){
 const available=await harnessStatus('claude',true);
 if(!available.available)throw Error('Install or update Claude Code, then try again.');
 const launch=await executable('claude');
 try{
  await exec(launch.command,[...launch.prefix,'auth','login'],{cwd:os.tmpdir(),env:{...process.env,OMA_INTERNAL_CHAT:'1'},signal,timeout:300000,maxBuffer:100000});
 }catch{throw Error('Claude sign-in did not finish. Try again, or run claude auth login in your terminal.');}
 if(!await nativeSignedIn('claude'))throw Error('Claude sign-in could not be verified. Please try again.');
}
/** Native CLI owns the browser flow and credentials. Never expose its raw output. */
export function claudeSignIn(notify:()=>void,login=authenticate){
 let state:'idle'|'pending'|'connected'|'failed'='idle',error:string|undefined,controller:AbortController|undefined;
 return {
  status:()=>({state,error}),
  start(){
   if(state==='pending')return;
   const current=new AbortController();controller=current;state='pending';error=undefined;notify();
   void Promise.resolve().then(()=>login(current.signal)).then(()=>{state='connected';}).catch(e=>{state=current.signal.aborted?'idle':'failed';error=current.signal.aborted?undefined:e.message;}).finally(()=>{controller=undefined;notify();});
  },
  cancel(){controller?.abort();},
  close(){controller?.abort();},
 };
}
