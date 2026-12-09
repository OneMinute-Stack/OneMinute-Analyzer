import type {ChangeJournal} from './changes/store.js';
import {AgentStore} from './agents/store.js';
import {captureAgentUsage} from './agents/usage.js';
import {Store} from './explanation/providers/store.js';
import type {Completion,Plan} from './explanation/providers/types.js';
export async function taskUsage(journal:ChangeJournal,root:string,directory:string,taskId:string){
 const task=new AgentStore(journal,false).inspect(taskId).task;
 await captureAgentUsage(journal,root,taskId,directory);
 const store=new Store(directory),findings=await store.list<any>('finding');
 const snapshots=findings.filter(r=>r.data.type==='agent-token-usage'&&r.data.taskId===taskId).map(r=>r.data);
 const agent=snapshots.sort((a,b)=>b.usage.inputTokens-a.usage.inputTokens)[0]??null;
 const plans=new Set<string>();
 for(const {data:r} of findings){if(r.taskId===taskId&&r.planId)plans.add(r.planId);if(r.packet?.taskId===taskId&&r.packet.planId)plans.add(r.packet.planId);}
 const completions=(await store.list<Completion>('completion')).filter(r=>plans.has(r.data.planId));
 const seen=new Set<string>(),requests=[];
 for(const {data:c} of completions){
  if(seen.has(c.reservationId))continue;seen.add(c.reservationId);
  const p=(await store.get<Plan>(c.planId)).data;
  const finding=findings.find(r=>r.data.taskId===taskId&&r.data.completion?.reservationId===c.reservationId)?.data;
  requests.push({id:c.reservationId,model:p.selection.model,provider:p.selection.providerId,status:c.status,tokenEstimate:p.tokenEstimate??null,usage:c.result?.usage??null,costUSD:c.costKnown?c.chargedMicroUSD/1e6:null,costBasis:c.costKnown?(p.prices?'Calculated from recorded rates':'Local execution'):'Not reported',latencyMs:finding?.latencyMs??null});
 }
 const estimates=await Promise.all([...plans].map(async id=>{const p=(await store.get<Plan>(id)).data;return {planId:id,tokenEstimate:p.tokenEstimate??null};}));
 return {taskId,state:task.state,agent:agent?{...agent.usage,provider:agent.provider,costUSD:null}:null,oma:{requests,estimates}};
}
