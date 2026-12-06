import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,readFile,writeFile,rm,stat} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {setupCaptureHooks} from '../src/agents/auto-setup.js';
import {connect,installations} from '../src/agents/setup.js';
import {normalize,capabilities} from '../src/agents/adapters.js';
import {setupProjectAgents,initializeProjectAgents} from '../src/project-engine/setup.js';
const detected=async(provider:'codex'|'claude')=>{const version=provider==='codex'?'0.172.0':'2.1.332';return {provider,version,executable:provider,capabilities:capabilities(provider,version)};};
async function fixture(fn:(root:string)=>Promise<void>){const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'oma-auto-setup-')));try{await fn(root);}finally{await rm(root,{recursive:true,force:true});}}
test('init configures supported Codex and Claude hooks automatically before capture',async()=>fixture(async root=>{
 const app=await initializeProjectAgents(root,{detectAgent:detected,adapter:{async start(){},async close(){}}});
 try{
  assert.deepEqual((await installations(root)).map(i=>i.provider).sort(),['claude','codex']);
  assert.match(app.report.join('\n'),/Claude hooks: configured/);
  assert.match(app.report.join('\n'),/Codex hooks: configured/);
 }finally{await app.close();}
}));
test('unchanged hooks and MCP files are not rewritten or duplicated',async()=>fixture(async root=>{
 await setupProjectAgents(root);await setupCaptureHooks(root,detected);
 const files=['.mcp.json','.codex/config.toml','.claude/settings.local.json','.codex/hooks.json','.oneminute/project-agent-setup.json'];
 const before=await Promise.all(files.map(async f=>({text:await readFile(path.join(root,f),'utf8'),mtime:(await stat(path.join(root,f))).mtimeMs})));
 await setupProjectAgents(root);const report=await setupCaptureHooks(root,detected);
 assert(report.filter(x=>x.includes('up to date')).length===2);
 for(let i=0;i<files.length;i++){
  assert.equal(await readFile(path.join(root,files[i]),'utf8'),before[i].text);
  assert.equal((await stat(path.join(root,files[i]))).mtimeMs,before[i].mtime);
 }
}));
test('hook upgrade preserves receipt identity, privacy preferences and unrelated handlers',async()=>fixture(async root=>{
 const old=await connect(root,'claude','1.0.51');
 const receipt=path.join(root,'.oneminute/agents',old.id+'.json');
 const stale={...old,command:"'old-node' 'old-hook.js' 'receipt'",omaSetupVersion:'0.0.1',retainPromptTitle:true};
 const settings=JSON.parse(await readFile(old.settingsPath,'utf8'));
 for(const groups of Object.values(settings.hooks) as any[])for(const g of groups)for(const h of g.hooks)h.command=stale.command;
 settings.permissions={allow:['Read']};settings.hooks.Stop.push({hooks:[{type:'command',command:'user-handler'}]});
 await writeFile(receipt,JSON.stringify(stale));await writeFile(old.settingsPath,JSON.stringify(settings));
 const next=await connect(root,'claude','2.1.332');
 assert.equal(next.id,old.id);assert.equal(next.secret,old.secret);assert.equal(next.retainPromptTitle,true);
 assert.notEqual(next.command,stale.command);assert.notEqual(next.omaSetupVersion,stale.omaSetupVersion);
 const updated=JSON.parse(await readFile(old.settingsPath,'utf8'));
 assert.deepEqual(updated.permissions,settings.permissions);
 assert(updated.hooks.Stop.some((g:any)=>g.hooks.some((h:any)=>h.command==='user-handler')));
 for(const event of next.events)assert.equal(updated.hooks[event].flatMap((g:any)=>g.hooks).filter((h:any)=>h.command===next.command).length,1);
 assert(!JSON.stringify(updated).includes('old-hook.js'));
}));
test('customized OMA hook handlers are retained without adding a duplicate',async()=>fixture(async root=>{
 const old=await connect(root,'claude','1.0.51');
 const settings=JSON.parse(await readFile(old.settingsPath,'utf8'));settings.hooks.Stop[0].hooks[0].timeout=30;
 const text=JSON.stringify(settings);await writeFile(old.settingsPath,text);
 await assert.rejects(connect(root,'claude','2.1.332'),/Custom OMA hooks retained/);
 assert.equal(await readFile(old.settingsPath,'utf8'),text);
}));
test('legacy OMA MCP launchers upgrade while unrelated servers and custom entries survive',async()=>fixture(async root=>{
 await setupProjectAgents(root);
 const config=JSON.parse(await readFile(path.join(root,'.mcp.json'),'utf8'));
 config.mcpServers.oma.args[0]='/old-package/dist/cli.js';config.mcpServers.other={command:'keep-me'};
 await writeFile(path.join(root,'.mcp.json'),JSON.stringify(config));
 const toml=await readFile(path.join(root,'.codex/config.toml'),'utf8');
 await writeFile(path.join(root,'.codex/config.toml'),toml.replace(/args = .*\n/,`args = ${JSON.stringify(config.mcpServers.oma.args)}\n`)+'\n[mcp_servers.other]\ncommand = "keep-me"\n');
 const report=await setupProjectAgents(root);
 assert(report.includes('Claude MCP: updated'));assert(report.includes('Codex MCP: updated'));
 const next=JSON.parse(await readFile(path.join(root,'.mcp.json'),'utf8'));
 assert.deepEqual(next.mcpServers.other,{command:'keep-me'});assert(!next.mcpServers.oma.args.includes('/old-package/dist/cli.js'));
 assert.match(await readFile(path.join(root,'.codex/config.toml'),'utf8'),/command = "keep-me"/);
 next.mcpServers.oma={command:'custom-server'};await writeFile(path.join(root,'.mcp.json'),JSON.stringify(next));
 assert((await setupProjectAgents(root)).includes('Claude MCP: custom oma entry retained'));
 assert.deepEqual(JSON.parse(await readFile(path.join(root,'.mcp.json'),'utf8')).mcpServers.oma,{command:'custom-server'});
}));
test('missing and unsupported agents do not block setup or modify hooks',async()=>fixture(async root=>{
 const report=await setupCaptureHooks(root,async provider=>({provider,executable:provider,version:provider==='codex'?'99.0.0':'unknown',capabilities:capabilities(provider,'unknown')}));
 assert.match(report.join('\n'),/not supported/);assert.match(report.join('\n'),/unavailable/);
 assert.deepEqual(await installations(root),[]);
}));

test('automatic setup captures prompt prefixes and upgrades unset receipts while preserving opt-outs',async()=>fixture(async root=>{
 const old=await connect(root,'claude','2.1.332');
 assert.equal(old.retainPromptTitle,undefined);
 await setupCaptureHooks(root,detected);
 for(const install of await installations(root)){
  assert.equal(install.retainPromptTitle,true);
  const event=normalize({hook_event_name:'UserPromptSubmit',prompt:'Add a wishlist page where users can save products'},install);
  assert.equal(event.prompt.title,'Add a wishlist page where users…');
  assert.equal(event.prompt.retained,false);
 }
 const receipt=path.join(root,'.oneminute/agents',old.id+'.json');
 const current=JSON.parse(await readFile(receipt,'utf8'));
 await writeFile(receipt,JSON.stringify({...current,retainPromptTitle:false}));
 await setupCaptureHooks(root,detected);
 assert.equal((await installations(root)).find(i=>i.provider==='claude')?.retainPromptTitle,false);
}));
