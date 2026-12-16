import test from 'node:test';import assert from 'node:assert/strict';import {createRequire} from 'node:module';import {ChangeJournal} from '../src/changes/store.js';import {ProjectUsageStore} from '../src/project-usage.js';import {compactUsage,USAGE_RECEIPT_BYTES} from '../src/usage-retention.js';

test('tokenizer is absent until estimation is actually requested',async()=>{
 const require=createRequire(import.meta.url);const {estimateTokens}=await import('../src/inference/tokens.js');assert.ok(!Object.keys(require.cache).some(p=>p.includes('js-tiktoken')));
 const request={messages:[{role:'user' as const,content:'A small test 🦀'}],schema:{type:'object',properties:{value:{type:'string'}}}};
 const result=estimateTokens(request,'gpt-5');assert.ok(result.estimatedTokens>0);assert.deepEqual(estimateTokens(request,'gpt-5'),result);assert.ok(Object.keys(require.cache).some(p=>p.includes('js-tiktoken')));
});

test('receipt sealing preserves native and categorized OMA totals, rejects replays and permits recent corrections',()=>{
 const journal=new ChangeJournal(':memory:',false),store=new ProjectUsageStore(journal);
 const a={id:'native:old',day:'2026-01-01',agent:'codex',model:'model',counts:{inputTokens:10,outputTokens:2}},b={...a,id:'oma:chat:old',agent:'oma',request:true,hasUsage:true};
 store.record([a,b]);const before=store.read().days;const result=compactUsage(journal,Date.parse('2026-12-12'));assert.equal(result.deleted,2);assert.deepEqual(store.read().days,before);
 store.record([a,b,{...a,counts:{inputTokens:1000,outputTokens:100}}]);assert.deepEqual(store.read().days,before);
 store.record([{...a,id:'native:new',day:'2026-12-12'}]);store.record([{...a,id:'native:new',day:'2026-12-12',counts:{inputTokens:20,outputTokens:4}}]);
 assert.equal(journal.db.prepare('SELECT COUNT(*) n FROM project_usage_receipts').get().n,1);
 const recent=store.read().days.find(d=>d.day==='2026-12-12')!;assert.equal(recent.totals.values.inputTokens,20);
 const now=JSON.stringify(store.read());journal.setMetadata('usageReceiptSize',JSON.stringify({count:1,bytes:USAGE_RECEIPT_BYTES}));assert.throws(()=>store.record([{...a,id:'over-quota',day:'2026-12-12'}]),/quota/);assert.equal(JSON.stringify(store.read()),now);
 journal.close();
});
