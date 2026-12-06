import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeChatSources,narrowSource,compactChatSources,relevantChoices,continuity,type ChatSource} from '../src/dashboard-chat-context.js';
import {prepareChatPrompt} from '../src/dashboard-chat.js';
const source=(text:string,extra:Partial<ChatSource>={}):ChatSource=>({file:'a.ts',side:'before',revision:1,hash:'h',start:0,end:text.length,startLine:1,text,aliases:['original'],...extra});
test('merge overlaps only in the same captured revision and retain original citation aliases',()=>{
 const result=mergeChatSources([source('abc\ndef\n'),source('def\nghi\n',{start:4,end:12,startLine:2,aliases:['second']}),source('abc\ndef\n',{revision:2,side:'after'})]);
 assert.equal(result.length,2);assert.equal(result[0].text,'abc\ndef\nghi\n');assert.deepEqual(result[0].aliases,['original','second']);
 assert.equal(mergeChatSources([source('abcdef'),source('WRONG',{start:3,end:8})]).length,2);
});
test('oversized source is narrowed around relevant code with exact line and character offsets',()=>{
 const text='unrelated();\n'.repeat(500)+'function refund(){ return amount; }\n'+'other();\n'.repeat(500);
 const narrowed=narrowSource(source(text),'refund',500);
 assert.ok(narrowed.text.includes('function refund'));assert.ok(narrowed.text.length<=500);assert.equal(narrowed.text,text.slice(narrowed.start,narrowed.end));
 assert.equal(narrowed.startLine,1+(text.slice(0,narrowed.start).match(/\n/g)??[]).length);assert.equal(narrowed.narrowed,true);
 const long='x'.repeat(10000)+'refund'+'y'.repeat(10000);assert.ok(narrowSource(source(long),'refund',400).text.includes('refund'));
});
test('shared before/after text appears once and each captured excerpt is reconstructable',()=>{
 const text='function refund(){\n const amount=100;\n return amount;\n}\n';
 const payload=compactChatSources([source(text),source(text.replace('100','200'),{side:'after',revision:2})],'refund',900);
 const recovered:Record<string,string>={};for(const f of payload.source)for(const s of f.segments)for(const id of new Set([s.before,s.after,s.citation].filter((id):id is string=>!!id)))recovered[id]=(recovered[id]??'')+s.text;
 assert.equal(recovered.c1_0_before,text);assert.equal(recovered.c2_0_after,text.replace('100','200'));
 assert.equal(JSON.stringify(payload.source).split('return amount').length-1,1);
});
test('question relevance excludes unrelated nodes and independent questions omit prior conversation',()=>{
 const nodes=[{title:'Save refunds',text:'Store refund amounts',citations:[]},{title:'Login',text:'Authenticate users',citations:[]}];
 assert.deepEqual(relevantChoices(nodes,[],'How are refunds saved?'),[nodes[0]]);
 assert.deepEqual(relevantChoices(nodes,[nodes[1]],'Explain this'),[nodes[1]]);
 const history=[{role:'user' as const,content:'What is login?',createdAt:'now'},{role:'assistant' as const,content:'Login identifies a user.',createdAt:'now'}];
 assert.equal(continuity('How are refunds saved?',history).length,0);assert.equal(continuity('Explain that more simply',history).length,2);
});
test('source fitting uses the token ceiling and preserves relevant evidence under smaller budgets',()=>{
 const text='unrelated();\n'.repeat(500)+'function refund(){ return amount; }\n'+'other();\n'.repeat(500);
 const result=prepareChatPrompt('What is a refund?',[],{title:'Refunds'},[{title:'Refund',text:'Return a payment.',citations:['original']},{chatSources:[source(text)],query:'refund'}],6000);
 assert.ok(result.estimatedInputTokens<=6000);assert.match(result.prompt,/function refund/);assert.equal(result.omittedContext,0);
 const constrained=prepareChatPrompt('Explain refund code',[],{title:'Refunds'},[{chatSources:[source(text)],query:'refund'}],1500);
 assert.ok(constrained.estimatedInputTokens<=1500);assert.match(constrained.prompt,/function refund/);
});

test('natural-language wishlist question retains the complete relevant reducer within budget',()=>{
 const text='export const initialState = { wishlist: [], comparison: [] };\n'+
  '// shared state setup\n'.repeat(45)+
  'export function shopReducer(state, action) {\n'+
  ' if (action.type === "toggle-comparison") return {...state, comparison: state.comparison.filter(id => id !== action.id)};\n'+
  ' if (action.type === "toggle-wishlist") return {...state, wishlist: state.wishlist.filter(id => id !== action.id)};\n'+
  ' return state;\n}\n';
 const question='If I remove a product from my wishlist, will it also disappear from my comparison list?';
 for(const q of [question,'Explain the code: '+question]){
  const packet=prepareChatPrompt(q,[],{},[{chatSources:[source(text,{side:'after'})]}],6000);
  assert.ok(packet.prompt.includes('state.wishlist.filter'));
  assert.ok(packet.prompt.includes('state.comparison.filter'));
  assert.ok(packet.estimatedInputTokens<=6000);
 }
});
