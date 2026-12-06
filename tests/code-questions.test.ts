import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {readableSource} from '../src/code-questions/format.js';
import {questionContext} from '../src/code-questions/context.js';
import {RequestExplainer} from '../src/change-explanation/request.js';
import {Store} from '../src/explanation/providers/store.js';

test('source is formatted locally and selected lines resolve against captured revisions',async()=>{
 const original='export function sum(a:number,b:number){return a+b;}';
 const formatted=await readableSource('sum.ts',original);
 assert.ok(formatted.formatted);assert.ok(formatted.text.split('\n').length>2);
 const context=await questionContext({path:'sum.ts',previousContent:null,currentContent:original},[{side:'after',start:2,end:2}]);
 assert.equal(context.excerpts?.[0].text,formatted.text.split('\n')[1]);
 await assert.rejects(()=>questionContext({path:'sum.ts',previousContent:null,currentContent:original},[{side:'after',start:0,end:1}]),/Invalid code selection/);
 await assert.rejects(()=>questionContext({path:'sum.ts',previousContent:null,currentContent:original},[{side:'after',start:99,end:99}]),/outside/);
 assert.deepEqual(await readableSource('bad.ts','const = ???'),{text:'const = ???',formatted:false});
});
test('code questions use explicit approval, record task usage links, and enforce the input limit before generation',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'oma-code-question-'));
 try{
  const directory=path.join(root,'records');const explainer=new RequestExplainer({} as any,directory,root);
  (explainer as any).task=()=>({net:{files:[{path:'file.ts',status:'exact',previousContent:'const n=1;',currentContent:'const n=2;'}]}});
  let used=0,estimate=100,prepared:any;
  (explainer as any).executor=async()=>({cloud:{verifyModel:async()=>{}},executor:{prepare:async(input:any)=>{prepared=input;return {id:'plan-test',data:{tokenEstimate:{estimatedTokens:estimate}}};},approve:async(input:any)=>{assert.equal(input.approvedBy,'code-question-send');assert.equal(input.maxRequests,1);return {id:'approval-test'};},execute:async()=>{used++;return {status:'completed',result:{data:{answer:'The value changed to two.'}}};}}});
  const input={file:'file.ts',question:'What changed?',ranges:[],history:[]};
  assert.equal((await explainer.askCode('task',input)).answer,'The value changed to two.');assert.equal(used,1);
  assert.equal(prepared.messages.at(-1).content,'What changed?');
  assert.ok((await new Store(directory).list<any>('finding')).some(r=>r.data.taskId==='task'&&r.data.type==='code-question-answer'));
  estimate=100000;await assert.rejects(()=>explainer.askCode('task',input),/No inference was sent/);assert.equal(used,1);
  await assert.rejects(()=>explainer.askCode('task',{...input,file:'not-in-task.ts'}),/unavailable/);
 }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('partial-line selections preserve exact selected characters and before/after identity',async()=>{
 const file={path:'plain.txt',previousContent:'old value',currentContent:'new value'};
 const result=await questionContext(file,[{side:'before',start:1,end:1,startColumn:0,endColumn:3},{side:'after',start:1,end:1,startColumn:4,endColumn:9}]);
 assert.deepEqual(result.excerpts?.map(e=>[e.side,e.text]),[['before','old'],['after','value']]);
 await assert.rejects(questionContext(file,[{side:'after',start:1,end:1,startColumn:0,endColumn:99}]),/columns/);
});
