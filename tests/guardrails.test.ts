import test from 'node:test';import assert from 'node:assert/strict';import {createRequire} from 'node:module';import {ChangeJournal} from '../src/changes/store.js';import {ProjectUsageStore} from '../src/project-usage.js';import {compactUsage,USAGE_RECEIPT_BYTES} from '../src/usage-retention.js';import {FeatureStore} from '../src/knowledge/feature-store.js';import {compactSemantic,SEMANTIC_LIMITS} from '../src/knowledge/retention.js';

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

test('semantic history and FTS are bounded while current and learnedFrom evidence survive',()=>{
 const store=new FeatureStore(':memory:','project'),db=(store as any).db;
 const input=(version:number,key:string,learnedFrom:any[]=[])=>({idempotencyKey:key,baseSnapshotId:version,expectedVersion:version===1?null:version-1,change:version===1?'new-feature':'behavior-changed',durableReason:'Retain useful feature knowledge with verified source.',feature:{id:'feature-one',name:'Feature',aliases:[]},claims:[],provenance:{agent:'codex',sessionId:'session'},learnedFrom} as any);
 for(let v=1;v<=20;v++)store.contribute(input(v,'v'+v,v===20?[{featureId:'feature-one',version:13}]:[]),[{id:'purpose',kind:'purpose',statement:'Purpose version '+v,evidence:[],context:[]}]);
 assert.equal(store.latest('feature-one')!.version,20);assert.equal(store.version('feature-one',1),null);assert.ok(store.version('feature-one',13));assert.equal(db.prepare('SELECT COUNT(*) n FROM semantic_versions').get().n,8);assert.equal(db.prepare('SELECT COUNT(*) n FROM semantic_search').get().n,8);
 store.contribute(input(21,'v21',[{featureId:'feature-one',version:13}]),[{id:'purpose',kind:'purpose',statement:'Changed purpose',evidence:[],context:[]}]);assert.ok(store.version('feature-one',13));assert.equal(db.prepare('SELECT COUNT(*) n FROM semantic_versions').get().n,9);
 assert.throws(()=>db.transaction(()=>compactSemantic(db,{...SEMANTIC_LIMITS,bytes:1}))(),/quota/);assert.equal(store.latest('feature-one')!.version,21);
 const before=db.prepare('SELECT COUNT(*) n FROM semantic_versions').get().n;
 for(let i=0;i<2055;i++)store.contribute({...input(22,'unchanged'+i),expectedVersion:21},[{id:'purpose',kind:'purpose',statement:'Changed purpose',evidence:[],context:[]}]);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM semantic_versions').get().n,before);assert.equal(db.prepare('SELECT COUNT(*) n FROM semantic_receipts').get().n,2048);assert.throws(()=>store.contribute(input(1,'v1'),[]),/version conflict/);
 store.close();
});

test('derived assessments retain only their bounded referenced graphs and citations',async()=>{
 const {KnowledgeStore}=await import('../src/knowledge/store.js'),{hash}=await import('../src/knowledge/validity.js');
 const store=new KnowledgeStore(':memory:'),db=(store as any).db;const ids:string[]=[];
 for(let i=0;i<135;i++){
  const graph={generation:i} as any,graphId=hash(JSON.stringify(graph));
  const identity={context:{snapshotId:i},assessments:[{graphId}],citations:[{id:'citation-'+i}],omittedContext:[]};
  const result={...identity,id:hash(JSON.stringify(identity)),metrics:{preparationMs:1}} as any;ids.push(store.save(result,graph));
 }
 assert.equal(db.prepare('SELECT COUNT(*) n FROM knowledge_assessments').get().n,128);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM knowledge_graphs').get().n,128);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM knowledge_citations').get().n,128);
 assert.throws(()=>store.get(ids[0]),/Unknown/);const latest=store.get(ids.at(-1)!);assert.ok(store.graph(latest.assessments[0].graphId!));assert.equal(store.citation(latest.citations[0].id).id,'citation-134');
 for(let i=0;i<3;i++){
  const graph={generation:i,payload:'x'.repeat(6*1024*1024)} as any,graphId=hash(JSON.stringify(graph));
  const identity={context:{snapshotId:200+i},assessments:[{graphId}],citations:[],omittedContext:[]};
  store.save({...identity,id:hash(JSON.stringify(identity)),metrics:{preparationMs:0}} as any,graph);
 }
 assert.equal(db.prepare('SELECT COUNT(*) n FROM knowledge_assessments').get().n,2);
 const bytes=['knowledge_assessments','knowledge_graphs','knowledge_citations'].reduce((n,t)=>n+db.prepare('SELECT COALESCE(SUM(length(CAST(json AS BLOB))),0) n FROM '+t).get().n,0);assert.ok(bytes<=16*1024*1024);
 const graphId=db.prepare('SELECT id FROM knowledge_graphs LIMIT 1').get().id;
 const tooLarge={context:{snapshotId:999},assessments:[{graphId}],citations:[{id:'large',payload:'x'.repeat(7*1024*1024)}],omittedContext:[]};
 assert.throws(()=>store.save({...tooLarge,id:hash(JSON.stringify(tooLarge)),metrics:{preparationMs:0}} as any),/quota/);assert.equal(db.prepare('SELECT COUNT(*) n FROM knowledge_assessments').get().n,2);store.close();
});
