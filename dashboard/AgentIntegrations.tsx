import React,{useState} from 'react';
interface Integrations {
 enabled:boolean;codex:boolean;claude:boolean;
 configured:{codex:boolean;claude:boolean};reconnection:string;
 diagnostics?:string[];
}
export function AgentIntegrations({settings,onSaved}:{settings:Integrations;onSaved:(value:Integrations)=>void}){
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
 const toggle=async(key:'enabled'|'codex'|'claude')=>{
  if(busy)return;setBusy(true);setError('');setMessage('');
  try{
   const response=await fetch('/api/settings/agent-integrations',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({[key]:!settings[key]})});
   const result=await response.json();if(!response.ok)throw Error(result.error??'Unable to save integration settings.');
   onSaved(result);setMessage('Project integration settings saved.');
  }catch(e){setError((e as Error).message);}finally{setBusy(false);}
 };
 return <section className="settings-integrations">
  <div className="settings-auto-heading"><div><h2 id="intelligence-label">Project intelligence</h2><p id="intelligence-description">Let coding agents use this project’s context, graph and evidence-backed knowledge through OneMinute Analyzer.</p></div><button type="button" role="switch" className="settings-switch" aria-checked={settings.enabled} aria-labelledby="intelligence-label" aria-describedby="intelligence-description" disabled={busy} onClick={()=>void toggle('enabled')}><span/></button></div>
  <div className="settings-integration-agents">{(['codex','claude'] as const).map(agent=>{
   const configured=settings.configured[agent];const active=configured&&settings.enabled&&settings[agent];
   return <div className="settings-integration-row" key={agent}><div><h3 id={`integration-${agent}`}>{agent==='codex'?'Codex':'Claude Code'}</h3><p>{!configured?'Not configured in this project':!settings.enabled?'Paused by project intelligence switch':active?'Enabled · Context, graph and knowledge contributions':'Disabled · Normal source inspection remains available'}</p></div><button type="button" role="switch" className="settings-switch" aria-labelledby={`integration-${agent}`} aria-checked={active} disabled={busy||!configured||!settings.enabled} onClick={()=>void toggle(agent)}><span/></button></div>;
  })}</div>
  <p>Turning this off blocks new agent requests, including requests from existing connections. Requests already running may finish. Your graph is retained and reused when you turn it back on.</p>
  <p>Graph maintenance, code tracking, token accounting and visual explanations continue independently.</p>
  <div className="settings-integration-notice"><strong>Agent connection</strong><p>{settings.reconnection}</p></div>
  {settings.diagnostics?.map((text,i)=><p key={i}>{text}</p>)}
  {message&&<p role="status">{message}</p>}{error&&<p role="alert">{error}</p>}
 </section>;
}
