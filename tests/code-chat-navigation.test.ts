import test from 'node:test';
import assert from 'node:assert/strict';
import {attachCodeToChat,takeCodeDraft,clearCodeDraft,openAttachedCode,codeDraftQuestion} from '../dashboard/codeChatDraft.js';
test('opening an attached snippet preserves context and draft and targets its diff',t=>{
 const location={href:'http://localhost/?request=task#changes'};
 const keys=['location','history','window','PopStateEvent','HashChangeEvent'] as const;
 const previous=keys.map(key=>Object.getOwnPropertyDescriptor(globalThis,key));
 t.after(()=>{keys.forEach((key,i)=>{if(previous[i])Object.defineProperty(globalThis,key,previous[i]!);else delete (globalThis as any)[key];});clearCodeDraft('task');});
 Object.assign(globalThis,{location,history:{pushState:(_a:unknown,_b:string,url:URL)=>{location.href=url.href;}},window:{dispatchEvent:()=>true},PopStateEvent:Event,HashChangeEvent:Event});
 const code={file:'src/example.ts',previousRevisionId:1,currentRevisionId:2,ranges:[{side:'after' as const,start:20,end:22}]};
 attachCodeToChat('task',code);
 assert.equal(takeCodeDraft('task'),code);
 openAttachedCode('task',code,'Why this condition?');
 const url=new URL(location.href);
 assert.equal(url.hash,'#files');assert.equal(url.searchParams.get('file'),code.file);assert.equal(url.searchParams.get('codeSelection'),'1');
 assert.equal(takeCodeDraft('task'),code);assert.equal(codeDraftQuestion('task'),'Why this condition?');
 clearCodeDraft('task');assert.equal(takeCodeDraft('task'),undefined);
});
