import {CHAT_INSTRUCTIONS} from './chat-instructions.js';
import {spawn, execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {access, realpath, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type {Counts} from './usage-types.js';
export type ChatProvider='codex'|'claude';
export type HarnessResult={answer:string;model:string;counts:Counts};
export type ChatRunner=(provider:ChatProvider,prompt:string,signal:AbortSignal,onText:(text:string)=>void)=>Promise<HarnessResult>;
const exec=promisify(execFile);
export async function executable(provider:ChatProvider){
 for(const directory of (process.env.PATH??'').split(path.delimiter)){
  const file=path.join(directory,provider+(process.platform==='win32'?'.exe':''));
  try{
   await access(file,constants.X_OK);
   const target=await realpath(file);
   // npm-installed CLIs may require the Node version alongside their launcher.
   if(/\.[cm]?js$/.test(target)){
    const node=path.join(directory,process.platform==='win32'?'node.exe':'node');
    try{await access(node,constants.X_OK);return {command:node,prefix:[target]};}catch{}
   }
   return {command:file,prefix:[] as string[]};
  }catch{}
 }
 throw Error(`${provider==='codex'?'Codex':'Claude Code'} is not installed or is not on PATH.`);
}
export function harnessArgs(provider:ChatProvider,model?:string,instructionsFile?:string,instructions=CHAT_INSTRUCTIONS){
 return provider==='codex'
  ? ['exec','--ephemeral','--ignore-user-config','--skip-git-repo-check','--sandbox','read-only','--json','--color','never',
     '--disable','hooks','--disable','shell_tool','--disable','unified_exec','--disable','multi_agent','--disable','multi_agent_v2',
     ...['apps','plugins','browser_use','computer_use','view_image','sleep_tool','tool_suggest','skill_search'].flatMap(feature=>['--disable',feature]),
     '--enable','skip_host_skill_discovery','--enable','omit_skill_descriptions',
     '-c','skills.include_instructions=false','-c','project_doc_max_bytes=0','-c','developer_instructions=""',
     ...(instructionsFile?['-c',`model_instructions_file=${JSON.stringify(instructionsFile)}`]:[]),
     '-c','mcp_servers={}','-c','web_search="disabled"','-c','model_reasoning_effort="low"',...(model?['--model',model]:[]),'-']
  : ['-p','--no-session-persistence','--output-format','stream-json','--verbose','--include-partial-messages',
     '--system-prompt',instructions,'--disable-slash-commands',
     '--tools','','--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--setting-sources','',
     '--model','haiku','--settings','{"disableAllHooks":true,"fallbackModel":[],"fastMode":false}','--permission-mode','dontAsk','--max-turns','1'];
}
/** Require the lightweight model in the installed/account catalog. Never choose by price-blind priority. */
export function defaultCodexModel(catalog:any):string {
 const model=Array.isArray(catalog?.models)?catalog.models.find((m:any)=>m.slug==='gpt-6-luna'&&m.visibility==='list'):undefined;
 if(!model?.supported_reasoning_levels?.some((r:any)=>r.effort==='low'))throw Error('Ask Analyzer requires gpt-6-luna with low reasoning. It is not listed as supported by this Codex installation/account. No alternative model was used.');
 return model.slug;
}
export function chatModelAllowed(provider:ChatProvider,model:string){
 return model==='Not reported'||(provider==='codex'?/^gpt-6-luna(?:-\d{4}-\d{2}-\d{2})?$/.test(model):model.split(', ').every(m=>/(?:^|[./])claude[-.]haiku[-.]|^haiku$|^claude-3(?:-5)?-haiku-/.test(m)));
}
const checked=new Map<ChatProvider,Promise<{available:boolean;message?:string}>>();
export function harnessStatus(provider:ChatProvider,refresh=false){
 if(refresh)checked.delete(provider);
 if(!checked.has(provider))checked.set(provider,(async()=>{
  const temporary=await mkdtemp(path.join(os.tmpdir(),'oma-chat-check-'));
  try{
   const launch=await executable(provider);
   const {stdout}=await exec(launch.command,[...launch.prefix,...(provider==='codex'?['exec']:[]),'--help'],{
    cwd:temporary,env:{...process.env,OMA_INTERNAL_CHAT:'1',...(provider==='claude'?{CLAUDE_CONFIG_DIR:temporary}:{})},timeout:10000,maxBuffer:100000});
   const required=provider==='codex'?['--ephemeral','--ignore-user-config']:['--no-session-persistence','--tools','--setting-sources','--include-partial-messages','--system-prompt','--disable-slash-commands'];
   if(required.some(flag=>!stdout.includes(flag)))return {available:false,message:`Update ${provider==='codex'?'Codex':'Claude Code'}: this installation does not support the required private chat mode.`};
   return {available:true};
  }catch{return {available:false,message:`Unable to start ${provider==='codex'?'Codex':'Claude Code'}. Check its installation and Node runtime.`};}
  finally{await rm(temporary,{recursive:true,force:true});}
 })());
 return checked.get(provider)!;
}
const number=(value:any)=>Number.isSafeInteger(value)&&value>=0?value:undefined;
/** Check native sign-in locally; never run inference or expose credential output. */
export async function nativeSignedIn(provider:ChatProvider):Promise<boolean>{
 if(!(await harnessStatus(provider)).available)return false;
 try{
  const launch=await executable(provider);
  const {stdout,stderr}=await exec(launch.command,[...launch.prefix,...(provider==='codex'?['login','status']:['auth','status','--json'])],{
   cwd:os.tmpdir(),env:{...process.env,OMA_INTERNAL_CHAT:'1'},timeout:10000,maxBuffer:100000});
  return provider==='codex' ? /logged in/i.test(stdout+'\n'+stderr) : JSON.parse(stdout).loggedIn===true;
 }catch{return false;}
}
export async function connectedChatProvider(root?:string):Promise<ChatProvider>{
 if(root){const {preferredAccount}=await import('./account-preference.js');const preferred=await preferredAccount(root);if(preferred&&await nativeSignedIn(preferred))return preferred;}
 for(const provider of ['codex','claude'] as const)if(await nativeSignedIn(provider))return provider;
 throw Error('Connect an account to start chatting. Check Connected accounts in Settings and your coding agent’s sign-in.');
}
export function harnessCounts(provider:ChatProvider,u:any):Counts{
 const result:Counts={};if(!u)return result;
 if(provider==='codex'){
  for(const [key,value] of [['inputTokens',u.input_tokens],['cachedInputTokens',u.cached_input_tokens],['outputTokens',u.output_tokens],['reasoningTokens',u.reasoning_output_tokens]] as const)
   if(number(value)!==undefined)result[key]=value;
 }else{
  const input=number(u.input_tokens),read=number(u.cache_read_input_tokens),write=number(u.cache_creation_input_tokens);
  if(input!==undefined&&read!==undefined&&write!==undefined){result.inputTokens=input+read+write;result.uncachedInputTokens=input+write;}
  if(read!==undefined)result.cachedInputTokens=read;
  if(write!==undefined)result.cacheWriteTokens=write;
  if(number(u.output_tokens)!==undefined)result.outputTokens=u.output_tokens;
 }
 if(result.inputTokens!==undefined&&result.cachedInputTokens!==undefined&&result.cachedInputTokens<=result.inputTokens)result.uncachedInputTokens=result.inputTokens-result.cachedInputTokens;
 if(result.inputTokens!==undefined&&result.outputTokens!==undefined)result.totalTokens=result.inputTokens+result.outputTokens;
 return result;
}
export class HarnessEvents {
 private items=new Map<string,string>();
 answer='';model='Not reported';counts:Counts={};completed=false;failure=false;
 constructor(private provider:ChatProvider,private onText:(text:string)=>void){}
 accept(event:any){
  if(typeof event.model==='string')this.model=event.model;
  if(typeof event.message?.model==='string')this.model=event.message.model;
  if(this.provider==='codex'){
   if(['command_execution','mcp_tool_call','web_search','file_change'].includes(event.item?.type))throw Error('Tools are disabled in dashboard chat.');
   if(['item.updated','item.completed'].includes(event.type)&&event.item?.type==='agent_message'&&typeof event.item.text==='string'){
    this.items.set(event.item.id??'answer',event.item.text);this.set([...this.items.values()].join('\n\n'));
   }
   if(event.type==='turn.completed'){this.counts=harnessCounts('codex',event.usage);this.completed=true;}
   if(event.type==='turn.failed'||event.type==='error')this.failure=true;
  }else{
   const inner=event.type==='stream_event'?event.event:event;
   if(inner?.content_block?.type==='tool_use'||event.message?.content?.some((c:any)=>c.type==='tool_use'))throw Error('Tools are disabled in dashboard chat.');
   if(inner?.type==='content_block_delta'&&inner.delta?.type==='text_delta')this.set(this.answer+inner.delta.text);
   if(event.type==='assistant'&&!this.answer){const text=event.message?.content?.filter((c:any)=>c.type==='text').map((c:any)=>c.text).join('\n');if(text)this.set(text);}
   if(event.type==='result'){
    this.completed=!event.is_error&&event.subtype==='success';this.failure=!this.completed;
    if(typeof event.result==='string')this.set(event.result);
    this.counts=harnessCounts('claude',event.usage);
    const models=Object.keys(event.modelUsage??{});if(models.length)this.model=models.join(', ');
   }
  }
 }
 private set(text:string){if(text.length>32000)throw Error('Answer exceeded the display limit. Narrow your question.');this.answer=text;this.onText(text);}
}
export const runChatHarness:ChatRunner=(provider,prompt,signal,onText)=>runHarness(provider,prompt,signal,onText);
export async function runHarness(provider:ChatProvider,prompt:string,signal:AbortSignal,onText:(text:string)=>void,instructions=CHAT_INSTRUCTIONS){
 const status=await harnessStatus(provider);if(!status.available)throw Error(status.message);
 signal.throwIfAborted();
 const launch=await executable(provider),directory=await mkdtemp(path.join(os.tmpdir(),'oma-chat-run-'));
 try{
 let model:string|undefined;
 if(provider==='codex'){
  try{model=defaultCodexModel(JSON.parse((await exec(launch.command,[...launch.prefix,'debug','models'],{cwd:directory,env:{...process.env,OMA_INTERNAL_CHAT:'1'},signal,timeout:10000,maxBuffer:4_000_000})).stdout));}
  catch{signal.throwIfAborted();throw Error('Ask Analyzer requires gpt-6-luna with low reasoning. Unable to confirm support from this Codex installation/account. No alternative model was used.');}
 }
 if(provider==='claude'&&process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL&&!chatModelAllowed('claude',process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL))throw Error('The Claude Haiku alias is configured to a different model family. Ask Analyzer requires a lightweight Haiku model; no alternative was used.');
 const instructionsFile=path.join(directory,'explainer.md');
 if(provider==='codex')await writeFile(instructionsFile,instructions,{mode:0o600});
 // Promote only our exact trusted instruction; preserve all prepared context and history.
 let userPrompt=prompt;
 try{const packet=JSON.parse(prompt);if(packet.instruction===CHAT_INSTRUCTIONS){delete packet.instruction;userPrompt=JSON.stringify(packet);}}catch{}
 signal.throwIfAborted();
 return await new Promise<HarnessResult>((resolve,reject)=>{
  const child=spawn(launch.command,[...launch.prefix,...harnessArgs(provider,model,instructionsFile,instructions)],{cwd:directory,
   env:{...process.env,OMA_INTERNAL_CHAT:'1',CLAUDE_CODE_SKIP_PROMPT_HISTORY:'1'},stdio:['pipe','pipe','pipe'],windowsHide:true,detached:process.platform!=='win32'});
  const events=new HarnessEvents(provider,onText);if(provider==='codex'&&model)events.model=model;
  let pending='',bytes=0,reason='',killTimer:ReturnType<typeof setTimeout>|undefined;
  const kill=(hard=false)=>{try{if(process.platform!=='win32'&&child.pid)process.kill(-child.pid,hard?'SIGKILL':'SIGTERM');else child.kill(hard?'SIGKILL':'SIGTERM');}catch{}};
  const stop=(message:string)=>{if(reason)return;reason=message;kill();killTimer=setTimeout(()=>kill(true),1000);killTimer.unref();};
  const abort=()=>stop('Response stopped.');signal.addEventListener('abort',abort,{once:true});
  const timer=setTimeout(()=>stop('The response timed out. No automatic retry was made.'),120000);
  child.stdout.setEncoding('utf8');child.stdout.on('data',(chunk:string)=>{
   bytes+=Buffer.byteLength(chunk);if(bytes>2_000_000){stop('Agent output exceeded the response limit.');return;}
   pending+=chunk;let newline;
   while((newline=pending.indexOf('\n'))>=0){const line=pending.slice(0,newline);pending=pending.slice(newline+1);if(!line.trim())continue;
    try{events.accept(JSON.parse(line));if(!chatModelAllowed(provider,events.model)){stop('The agent reported a different model than the requested lightweight model. Response stopped; no automatic retry was made.');return;}}catch{stop('Unable to read the agent response.');return;}
   }
  });
  // Never expose raw stderr: agents can include account details or local paths.
  child.stderr.resume();child.stdin.on('error',()=>stop('Unable to send the question to the agent.'));
  child.once('error',()=>stop('Unable to start the selected agent.'));
  child.once('close',code=>{
   clearTimeout(timer);if(killTimer)clearTimeout(killTimer);signal.removeEventListener('abort',abort);
   if(pending.trim())try{events.accept(JSON.parse(pending));}catch{reason||='Invalid agent response.';}
   if(!chatModelAllowed(provider,events.model))reason||='The agent reported a different model than the requested lightweight model. No automatic retry was made.';
   if(reason||code!==0||!events.completed||events.failure||!events.answer.trim())reject(Object.assign(Error(reason||'The requested lightweight model could not answer. Check model availability and sign-in. No alternative model or automatic retry was used.'),{usage:events.counts,model:events.model}));
   else resolve({answer:events.answer,model:events.model,counts:events.counts});
  });
  if(signal.aborted)abort();else child.stdin.end(userPrompt);
 });}finally{await rm(directory,{recursive:true,force:true});}
};
