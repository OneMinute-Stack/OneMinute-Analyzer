import {CHAT_INSTRUCTIONS} from '../src/chat-instructions.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,symlink,rm,readFile,access} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {runChatHarness,harnessStatus,connectedChatProvider,defaultCodexModel,chatModelAllowed,harnessArgs} from '../src/chat-harness.js';
test('subprocess transport uses stdin, private working directory, no persistence, and terminates on Stop',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'oma-harness-fixture-'));
 const previousPath=process.env.PATH,previousOutput=process.env.OMA_CHAT_TEST_OUTPUT;
 const capture=path.join(root,'capture.json');
 await writeFile(path.join(root,'fake.mjs'),`import fs from 'node:fs';
const args=process.argv.slice(2);
if(args.includes('--help')){console.log('--ephemeral --ignore-user-config');process.exit(0);}
if(args[0]==='debug'&&fs.existsSync(process.env.OMA_CHAT_TEST_OUTPUT+'.no-luna')){console.log(JSON.stringify({models:[]}));process.exit(0);}
if(args[0]==='debug'){console.log(JSON.stringify({models:[{slug:'gpt-6-luna',visibility:'list',supported_reasoning_levels:[{effort:'low'}]}]}));process.exit(0);}
if(args[0]==='login'){if(fs.existsSync(process.env.OMA_CHAT_TEST_OUTPUT+'.signed-out'))process.exit(1);console.error('Logged in using ChatGPT');process.exit(0);}
let input='';for await(const chunk of process.stdin)input+=chunk;
fs.writeFileSync(process.env.OMA_CHAT_TEST_OUTPUT,JSON.stringify({args,input,cwd:process.cwd(),pid:process.pid,internal:process.env.OMA_INTERNAL_CHAT,instructions:fs.readFileSync(JSON.parse(args.find(v=>v.startsWith('model_instructions_file=')).slice('model_instructions_file='.length)),'utf8')}));
if(input==='wait'){setInterval(()=>{},1000);}else{
process.stdout.write(JSON.stringify({type:'item.completed',item:{id:'a',type:'agent_message',text:'Fixture answer ✓'}})+'\\n');
process.stdout.write(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,cached_input_tokens:5,output_tokens:3}})+'\\n');
}
`);
 await symlink(path.join(root,'fake.mjs'),path.join(root,'codex'));await symlink(process.execPath,path.join(root,'node'));
 const {chmod}=await import('node:fs/promises');await chmod(path.join(root,'fake.mjs'),0o700);
 process.env.PATH=root;process.env.OMA_CHAT_TEST_OUTPUT=capture;
 try{
  assert.equal((await harnessStatus('codex')).available,true);
  assert.equal(await connectedChatProvider(),'codex');
  await writeFile(capture+'.signed-out','');
  await assert.rejects(connectedChatProvider(),/Connect an account/);
  await rm(capture+'.signed-out');
  const output:string[]=[];const result=await runChatHarness('codex','question with $() and `literal`',new AbortController().signal,text=>output.push(text));
  assert.equal(result.model,'gpt-6-luna');assert.equal(result.answer,'Fixture answer ✓');assert.equal(result.counts.inputTokens,10);assert.equal(output.at(-1),result.answer);
  const run=JSON.parse(await readFile(capture,'utf8'));assert.equal(run.input,'question with $() and `literal`');assert.equal(run.internal,'1');assert.ok(run.args.includes('--ephemeral'));assert.equal(run.args[run.args.indexOf('--model')+1],'gpt-6-luna');assert.ok(run.args.includes('model_reasoning_effort="low"'));assert.notEqual(run.cwd,root);
  assert.equal(run.instructions,CHAT_INSTRUCTIONS);
  for(const feature of ['apps','plugins','browser_use','computer_use','view_image','sleep_tool','tool_suggest','skill_search'])assert.ok(run.args.some((v:string,i:number)=>v==='--disable'&&run.args[i+1]===feature));
  assert.ok(run.args.includes('project_doc_max_bytes=0'));assert.ok(run.args.includes('skills.include_instructions=false'));
  await assert.rejects(access(run.cwd));
  const packet={instruction:CHAT_INSTRUCTIONS,question:'Explain this',context:[{source:'evidence'}],history:[{role:'user',content:'earlier'}]};
  await runChatHarness('codex',JSON.stringify(packet),new AbortController().signal,()=>{});
  const promoted=JSON.parse(await readFile(capture,'utf8'));
  const {instruction,...expected}=packet;assert.deepEqual(JSON.parse(promoted.input),expected);assert.equal(promoted.instructions,instruction);
  await rm(capture);
  await writeFile(capture+'.no-luna','');
  await assert.rejects(runChatHarness('codex','must not dispatch',new AbortController().signal,()=>{}),/No alternative/);
  await assert.rejects(access(capture));await rm(capture+'.no-luna');
  const controller=new AbortController(),pending=runChatHarness('codex','wait',controller.signal,()=>{});
  let child:any;for(let i=0;i<100;i++){try{child=JSON.parse(await readFile(capture,'utf8'));break;}catch{await new Promise(r=>setTimeout(r,10));}}
  assert.ok(child);controller.abort();await assert.rejects(pending,/stopped/);assert.throws(()=>process.kill(child.pid,0));await assert.rejects(access(child.cwd));
 }finally{process.env.PATH=previousPath;if(previousOutput===undefined)delete process.env.OMA_CHAT_TEST_OUTPUT;else process.env.OMA_CHAT_TEST_OUTPUT=previousOutput;await rm(root,{recursive:true,force:true});}
});

test('lightweight model selection requires Luna low and never falls back to catalog priority',()=>{
 const luna={slug:'gpt-6-luna',visibility:'list',supported_reasoning_levels:[{effort:'low'}]};
 assert.equal(defaultCodexModel({models:[{slug:'expensive',visibility:'list',priority:0},luna]}),'gpt-6-luna');
 assert.throws(()=>defaultCodexModel({models:[]}),/No alternative/);
 assert.throws(()=>defaultCodexModel({models:[{...luna,supported_reasoning_levels:[{effort:'high'}]}]}),/No alternative/);
 assert.throws(()=>defaultCodexModel({models:[{...luna,visibility:'hide'}]}),/No alternative/);
 const args=harnessArgs('claude');assert.equal(args[args.indexOf('--model')+1],'haiku');assert.deepEqual(JSON.parse(args[args.indexOf('--settings')+1]).fallbackModel,[]);
 assert.equal(args[args.indexOf('--system-prompt')+1],CHAT_INSTRUCTIONS);
 assert.equal(args[args.indexOf('--tools')+1],'');assert.ok(args.includes('--disable-slash-commands'));assert.ok(!args.includes('--bare'));
 assert.ok(chatModelAllowed('claude','claude-haiku-4-5-20251001'));assert.ok(chatModelAllowed('claude','claude-3-5-haiku-20241022'));
 assert.equal(chatModelAllowed('claude','claude-sonnet-4-5'),false);assert.equal(chatModelAllowed('codex','gpt-6.2-sol'),false);
});
