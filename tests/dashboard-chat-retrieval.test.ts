import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {ChangeTracker} from '../src/changes/engine.js';
import {retrieveChatEvidence} from '../src/dashboard-chat-retrieval.js';
import {prepareChatPrompt} from '../src/dashboard-chat.js';

test('chat uses project intelligence to retrieve wishlist implementation and its dependency',async t=>{
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'oma-chat-retrieval-')));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 await fs.writeFile(path.join(root,'state.ts'),`import { removeProduct } from './remove';
export function removeWishlistProduct(state: {wishlist:string[];comparison:string[]}, id:string) {
 return {...state, wishlist: removeProduct(state.wishlist, id)};
}
export function removeComparedProduct(state: {wishlist:string[];comparison:string[]}, id:string) {
 return {...state, comparison: removeProduct(state.comparison, id)};
}`);
 await fs.writeFile(path.join(root,'remove.ts'),`export function removeProduct(items:string[], id:string) { return items.filter(item => item !== id); }`);
 const tracker=await ChangeTracker.open(root);t.after(()=>tracker.close());const snapshot=await tracker.scan();
 const question='If I remove a product from my wishlist, will it also disappear from my comparison list?';
 const evidence=await retrieveChatEvidence(root,question,[]);
 const text=JSON.stringify(evidence);
 assert.match(text,/removeWishlistProduct/);assert.match(text,/items.filter/);
 const packet=prepareChatPrompt(question,[],{},evidence??[],6000);
 assert.match(packet.prompt,/wishlist: removeProduct/);assert.match(packet.prompt,/items.filter/);
 assert.ok(packet.estimatedInputTokens<=6000);
 assert.match(packet.prompt,/Current project source/);
 await fs.writeFile(path.join(root,'state.ts'),'export const replacement = "CURRENT_ONLY_SENTINEL";');
 const historical=await retrieveChatEvidence(root,question,["state.ts"],snapshot.observationId);
 assert.match(JSON.stringify(historical),/wishlist: removeProduct/);
 assert.doesNotMatch(JSON.stringify(historical),/CURRENT_ONLY_SENTINEL/);
 assert.match(JSON.stringify(historical),/selected captured snapshot/);
});

import {selectedCodeSymbols} from '../src/dashboard-chat-retrieval.js';

test('selection symbols include calls, destructured values and property references, not prose',()=>{
 const symbols=selectedCodeSymbols({file:'cart.tsx',excerpts:[{text:`// imaginaryMissingFunction()
const { savedForLater: items, saveForLater, ready } = useShop();
shop.removeSaved(product.id);
const label = "unrelatedSecretName";`}]});
 assert.equal(symbols[0],'useShop');
 for(const name of ['savedForLater','items','saveForLater','ready','removeSaved','product','id'])assert.ok(symbols.includes(name),name);
 assert.ok(!symbols.includes('imaginaryMissingFunction'));
 assert.ok(!symbols.includes('unrelatedSecretName'));
});

test('generic selected-code question retrieves shop hook actions and direct implementation within budget',async t=>{
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'oma-selected-retrieval-')));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 await fs.writeFile(path.join(root,'cart.tsx'),`import {useShop} from './shop-provider';
export function Cart(){const {savedForLater, saveForLater, moveSavedToCart, removeSaved, ready}=useShop(); return savedForLater;}`);
 await fs.writeFile(path.join(root,'shop-provider.ts'),`import {removeSavedItem} from './state';
export function useShop(){return {savedForLater:['saved'], ready:true, saveForLater:(id:string)=>id, moveSavedToCart:(id:string)=>id, removeSaved:removeSavedItem};}`);
 await fs.writeFile(path.join(root,'state.ts'),`export function removeSavedItem(items:string[],id:string){return items.filter(item=>item!==id);}`);
 const tracker=await ChangeTracker.open(root);t.after(()=>tracker.close());await tracker.scan();
 const selection={file:'cart.tsx',excerpts:[{text:'const {savedForLater, saveForLater, moveSavedToCart, removeSaved, ready}=useShop();'}]};
 const question='Explain this code snippet in simple language.';
 const evidence=await retrieveChatEvidence(root,question,[selection.file],undefined,selection);
 const packet=prepareChatPrompt(question,[],{},[{selectedCode:selection},...evidence??[],{unrelated:'noise '.repeat(10000)}],6000);
 const context=JSON.parse(packet.prompt).context;
 assert.deepEqual(context[0].selectedCode,selection);
 assert.match(packet.prompt,/ready:true/);
 assert.match(packet.prompt,/items.filter/);
 assert.ok(context.some((c:any)=>c.implementationEvidence?.file==='shop-provider.ts'));
 assert.ok(context.some((c:any)=>c.implementationEvidence?.file==='state.ts'));
 assert.ok(packet.estimatedInputTokens<=6000);
});
