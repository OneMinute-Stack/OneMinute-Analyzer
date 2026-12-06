import test from 'node:test';
import assert from 'node:assert/strict';
import {accountResponse} from '../dashboard/accountResponse.js';
test('old servers return a restart message instead of a JSON parsing error',async()=>{
 for(const status of [404,405])await assert.rejects(accountResponse(new Response(null,{status})),/Restart OneMinute Analyzer/);
});
test('empty and malformed responses show an actionable error',async()=>{
 for(const body of ['', 'Not found'])await assert.rejects(accountResponse(new Response(body)),/empty or invalid response/);
});
test('connection responses and provider errors are preserved',async()=>{
 assert.deepEqual(await accountResponse(Response.json({state:'pending'})),{state:'pending'});
 await assert.rejects(accountResponse(Response.json({error:'Install or update Claude Code.'},{status:400})),/Install or update/);
});
