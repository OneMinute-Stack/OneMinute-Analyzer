import test from 'node:test';import assert from 'node:assert/strict';
import {sourcePayload,type ModelCitation} from '../src/change-explanation/source-payload.js';
function verify(citations:Record<string,ModelCitation>){const p=sourcePayload(citations);const recovered:Record<string,string>={};for(const f of p.source)for(const s of f.segments)for(const id of new Set([s.before,s.after,s.citation].filter((id):id is string=>!!id)))recovered[id]=(recovered[id]??'')+s.text;for(const [id,c] of Object.entries(citations))assert.equal(recovered[id]??'',c.text,id);return p;}
test('unchanged function context is sent once while exact before/after citations remain recoverable',()=>{const common=Array.from({length:50},(_,i)=>`  const value${i} = ${i};\n`).join('');const c={b:{file:'a.ts',side:'before',startLine:1,text:common+'return 1;\n'},a:{file:'a.ts',side:'after',startLine:1,text:common+'return 2;\n'}};const p=verify(c);assert.equal(p.source[0].segments[0].kind,'shared');assert.equal(JSON.stringify(p).split('const value20').length-1,1);assert.ok(JSON.stringify(p).length<JSON.stringify(c).length);});
test('disjoint excerpts, repeated lines, creations, deletions and unchanged graph evidence preserve identity',()=>{verify({b1:{file:'a.ts',side:'before',startLine:1,text:'same\r\nold\r\n'},b2:{file:'a.ts',side:'before',startLine:20,text:'same\nlast'},a1:{file:'a.ts',side:'after',startLine:2,text:'same\r\nnew\r\n'},a2:{file:'a.ts',side:'after',startLine:21,text:'same\nlast\n'},created:{file:'new.ts',side:'after',startLine:1,text:'new file'},deleted:{file:'old.ts',side:'before',startLine:1,text:'old file'},context:{file:'graph.ts',side:'unchanged',startLine:10,text:'same\n'}});});
test('productIds omitted from after excerpts is coverage-only, never encoded as removed code',()=>{
 const declaration='const productIds = new Set(products.map(product => product.id));\n';
 const validation='if (!productIds.has(action.id)) return state;\n';
 // The complete after file retains the declaration on line 6. The evidence
 // excerpts cover lines 4–5 and 8 onward, omitting that unchanged line.
 const after=['import { products } from "./products";','','export const WISHLIST_KEY = "wishlist";',
  'export const RECENTLY_VIEWED_KEY = "recent";','export const MAX_RECENTLY_VIEWED = 5;',declaration.trimEnd(),'',validation.trimEnd()].join('\n')+'\n';
 assert.ok(after.includes(declaration));
 const p=verify({before:{file:'lib/shop-state.ts',side:'before',startLine:4,text:declaration+validation},
  afterConstants:{file:'lib/shop-state.ts',side:'after',startLine:4,text:after.split('\n').slice(3,5).join('\n')+'\n'},
  afterValidation:{file:'lib/shop-state.ts',side:'after',startLine:8,text:validation}});
 const segment=p.source[0].segments.find(s=>s.text.includes('const productIds'))!;
 assert.equal(segment.kind,'before-only');assert.equal(segment.before,'before');assert.equal(segment.after,undefined);
 assert.ok(p.source[0].segments.every(s=>!['removed','added'].includes(s.kind)));
 assert.ok(p.source[0].segments.some(s=>s.after==='afterValidation'&&s.text.includes('productIds.has')));
});
