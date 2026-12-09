import {connect,detect,installations} from './setup.js';
/** Missing/unvalidated agents must not prevent the dashboard or other agent from starting. */
export async function setupCaptureHooks(root:string,detectAgent=detect){
 const report:string[]=[];
 for(const provider of ['codex','claude'] as const){
  const name=provider==='codex'?'Codex':'Claude';
  try{
   const found=await detectAgent(provider);
   if(found.version==='unknown'){report.push(`${name} hooks: agent unavailable; skipped`);continue;}
   if(found.capabilities.profile==='unsupported'){report.push(`${name} hooks: version ${found.version} is not supported; existing settings retained`);continue;}
   const prior=(await installations(root)).find(i=>i.provider===provider);
   const next=await connect(root,provider,found.version,{defaultPromptTitles:true});
   report.push(`${name} hooks: ${prior?(JSON.stringify(prior)===JSON.stringify(next)?'up to date':'updated'):'configured'}`);
  }catch(error){report.push(`${name} hooks: ${(error as Error).message}`);}
 }
 report.push('If your agent requests project, hook or MCP approval, review it there. Restart existing agent sessions to load new configuration.');
 report.push('Request titles use the first six prompt words locally; full prompts are not retained. Existing title opt-outs are preserved.');
 return report;
}
