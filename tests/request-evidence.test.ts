import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {requestEvidence} from '../src/change-explanation/evidence.js';
test('complete changed ranges are retained; adjacent context is deduplicated; unrelated source is excluded',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'oma-evidence-'));
 try{
  const before=Array.from({length:100},(_,i)=>`line ${i+1}\n`),after=[...before];after[39]='changed forty\n';after[42]='changed forty three\n';
  const texts=[before.join(''),after.join('')];const journal:any={revision:(id:number)=>({path:'file.ts',hash:'hash'+id}),content:(id:number)=>Buffer.from(texts[id-1])};
  const task:any={net:{afterSnapshotId:1,files:[{path:'file.ts',previousRevisionId:1,currentRevisionId:2,previousContent:texts[0],currentContent:texts[1],hunks:[{oldStart:40,oldLines:1,newStart:40,newLines:1},{oldStart:43,oldLines:1,newStart:43,newLines:1}]}]}};
  const packet=await requestEvidence(journal,task,root,'Changed two values.');assert.equal(Object.keys(packet.citations).length,2);assert.equal(packet.files[0].netHunks.length,2);
  const output=JSON.stringify(packet);assert.ok(output.includes('changed forty'));assert.ok(output.includes('changed forty three'));assert.ok(!output.includes('line 90'));
  for(const c of Object.values(packet.citations))assert.equal(c.text,texts[c.revision-1].slice(c.start,c.end));
 }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('a small edit does not expand into a large component; changed source and exact offsets remain intact',async()=>{
 const before='export function Component(){\n'+Array.from({length:500},(_,i)=>` const value${i} = ${i};\n`).join('')+' return value250;\n}\n';
 const after=before.replace('const value250 = 250;','const value250 = 999;');
 const texts=[before,after],journal:any={revision:(id:number)=>({path:'Component.tsx',hash:'h'+id}),content:(id:number)=>Buffer.from(texts[id-1])};
 const task:any={net:{files:[{path:'Component.tsx',previousRevisionId:1,currentRevisionId:2,previousContent:before,currentContent:after,hunks:[{oldStart:252,oldLines:1,newStart:252,newLines:1}]}]}};
 const packet=await requestEvidence(journal,task,'/nonexistent','');
 assert.ok(Object.values(packet.citations).reduce((n,c)=>n+c.text.length,0)<1000);
 assert.ok(Object.values(packet.citations).some(c=>c.text.includes('value250 = 999')));
 assert.ok(!JSON.stringify(packet).includes('value450'));
 for(const c of Object.values(packet.citations))assert.equal(c.text,texts[c.revision-1].slice(c.start,c.end));
});

test('large changed ranges are never truncated to the optional context budget',async()=>{
 const text=Array.from({length:400},(_,i)=>`export const value${i} = ${i};\n`).join('');
 const journal:any={revision:()=>({path:'new.ts',hash:'new'}),content:()=>Buffer.from(text)};
 const task:any={net:{files:[{path:'new.ts',previousRevisionId:null,currentRevisionId:1,previousContent:null,currentContent:text,hunks:[{oldStart:0,oldLines:0,newStart:1,newLines:400}]}]}};
 const packet=await requestEvidence(journal,task,'/nonexistent','');
 assert.equal(Object.values(packet.citations).map(c=>c.text).join(''),text);
});
