import {createHash} from 'node:crypto';
import type {StructuredRequest} from '../../inference/types.js';
/** Preserve message order/content. Never rewrite prior turns to manufacture a cache hit. */
export function cachedInput(r:StructuredRequest, subscription:boolean) {
 const modern=/^gpt-(?:[6-9]|5\.(?:[6-9]|[1-9]\d))/.test(r.model);
 const lastStable=r.messages.findIndex(m=>m.role!=='system')-1;
 const stableEnd=lastStable===-2?r.messages.length-1:lastStable;
 // Subscription transport's explicit cache controls are not documented. Use implicit caching only.
 const explicit=!subscription&&modern&&stableEnd>=0;
 return {
  input:r.messages.map((m,i)=>({role:m.role==='system'?'developer':m.role,content:explicit&&i===stableEnd?[{type:'input_text',text:m.content,prompt_cache_breakpoint:{mode:'explicit'}}]:m.content})),
  ...(explicit?{prompt_cache_options:{mode:r.messages.some(m=>m.role==='assistant')?'implicit':'explicit'}}:{}),
  ...(!subscription?{prompt_cache_key:createHash('sha256').update(JSON.stringify({model:r.model,schema:r.schema,prefix:r.messages.slice(0,stableEnd+1)})).digest('hex')}:{}),
 };
}
