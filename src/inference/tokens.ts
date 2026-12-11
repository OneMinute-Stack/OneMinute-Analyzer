import {createRequire} from 'node:module';
import type {Tiktoken} from 'js-tiktoken';
const require=createRequire(import.meta.url);
import type {StructuredRequest} from './types.js';
import {openAIStrictSchema} from '../explanation/providers/structured-output.js';
let encoding:Tiktoken|undefined;
// Loading an MCP server or capture hook must not instantiate a model tokenizer.
const encoder=()=>encoding??=require('js-tiktoken').getEncoding('o200k_base');
export interface TokenEstimate {estimatedTokens:number; safetyBound:number; encoding:string; modelMapping:'documented'|'approximation'; framingAllowance:number}
/** Offline estimate, not provider consumption. Unknown model vocabularies are explicitly approximate. */
export function estimateTokens(request:Pick<StructuredRequest,'messages'|'schema'>,model:string):TokenEstimate {
 const documented=/^(gpt-5|gpt-4o|gpt-4\.1|o1(?:-|$)|o3(?:-|$)|o4-mini)/.test(model);
 const schema=JSON.stringify(openAIStrictSchema(request.schema));
 const framingAllowance=128+request.messages.length*8;
 const estimatedTokens=request.messages.reduce((n,m)=>n+encoder().encode(m.content,[],[]).length,0)+encoder().encode(schema,[],[]).length+framingAllowance;
 return {estimatedTokens,safetyBound:Math.ceil(estimatedTokens*(documented?1.1:1.25))+256,encoding:'o200k_base',modelMapping:documented?'documented':'approximation',framingAllowance};
}
