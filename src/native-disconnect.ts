import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import {executable,type ChatProvider} from './chat-harness.js';
const exec=promisify(execFile);
async function logout(provider:ChatProvider){
 const launch=await executable(provider);
 await exec(launch.command,[...launch.prefix,...(provider==='codex'?['logout']:['auth','logout'])],{
  cwd:os.tmpdir(),env:{...process.env,OMA_INTERNAL_CHAT:'1'},timeout:10000,maxBuffer:100000,
 });
}
/** Called only after the UI explicitly confirms the shared native sign-out. */
export async function disconnectNativeAccount(input:unknown,run=logout){
 const body=input as {provider?:unknown;confirmNativeSignOut?:unknown}|null;
 if(!body||(body.provider!=='codex'&&body.provider!=='claude')||body.confirmNativeSignOut!==true)throw Error('Confirm native account sign-out first.');
 try{await run(body.provider as ChatProvider);}catch{throw Error('Could not disconnect the account. Please try again.');}
 return {disconnected:true};
}
