import test from 'node:test';import assert from 'node:assert/strict';
import {estimateTokens} from '../src/inference/tokens.js';
import {cachedInput} from '../src/explanation/providers/prompt-cache.js';
import {visualExplanationSchema} from '../src/change-explanation/request.js';
import {semanticRanges} from '../src/structural/syntax.js';
import {SourceSnapshot} from '../src/source-snapshot.js';
import {createOpenAIProvider} from '../src/explanation/providers/openai.js';
const request={model:'gpt-6-luna',messages:[{role:'system' as const,content:'Stable instructions'},{role:'user' as const,content:'Code '.repeat(1000)}],schema:{type:'object',properties:{},additionalProperties:false}};
test('offline estimate separates approximate vocabulary, framing and safety from actual usage',()=>{const e=estimateTokens(request,request.model);assert.ok(e.estimatedTokens<Buffer.byteLength(JSON.stringify(request)));assert.ok(e.safetyBound>e.estimatedTokens);assert.equal(e.modelMapping,'approximation');assert.equal(estimateTokens(request,'gpt-5').modelMapping,'documented');});
test('schema and cache prefix stay stable as evidence and user turns change',()=>{assert.deepEqual(visualExplanationSchema(['a']),visualExplanationSchema(['b','c']));const a=cachedInput(request,false),b=cachedInput({...request,messages:[...request.messages,{role:'assistant',content:'Answer'},{role:'user',content:'Next'}]},false);assert.deepEqual(b.input.slice(0,a.input.length),a.input);assert.equal(a.prompt_cache_key,b.prompt_cache_key);const subscription=cachedInput(request,true);assert.equal(subscription.prompt_cache_options,undefined);assert.equal(subscription.prompt_cache_key,undefined);});
test('AST selection retains complete changed method, comments and imports without unrelated methods',()=>{const code='import {x} from "./x";\nclass A {\n/** important */\nfirst() {\n return x + 1;\n}\nsecond() { return 99; }\n}\n';const sf=new SourceSnapshot(new Map([['a.ts',code]])).parse('a.ts',code);const start=code.indexOf(' return');const selected=semanticRanges(sf,[{start,end:code.indexOf('\n',start)+1}]).map(r=>code.slice(r.start,r.end)).join('\n');assert.match(selected,/important/);assert.match(selected,/first\(\)/);assert.match(selected,/import/);assert.doesNotMatch(selected,/second/);assert.match(selected,/return x \+ 1;/);});
test('provider reports cache reads and both write lifetimes without inventing missing values',async()=>{const original=globalThis.fetch;let inputDetails:any={cached_tokens:400,cache_write_tokens:500,cache_write_tokens_details:{ttl_30m_tokens:200,ttl_12h_tokens:300}};globalThis.fetch=async()=>new Response(JSON.stringify({model:request.model,status:'completed',usage:{input_tokens:1000,output_tokens:10,input_tokens_details:inputDetails},output:[{type:'message',content:[{type:'output_text',text:'{}'}]}]}));const old=process.env.OPENAI_API_KEY;process.env.OPENAI_API_KEY='test-only';try{const provider=createOpenAIProvider({model:request.model});const first=await provider.generate(request);assert.equal(first.usage.uncachedInputTokens,100);assert.equal(first.usage.cacheWrite12hTokens,300);inputDetails={};const second=await provider.generate(request);assert.equal(second.usage.cacheWriteTokens,undefined);assert.equal(second.usage.uncachedInputTokens,undefined);}finally{globalThis.fetch=original;if(old===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=old;}});

test('saving a plan cannot change the wire schema or its token safety allowance',async()=>{
 const {canonical}=await import('../src/explanation/providers/store.js');
 const {openAIStrictSchema}=await import('../src/explanation/providers/structured-output.js');
 const original={...request,schema:visualExplanationSchema(['s0','s1'])};
 const restored=JSON.parse(canonical(original));
 assert.deepEqual(estimateTokens(original,original.model),estimateTokens(restored,restored.model));
 assert.equal(JSON.stringify(openAIStrictSchema(original.schema)),JSON.stringify(openAIStrictSchema(restored.schema)));
});
