import test from 'node:test';
import assert from 'node:assert/strict';
import {assessCodexDiscovery} from '../src/agents/codex-diagnostics.js';
import {capabilities,hookNames} from '../src/agents/adapters.js';
import type {Installation} from '../src/agents/types.js';
const install:Installation={schemaVersion:1,id:'fixture',provider:'codex',version:'0.164.0',root:'/project',settingsPath:'/project/.codex/hooks.json',command:'oma-hook',events:hookNames(capabilities('codex','0.164.0')),capabilities:capabilities('codex','0.164.0'),secret:'not-an-actual-secret'};
const config=(disabled=false)=>({layers:[{name:{type:'project',dotCodexFolder:'/project/.codex'},...(disabled?{disabledReason:'untrusted'}:{})}]});
const hooks=(trustStatus='trusted')=>({data:[{hooks:install.events.map(name=>({eventName:name[0].toLowerCase()+name.slice(1),sourcePath:install.settingsPath,command:install.command,enabled:true,trustStatus}))}]});
test('registered hooks in an untrusted project are not ready',()=>{
 const result=assessCodexDiscovery(install,config(true),{data:[{hooks:[]}]});
 assert.equal(result.ready,false);assert.equal(result.projectLayer,'disabled');assert.equal(result.missingEvents.length,7);
});
test('project trust and exact hook trust are independent gates',()=>{
 assert.equal(assessCodexDiscovery(install,config(),hooks('untrusted')).ready,false);
 assert.equal(assessCodexDiscovery(install,config(),hooks()).ready,true);
 const wrong=hooks();wrong.data[0].hooks[0].command='different';
 assert.equal(assessCodexDiscovery(install,config(),wrong).ready,false);
 const disabled=hooks();disabled.data[0].hooks[0].enabled=false;
 assert.equal(assessCodexDiscovery(install,config(),disabled).ready,false);
});

test('prompt titles retain only an explicitly enabled bounded prefix', async()=>{
 const {normalize,promptTitle}=await import('../src/agents/adapters.js');
 const raw={hook_event_name:'UserPromptSubmit',session_id:'session',prompt:'Implement partial order returns and refunds with PRIVATE_REMAINDER'};
 assert.equal(normalize(raw,install).prompt.title,undefined);
 const event=normalize(raw,{...install,retainPromptTitle:true});
 assert.equal(event.prompt.title,'Implement partial order returns and refunds…');
 assert.equal(event.prompt.retained,false);
 assert.ok(!JSON.stringify(event).includes('PRIVATE_REMAINDER'));
 assert.equal(promptTitle('  \n\t '),undefined);
 assert.equal(promptTitle('x'.repeat(200))?.length,81);
 assert.equal(normalize({...raw,hook_event_name:'Stop'},{...install,retainPromptTitle:true}).prompt.title,undefined);
});
