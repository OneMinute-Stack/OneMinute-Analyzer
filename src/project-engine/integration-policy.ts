import {promises as fs} from 'node:fs';
import path from 'node:path';
import {captureFile} from '../changes/capture.js';
export type IntegrationAgent='codex'|'claude';
export interface IntegrationPolicy {enabled:boolean;codex:boolean;claude:boolean}
const relative='.oneminute/agent-integrations.json';
const defaults:IntegrationPolicy={enabled:true,codex:true,claude:true};
export async function integrationPolicy(root:string):Promise<IntegrationPolicy>{
 root=await fs.realpath(root);
 try{
  const value=JSON.parse((await captureFile(root,relative,4096,"internal")).bytes.toString('utf8'));
  if(!value||Object.keys(defaults).some(key=>typeof value[key]!=='boolean'))throw Error('Invalid agent integration settings.');
  return {enabled:value.enabled,codex:value.codex,claude:value.claude};
 }catch(error:any){if(error.code==='ENOENT')return {...defaults};throw error;}
}
export function integrationAgent(name?:string):IntegrationAgent|undefined{
 if(/codex/i.test(name??''))return 'codex';
 if(/claude/i.test(name??''))return 'claude';
}
/** Read on every request, including queued calls on long-lived MCP connections. Fail closed. */
export async function integrationAllowed(root:string,agent?:IntegrationAgent){
 try{const policy=await integrationPolicy(root);return policy.enabled&&(agent?policy[agent]:policy.codex&&policy.claude);}
 catch{return false;}
}
export async function integrationSettings(root:string){
 root=await fs.realpath(root);
 const policy=await integrationPolicy(root);
 const read=async(file:string)=>{try{return (await captureFile(root,file,2_000_000,"internal")).bytes.toString('utf8');}catch(e:any){if(e.code==='ENOENT')return '';throw e;}};
 const [codex,claude]=await Promise.all([read('.codex/config.toml'),read('.mcp.json')]);
 const configured={codex:/^\s*\[mcp_servers\.(?:oma|"oma")\]/m.test(codex),claude:!!(claude&&JSON.parse(claude).mcpServers?.oma)};
 return {...policy,configured,reconnection:'Settings apply to new requests on running servers that support integration controls. Reconnect older MCP servers once to load these controls. Start a new agent session to reload updated skills and instructions. Unidentified clients are blocked when either agent is disabled.'};
}
const tails=new Map<string,Promise<unknown>>();
export async function saveIntegration(root:string,change:unknown){
 if(!change||typeof change!=='object'||Array.isArray(change)||Object.keys(change).length!==1||Object.entries(change).some(([key,value])=>!Object.hasOwn(defaults,key)||typeof value!=='boolean'))throw Error('Choose one integration toggle.');
 root=await fs.realpath(root);
 const run=(tails.get(root)??Promise.resolve()).catch(()=>{}).then(async()=>{
  const policy={...await integrationPolicy(root),...change};
  const dir=path.join(root,'.oneminute');await fs.mkdir(dir,{recursive:true});
  if((await fs.lstat(dir)).isSymbolicLink())throw Error('Integration storage must not be a symlink.');
  const file=path.join(root,relative),temp=file+'.'+crypto.randomUUID()+'.tmp';
  try{await fs.writeFile(temp,JSON.stringify(policy)+'\n',{mode:0o600,flag:'wx'});await fs.rename(temp,file);}finally{await fs.rm(temp,{force:true});}
  // Enforcement is committed first: instruction problems never leave disabled access open.
  const {syncIntegrationInstructions}=await import('./setup.js');
  let diagnostics:string[];
  try{diagnostics=await syncIntegrationInstructions(root,policy);}catch{diagnostics=['Access settings saved. Managed instructions could not be updated; user files were preserved. Reconnect and review project instructions.'];}
  return {...await integrationSettings(root),diagnostics};
 });
 tails.set(root,run);try{return await run;}finally{if(tails.get(root)===run)tails.delete(root);}
}
