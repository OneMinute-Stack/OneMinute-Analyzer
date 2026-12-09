import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Installation } from './types.js';

/** Read-only native discovery. Never starts a thread/turn or sends source to a model. */
export async function codexDiagnostics(install: Installation, executable = 'codex') {
  const child = spawn(executable, ['app-server', '--stdio', '-c', 'analytics.enabled=false'], {
    cwd: install.root, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '', sequence = 0;
  const pending = new Map<number, {resolve:(value:any)=>void;reject:(error:Error)=>void}>();
  const fail = (message:string) => { for (const p of pending.values()) p.reject(Error(message)); pending.clear(); };
  child.on('error', () => fail('Unable to start Codex hook discovery.'));
  child.on('exit', () => fail('Codex exited before hook discovery completed.'));
  // Do not surface arbitrary config, environment values, or provider stderr.
  child.stderr.resume();
  child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    if (buffer.length > 4_000_000) { fail('Codex discovery response exceeded limit.'); child.kill(); return; }
    let end:number;
    while ((end=buffer.indexOf('\n')) >= 0) {
      const line=buffer.slice(0,end); buffer=buffer.slice(end+1);
      try { const msg=JSON.parse(line), p=pending.get(msg.id); if (!p) continue;
        pending.delete(msg.id);
        if (msg.error) p.reject(Error('Codex does not support the requested discovery operation.'));
        else p.resolve(msg.result);
      } catch { /* Ignore non-protocol output. */ }
    }
  });
  const timer=setTimeout(()=>{fail('Codex hook discovery timed out.');child.kill();},10000);
  const call=(method:string,params:unknown) => new Promise<any>((resolve,reject)=>{
    const id=++sequence;pending.set(id,{resolve,reject});
    child.stdin.write(JSON.stringify({id,method,params})+'\n',error=>{if(error)fail('Codex discovery input unavailable.');});
  });
  try {
    await call('initialize',{clientInfo:{name:'oma-hook-diagnostics',version:'1'},capabilities:{experimentalApi:true}});
    child.stdin.write(JSON.stringify({method:'initialized'})+'\n');
    const config=await call('config/read',{cwd:install.root,includeLayers:true});
    const result=await call('hooks/list',{cwds:[install.root]});
    return assessCodexDiscovery(install,config,result);
  } finally { clearTimeout(timer); child.stdin.destroy();child.kill(); }
}
export function assessCodexDiscovery(install:Installation, config:any, result:any) {
  const layer=config.layers?.find((l:any)=>l.name?.type==='project' &&
    path.resolve(l.name.dotCodexFolder)===path.dirname(install.settingsPath));
  const hooks=(result.data??[]).flatMap((entry:any)=>entry.hooks??[]).filter((h:any)=>
    h.sourcePath===install.settingsPath && h.command===install.command);
  const expected=install.events.map(name=>name[0].toLowerCase()+name.slice(1));
  const missingEvents=expected.filter(name=>!hooks.some((h:any)=>h.eventName===name));
  const disabled=hooks.filter((h:any)=>!h.enabled).length;
  const untrusted=hooks.filter((h:any)=>!h.isManaged&&h.trustStatus!=='trusted').length;
  const projectLayer=layer?.disabledReason?'disabled':layer?'active':'missing';
  const ready=projectLayer==='active'&&!missingEvents.length&&!disabled&&!untrusted;
  return {ready,projectLayer,discoveredHooks:hooks.length,missingEvents,disabledHooks:disabled,untrustedHooks:untrusted,
    diagnostics:[
      ...(projectLayer!=='active'?['Trust this project in Codex first; project-local hooks are not loaded from a disabled configuration layer.']:[]),
      ...(untrusted?['Review and trust the exact OMA hooks using Codex /hooks.']:[]),
      ...(!hooks.length?['Registration exists but Codex has not discovered any OMA hooks. This is not a collector delivery failure.']:[]),
      'Do not use --ignore-user-config for this project-scoped integration: it omits persisted project trust. --dangerously-bypass-hook-trust does not activate an untrusted project layer.',
      'Run changes watch before submitting a prompt. Confirm native task-start and task-completed receipts in agents status; discovery alone does not prove delivery.',
    ]};
}
