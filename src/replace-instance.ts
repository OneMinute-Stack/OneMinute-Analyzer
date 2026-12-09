import {runtimeFile} from './runtime-paths.js';
import {readFile,realpath} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {agentDirectory,readRegular} from './agents/delivery.js';
const exec=promisify(execFile);
export function matchesProjectInstance(command:string,cli:string,root:string,cwd?:string){
 // Require this OMA launcher and the exact project argument, never a port alone.
 const launchers=[cli,...(cwd?[path.relative(cwd,cli),'./'+path.relative(cwd,cli)]:[])];
 return launchers.some(launcher=>{
  const index=command.indexOf(' '+launcher+' ');
  if(index<0)return false;
  const tail=command.slice(index+launcher.length+2).trim();
  return [`init ${root}`,`analyze init ${root}`].some(prefix=>tail===prefix||tail.startsWith(prefix+' --'));
 });
}
async function processDirectory(pid:number){
 if(process.platform==='linux')return realpath(`/proc/${pid}/cwd`);
 if(process.platform==='darwin'){
  const {stdout}=await exec('/usr/sbin/lsof',['-a','-p',String(pid),'-d','cwd','-Fn']);
  const directory=stdout.split('\n').find(line=>line.startsWith('n'))?.slice(1);
  if(directory)return realpath(directory);
 }
 throw Error('Unable to verify the running collector working directory.');
}
export async function replaceProjectInstance(root:string,io={
 inspect:async(pid:number)=>(await exec('ps',['-p',String(pid),'-o','command='])).stdout.trim(),
 stop:(pid:number)=>process.kill(pid,'SIGTERM'),
 wait:()=>new Promise<void>(resolve=>setTimeout(resolve,100)),
 log:(message:string)=>console.log(message),
}){
 root=await realpath(root);
 const lock=path.join(agentDirectory(root),'collector.lock');
 let pid:number;
 try{pid=Number(await readRegular(lock,32));}catch(error:any){if(error.code==='ENOENT')return;throw error;}
 if(!Number.isSafeInteger(pid)||pid<=1||pid===process.pid)throw Error('Cannot replace an invalid collector process.');
 let command:string;
 try{command=await io.inspect(pid);}catch(error:any){if(error.code===1)return;throw error;}
 if(!command)return;
 const cli=fileURLToPath(runtimeFile('./cli.js'));
 if(!matchesProjectInstance(command,cli,root)&&!matchesProjectInstance(command,cli,root,await processDirectory(pid)))throw Error('The project collector is not a verified OMA init process; it was left running. Stop it before starting OMA.');
 io.log('  Restarting the existing OneMinute Analyzer for this project…');
 try{io.stop(pid);}catch(error:any){if(error.code!=='ESRCH')throw error;}
 for(let attempt=0;attempt<100;attempt++){
  try{if(Number(await readFile(lock,'utf8'))!==pid)return;}catch(error:any){if(error.code==='ENOENT')return;throw error;}
  await io.wait();
 }
 throw Error('The previous OMA instance is still shutting down. Try init again shortly.');
}
