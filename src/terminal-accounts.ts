import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline/promises';
import os from 'node:os';
import {executable,harnessStatus,nativeSignedIn,type ChatProvider} from './chat-harness.js';
import {preferredAccount,savePreferredAccount} from './account-preference.js';
const providers:ChatProvider[]=['claude','codex'];
const label=(provider:ChatProvider)=>provider==='claude'?'Claude':'ChatGPT through Codex';
export async function terminalLogin(provider:ChatProvider){
 const launch=await executable(provider);
 await new Promise<void>((resolve,reject)=>{
  const child=spawn(launch.command,[...launch.prefix,...(provider==='claude'?['auth','login']:['login'])],{cwd:os.tmpdir(),stdio:'inherit',env:{...process.env,OMA_INTERNAL_CHAT:'1'}});
  child.once('error',()=>reject(Error('Could not open sign-in. Try again from Connected accounts.')));
  child.once('exit',code=>code===0?resolve():reject(Error('Sign-in did not finish. You can connect later in Settings.')));
 });
}
export interface AccountSetupIO {
 interactive:boolean;color:boolean;verbose?:boolean;write:(text:string)=>void;ask:(text:string)=>Promise<string>;
 status:typeof harnessStatus;signedIn:typeof nativeSignedIn;login:typeof terminalLogin;
}
/** No inference. Native clients own authentication and credential storage. */
export async function setupTerminalAccounts(root:string,io:AccountSetupIO){
 const paint=(code:number,text:string)=>io.color?`\x1b[${code}m${text}\x1b[0m`:text;
 const states=await Promise.all(providers.map(async provider=>({provider,available:await io.status(provider),connected:await io.signedIn(provider)})));
 const connected=states.filter(s=>s.connected);
 const saved=await preferredAccount(root);
 let selected=connected.find(s=>s.provider===saved)?.provider;
 if(selected){
  if(io.verbose)io.write(`  Ask Analyzer: ${label(selected)} connected (saved account).`);
  return selected;
 }
 if(saved)io.write(`  Ask Analyzer: saved ${label(saved)} account is no longer connected.`);
 io.write('\n  '+paint(1,'Connect your account'));
 io.write('  Use your existing platform sign-in for Ask Analyzer.\n');
 for(const state of states)io.write(`  ${paint(state.connected?32:90,state.connected?'✓':'○')} ${paint(state.provider==='claude'?33:97,label(state.provider))}  ${state.connected?'Connected':state.available.available?'Not connected':'Not available'}`);
 if(!selected&&connected.length===1)selected=connected[0].provider;
 if(!selected&&io.interactive){
  const choices=connected.length?connected:states.filter(s=>s.available.available);
  if(choices.length){
   io.write('\n  '+paint(1,connected.length?'Choose your account':'Connect to continue'));
   choices.forEach((s,i)=>io.write(`  ${paint(36,String(i+1))}  ${s.connected?'Use':'Connect'} ${label(s.provider)}`));
   io.write(`  ${paint(90,'s')}  Skip for now`);
   while(true){
    const answer=(await io.ask('  Your choice [s]: ')).trim().toLowerCase();
    if(!answer||answer==='s')break;
    const choice=choices.find((_,i)=>String(i+1)===answer);
    if(!choice){io.write('  Enter a number above, or s to skip.');continue;}
    if(!choice.connected){
     io.write('\n  Complete the official sign-in in your browser.');
     try{await io.login(choice.provider);if(!await io.signedIn(choice.provider))throw Error('Sign-in could not be verified. Connect later in Settings.');}
     catch(error){io.write('  '+paint(33,(error as Error).message));break;}
    }
    selected=choice.provider;break;
   }
  }
 }
 if(selected){await savePreferredAccount(root,selected);io.write('\n  '+paint(32,`✓ ${label(selected)} selected for Ask Analyzer.`));}
 else io.write('\n  Account selection skipped. Connect later in Settings → Connected accounts.');
 return selected;
}
export async function terminalAccounts(root:string,verbose=false){
 const interactive=!!(process.stdin.isTTY&&process.stdout.isTTY);
 let reader:ReturnType<typeof createInterface>|undefined;
 try{return await setupTerminalAccounts(root,{interactive,verbose,color:!!process.stdout.isTTY&&process.env.NO_COLOR===undefined&&process.env.TERM!=='dumb',write:console.log,
  ask:async text=>{reader??=createInterface({input:process.stdin,output:process.stdout});try{return await reader.question(text);}finally{reader.close();reader=undefined;}},
  status:harnessStatus,signedIn:nativeSignedIn,login:terminalLogin});
 }finally{reader?.close();}
}
