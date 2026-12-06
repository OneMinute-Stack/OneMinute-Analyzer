import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {explanationPolicy,saveAutoApproval,saveInputLimit,enforceInputLimit} from '../src/change-explanation/policy.js';
test('token limit persists without enabling inference, validates values, and blocks oversized input',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'oma-policy-'));try{
  assert.equal((await explanationPolicy(root)).maxInputTokens,32000);
  const initial=await explanationPolicy(root);assert.equal(initial.enabled,true);assert.ok(Number.isFinite(Date.parse(initial.enabledAt)));assert.equal((await explanationPolicy(root)).enabledAt,initial.enabledAt);
  await saveAutoApproval(root,false);
  await saveInputLimit(root,8000);assert.equal((await explanationPolicy(root)).enabled,false);
  await enforceInputLimit(root,8000);await assert.rejects(enforceInputLimit(root,8001),/No inference was sent/);
  for(const bad of [0,999,131073,1.5,'8000',null])await assert.rejects(saveInputLimit(root,bad));
  assert.equal((await explanationPolicy(root)).maxInputTokens,8000);
  await assert.rejects(saveAutoApproval(root,'true'));
  await saveAutoApproval(root,true);const enabled=await explanationPolicy(root);assert.equal(enabled.enabled,true);assert.equal(enabled.maxInputTokens,8000);
  await saveAutoApproval(root,false);assert.equal((await explanationPolicy(root)).enabled,false);
 }finally{await fs.rm(root,{recursive:true,force:true});}
});
