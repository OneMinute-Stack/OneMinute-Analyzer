import {test} from 'node:test';
import assert from 'node:assert/strict';
import {activeExplanationProvider,createNativeExplanationProvider} from '../src/explanation/providers/native.js';
const request={model:'haiku',messages:[{role:'system' as const,content:'Explain before and after simply.'},{role:'user' as const,content:'captured changes'}],schema:{type:'object',properties:{title:{type:'string'}},required:['title']},maxInputTokens:10000,maxOutputTokens:4096};
test('active account selects Claude Haiku or Codex lightweight model',async()=>{
 const claude=await activeExplanationProvider('/project',async root=>{assert.equal(root,'/project');return 'claude';});assert.equal(claude.cloud.id,'native-claude');assert.equal(claude.model,'haiku');
 const codex=await activeExplanationProvider('/project',async()=> 'codex');assert.equal(codex.model,'gpt-6-luna');
});
test('Claude uses native session, original instructions and schema with usage preserved',async()=>{
 let calls=0;const {cloud}=createNativeExplanationProvider('claude',{signedIn:async()=>true,status:async()=>({available:true}),run:async(provider,prompt,signal,onText,instructions)=>{calls++;assert.equal(provider,'claude');assert.match(prompt,/captured changes/);assert.match(instructions!,/Explain before and after simply/);assert.match(instructions!,/JSON object/);return {model:'claude-haiku-4-5',answer:'{"title":"Wishlist"}',counts:{inputTokens:100,outputTokens:10}};}});
 const result=await cloud.generate(request);assert.deepEqual(result.data,{title:'Wishlist'});assert.equal(result.usage.inputTokens,100);assert.equal(calls,1);
});
test('disconnected session blocks generation without fallback',async()=>{
 let calls=0;const {cloud}=createNativeExplanationProvider('claude',{signedIn:async()=>false,status:async()=>({available:true}),run:async()=>{calls++;throw Error('unexpected');}});await assert.rejects(cloud.generate(request),/no longer connected/);assert.equal(calls,0);
});
test('invalid JSON and unexpected model fail without retries',async()=>{
 for(const response of [{answer:'not json',model:'claude-haiku-4-5'},{answer:'{}',model:'claude-opus-4'}]){let calls=0;const {cloud}=createNativeExplanationProvider('claude',{signedIn:async()=>true,status:async()=>({available:true}),run:async()=>{calls++;return {...response,counts:{}};}});await assert.rejects(cloud.generate(request));assert.equal(calls,1);}
});
test('native subscription preserves usage above prepared-context estimate without rejecting valid output',async()=>{
 const {mkdtemp,rm}=await import('node:fs/promises');const os=await import('node:os');const path=await import('node:path');
 const {Store}=await import('../src/explanation/providers/store.js');const {ExperimentalExecutor}=await import('../src/explanation/providers/executor.js');
 const directory=await mkdtemp(path.join(os.tmpdir(),'oma-native-explanation-'));
 try{
  let calls=0;const {cloud,model}=createNativeExplanationProvider('claude',{signedIn:async()=>true,status:async()=>({available:true}),run:async()=>{calls++;return {answer:'{"title":"Wishlist"}',model:'claude-haiku-4-5',counts:{inputTokens:20000,cachedInputTokens:15000,outputTokens:10}};}});
  const selection={providerId:cloud.id,model,revision:model};const executor=new ExperimentalExecutor(new Store(directory),[cloud],undefined,{unitAnalysis:selection,consolidation:selection});
  const plan=await executor.prepare({stage:'unitAnalysis',messages:request.messages,schema:request.schema,evidenceIds:[],findingIds:[],promptVersion:'test',schemaVersion:'test',maxOutputTokens:4096});
  assert.equal(calls,0);
  const approval=await executor.approve({decision:'approve',chatgptPlanConsent:true,approvedBy:'test',planIds:[plan.id],allowanceMicroUSD:0,maxRequests:1,expiresAt:new Date(Date.now()+60000).toISOString()});
  const completion=await executor.execute(plan.id,{approvalId:approval.id});assert.ok(plan.data.maxInputTokens<20000);assert.equal(completion.status,'completed');assert.equal(completion.result?.usage.inputTokens,20000);assert.equal(completion.result?.usage.cachedInputTokens,15000);assert.deepEqual(completion.result?.data,{title:'Wishlist'});assert.equal(calls,1);
 }finally{await rm(directory,{recursive:true,force:true});}
});

test('native prepared-context budget still blocks before inference',async()=>{
 let calls=0;const {cloud}=createNativeExplanationProvider('claude',{signedIn:async()=>true,status:async()=>({available:true}),run:async()=>{calls++;throw Error('unexpected');}});
 await assert.rejects(cloud.generate({...request,maxInputTokens:1}),/input budget/);assert.equal(calls,0);
});
