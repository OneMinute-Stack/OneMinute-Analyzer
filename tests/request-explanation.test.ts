import test from 'node:test';import assert from 'node:assert/strict';
import {validateRequestExplanation,requestExplanationSchema} from '../src/change-explanation/request.js';
import {Ajv} from 'ajv';
const citations={s0:{file:'api.ts',revision:1,hash:'a',side:'after',start:0,end:6,text:'caller'},s1:{file:'export.ts',revision:2,hash:'b',side:'after',start:0,end:6,text:'callee'}};
const packet={citations,changedFiles:['api.ts','export.ts'],relations:[{id:'r0',source:'call',target:'export',kind:'static-call',sourceCitation:'s0',targetCitation:'s1'}]};
const claim={text:'Export refunds.',citations:['s0','s1']};
const value={story:{what:claim,why:{text:'Reason not captured.',basis:'unknown' as const,citations:[]},before:claim,steps:[{title:'Export refunds',...claim}],outcomes:[claim]},title:'Export refunds',groups:[{id:'g1',title:'Customer exports',before:'Unavailable',after:'Export a customer report',citations:['s0']},{id:'g2',title:'CSV formatting',before:'Unavailable',after:'Escape CSV fields',citations:['s1']}],relationships:[{source:'g1',target:'g2',label:'Formats export rows',evidenceIds:['r0']}],concerns:[],limitations:[]};
test('functional explanation validates complete changed-file coverage and source endpoints',()=>{assert.ok(new Ajv({strict:false}).compile(requestExplanationSchema(Object.keys(citations),['r0']))(value));assert.deepEqual(validateRequestExplanation(value,packet),[]);});
test('unsupported arrows, duplicate groups and omitted files are rejected',()=>{const bad=structuredClone(value);bad.relationships[0].evidenceIds=['made-up'];assert.ok(validateRequestExplanation(bad,packet).length);bad.relationships[0].evidenceIds=['r0'];bad.relationships[0].source='g2';assert.ok(validateRequestExplanation(bad,packet).length);bad.groups[1].citations=['s0'];assert.ok(validateRequestExplanation(bad,packet).some(e=>e.includes('omitted')));bad.groups[1].id='g1';assert.ok(validateRequestExplanation(bad,packet).some(e=>e.includes('Duplicate')));});

test('partial validation preserves original groups and rejects only unsupported components',async()=>{
 const {reviewRequestExplanation,projectRequestExplanation}=await import('../src/change-explanation/request.js');
 const original=structuredClone(value);original.relationships.push({...original.relationships[0],evidenceIds:['unknown']});
 const before=JSON.stringify(original),review=reviewRequestExplanation(original,packet);
 assert.equal(review.status,'partial');assert.equal(review.explanation.groups.length,2);assert.equal(review.explanation.relationships.length,1);
 assert.equal(review.rejectedComponents.length,1);assert.equal(review.rejectedComponents[0].component,'relationship');assert.equal(JSON.stringify(original),before);
 const saved=projectRequestExplanation({...packet,status:'rejected',explanation:original});assert.deepEqual(saved.originalExplanation,original);
 assert.deepEqual(projectRequestExplanation({...packet,explanation:null,validationErrors:['Provider failed']}).validationErrors,['Provider failed']);
});
test('invalid groups remove dependent links without dropping independent groups',async()=>{
 const {reviewRequestExplanation}=await import('../src/change-explanation/request.js');
 const bad=structuredClone(value);bad.groups[0].citations=['unknown'];
 const result=reviewRequestExplanation(bad,packet);assert.equal(result.explanation.groups.length,1);assert.equal(result.explanation.relationships.length,0);
 assert.deepEqual(result.rejectedComponents.map(r=>r.component),['group','relationship']);
});
test('description schema allows complete sentences beyond the former limit',()=>{
 const longer=structuredClone(value);longer.groups[0].after='A complete description. '.repeat(15);
 assert.ok(new Ajv({strict:false}).compile(requestExplanationSchema(Object.keys(citations),['r0']))(longer));
});

test('story rejects unknown source without losing valid groups',async()=>{const {reviewRequestExplanation}=await import('../src/change-explanation/request.js');const bad=structuredClone(value);bad.story.what.citations=['missing'];const result=reviewRequestExplanation(bad,packet);assert.equal(result.explanation.story,undefined);assert.equal(result.explanation.groups.length,2);assert.ok(result.rejectedComponents.some(c=>c.component==='story'));});

test('new visual output avoids duplicate groups while preserving raw output and legacy projection',async()=>{
 const {visualExplanationSchema,projectRequestExplanation}=await import('../src/change-explanation/request.js');
 const visual={title:value.title,story:value.story,concerns:[],limitations:[]};
 assert.ok(new Ajv({strict:false}).compile(visualExplanationSchema(Object.keys(citations)))(visual));
 assert.ok(!('groups' in visualExplanationSchema(Object.keys(citations)).properties));
 const projected=projectRequestExplanation({...packet,originalExplanation:visual});
 assert.deepEqual(projected.originalExplanation,visual);assert.equal(projected.explanation.groups.length,1);assert.equal(projected.explanation.story.steps[0].title,'Export refunds');
});

test('unverified claims and uncategorized older notes are secondary; real issues remain warnings',async()=>{
 const {concernPresentation}=await import('../src/change-explanation/concerns.js');
 const {reviewRequestExplanation,visualExplanationSchema}=await import('../src/change-explanation/request.js');
 const notes=[{kind:'unverified' as const,text:'Test execution was not supplied.',citations:['s0']},{kind:'potential_bug' as const,text:'An empty refund list throws instead of returning headings.',citations:['s0']},{kind:'contradiction' as const,text:'The reply promises CSV, but the function returns JSON.',citations:['s1']},{text:'Older review note; no category was recorded.',citations:['s0']}];
 const original=JSON.stringify(notes),p=concernPresentation(notes);
 assert.deepEqual(p.warnings,notes.slice(1,3));assert.deepEqual(p.details,[notes[0],notes[3]]);assert.equal(JSON.stringify(notes),original);
 const review=reviewRequestExplanation({...value,concerns:[...notes,{kind:'unverified',text:'Unverified with a fabricated citation.',citations:['missing']}]},packet);
 assert.equal(review.explanation.concerns.length,4);assert.ok(review.rejectedComponents.some(r=>r.component==='concern'));
 const {groups,relationships,...visual}=value;const validate=new Ajv({strict:false}).compile(visualExplanationSchema(['s0','s1']));
 assert.ok(validate({...visual,concerns:notes.slice(0,3)}));assert.equal(validate({...visual,concerns:[notes[3]]}),false);
});
