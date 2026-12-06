import test from 'node:test';
import assert from 'node:assert/strict';
import {parseUsage} from '../src/agents/usage.js';
const json=(rows:unknown[])=>rows.map(r=>JSON.stringify(r)).join('\n');
const context=(id:string)=>({type:'turn_context',payload:{turn_id:id,model:'test-model'}});
const tokens=(input:number,output:number)=>({type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:input,output_tokens:output,cached_input_tokens:0}}}});
test('Codex turn accounting excludes previous turns and duplicate cumulative events',()=>{
 const result=parseUsage(json([context('a'),tokens(100,10),context('b'),tokens(150,20),tokens(150,20),context('b'),tokens(180,30),context('c'),tokens(200,40)]),'codex','session','b','',null);
 assert.equal(result?.inputTokens,80);assert.equal(result?.outputTokens,20);
 assert.equal(parseUsage(json([context('a'),tokens(100,10)]),'codex','session','missing','',null),null);
});
test('counter resets and a different session cannot produce a confident task total',()=>{
 assert.equal(parseUsage(json([context('a'),tokens(100,10),context('b'),tokens(20,2)]),'codex','session','b','',null),null);
 assert.equal(parseUsage(json([{type:'session_meta',payload:{id:'other'}},context('b'),tokens(20,2)]),'codex','session','b','',null),null);
});
test('Claude deduplicates message updates and excludes other requests and sidechains',()=>{
 const message=(id:string,time:string,output:number,extra={})=>({type:'assistant',sessionId:'s',timestamp:time,...extra,message:{id,model:'claude-test',usage:{input_tokens:10,cache_read_input_tokens:20,cache_creation_input_tokens:5,output_tokens:output}}});
 const rows=[message('previous','2026-01-01T00:00:00Z',100),message('m','2026-01-01T00:01:01Z',2),message('m','2026-01-01T00:01:02Z',4),message('sub','2026-01-01T00:01:03Z',90,{isSidechain:true}),message('next','2026-01-01T00:03:00Z',100)];
 const result=parseUsage(json(rows),'claude','s',null,'2026-01-01T00:01:00Z','2026-01-01T00:02:00Z');
 assert.equal(result?.inputTokens,35);assert.equal(result?.outputTokens,4);assert.equal(result?.cachedInputTokens,20);assert.equal(result?.cacheWriteTokens,5);assert.equal(result&&'reasoningTokens' in result,false);
});
