import {mkdir,readFile,writeFile,rename,rm,lstat} from 'node:fs/promises';
import path from 'node:path';
import type {ChatProvider} from './chat-harness.js';
export async function preferredAccount(root:string):Promise<ChatProvider|undefined>{
 try{const value=JSON.parse(await readFile(path.join(root,'.oneminute/account-preference.json'),'utf8'));return ['claude','codex'].includes(value.provider)?value.provider:undefined;}catch(error:any){if(error.code==='ENOENT')return;throw error;}
}
export async function savePreferredAccount(root:string,provider:ChatProvider){
 const dir=path.join(root,'.oneminute');await mkdir(dir,{recursive:true});
 if((await lstat(dir)).isSymbolicLink())throw Error('Account settings directory must not be a symlink.');
 const file=path.join(dir,'account-preference.json'),temp=file+'.'+crypto.randomUUID()+'.tmp';
 try{await writeFile(temp,JSON.stringify({provider})+'\n',{mode:0o600,flag:'wx'});await rename(temp,file);}finally{await rm(temp,{force:true});}
}
