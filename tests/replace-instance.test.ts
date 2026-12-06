import {test} from 'node:test';
import assert from 'node:assert/strict';
import {realpath,mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {matchesProjectInstance,replaceProjectInstance} from '../src/replace-instance.js';
import {agentDirectory} from '../src/agents/delivery.js';
test('matches only this CLI and exact project',()=>{
 assert.ok(matchesProjectInstance('node /oma/cli.js init /project --port 42','/oma/cli.js','/project'));
 assert.ok(matchesProjectInstance('node /oma/cli.js analyze init /project','/oma/cli.js','/project'));
 assert.equal(matchesProjectInstance('node /oma/cli.js init /project-other','/oma/cli.js','/project'),false);
 assert.equal(matchesProjectInstance('node /other/cli.js init /project','/oma/cli.js','/project'),false);
 assert.equal(matchesProjectInstance('node /oma/cli.js mcp /project','/oma/cli.js','/project'),false);
});
test('gracefully stops verified owner and waits for lock release',async()=>{
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'oma-replace-')));const lock=path.join(agentDirectory(root),'collector.lock');
 try{await mkdir(path.dirname(lock),{recursive:true});await writeFile(lock,'12345');let stopped=0,waited=0;
 const cli=fileURLToPath(new URL('../src/cli.js',import.meta.url));
 await replaceProjectInstance(root,{inspect:async()=>`node ${cli} init ${root} --port 1`,stop:pid=>{stopped=pid;return true;},wait:async()=>{waited++;await rm(lock);},log:()=>{}});
 assert.equal(stopped,12345);assert.equal(waited,1);
 }finally{await rm(root,{recursive:true,force:true});}
});
test('unrelated PID is never signalled',async()=>{
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'oma-replace-')));const lock=path.join(agentDirectory(root),'collector.lock');
 try{await mkdir(path.dirname(lock),{recursive:true});await writeFile(lock,'12345');let stopped=false;
 await assert.rejects(replaceProjectInstance(root,{inspect:async()=>'node unrelated.js',stop:()=>{stopped=true;return true;},wait:async()=>{},log:()=>{}}),/not a verified|Unable to verify|Command failed/);assert.equal(stopped,false);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('relative CLI path is verified against the owning process directory',()=>{
 const command='node dist/cli.js init /project --port 54968 --no-auto-explain';
 assert.equal(matchesProjectInstance(command,'/oma/dist/cli.js','/project','/oma'),true);
 assert.equal(matchesProjectInstance(command,'/oma/dist/cli.js','/project','/other'),false);
 assert.equal(matchesProjectInstance(command,'/oma/dist/cli.js','/project'),false);
 assert.equal(matchesProjectInstance(command,'/oma/dist/cli.js','/other-project','/oma'),false);
});
