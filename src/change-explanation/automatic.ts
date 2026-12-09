import fs from 'node:fs/promises';
import path from 'node:path';
import {explanationJob} from './job.js';
import {ChangeJournal} from '../changes/store.js';
import {RequestHistory} from '../agents/requests.js';
import {RequestExplainer} from './request.js';
import {Store} from '../explanation/providers/store.js';

export type AutomaticPolicy={enabled:boolean;enabledAt:string;maxInputTokens:number};
/** Event-driven, serial processing. A durable claim prevents retries after a crash. */
export function automaticExplanations(database:string,directory:string,policy:AutomaticPolicy,create?:((journal:ChangeJournal)=>RequestExplainer),projectRoot=path.dirname(path.dirname(database))){
 const store=new Store(directory);let running=false,dirty=false,closed=false;
 const status=async(taskId:string,state:string,message='')=>store.put('finding',{type:'automatic-request-explanation',taskId,status:state,message,updatedAt:new Date().toISOString()});
 const run=async()=>{
  if(closed||!policy.enabled)return;if(running){dirty=true;return;}running=true;
  try{do{
   dirty=false;const journal=new ChangeJournal(database);
   try{
    const tasks=journal.db.prepare("SELECT t.id,e.receivedAt FROM agent_tasks t JOIN agent_events e ON e.id=t.endEventId WHERE t.state='completed' AND e.receivedAt>=? ORDER BY e.sequence").all(policy.enabledAt) as {id:string}[];
    for(const {id} of tasks){
     if(closed||!policy.enabled)break;
     const records=await store.list<any>('finding');
     if(records.some(r=>r.data.taskId===id&&['automatic-request-explanation','request-behavior-explanation'].includes(r.data.type)))continue;
     // No overwrite, and no stale-lock removal: an uncertain attempt must not be repeated.
     const claims=directory+'/automatic-claims';await fs.mkdir(claims,{recursive:true});let claim;
     try{claim=await fs.open(claims+'/'+id,'wx',0o600);}catch(e:any){if(e.code==='EEXIST')continue;throw e;}await claim.close();
     try{
      if(create)await processAutomaticTask(journal,directory,id,policy.maxInputTokens,create);
      else await explanationJob({action:'automatic',database,directory,projectRoot,taskId:id,maxInputTokens:policy.maxInputTokens});
     }catch{await status(id,'failed','Automatic explanation failed. Check the connected account and saved generation details. No automatic retry was made.');}
    }
   }finally{journal.close();}
  }while(dirty&&!closed&&policy.enabled);}catch{/* A future change notification may retry discovery, never a claimed task. */}finally{running=false;}
 };
 return {notify:()=>{void run();},close:()=>{closed=true;}};
}

export async function processAutomaticTask(journal:ChangeJournal,directory:string,id:string,maxInputTokens:number,create:(journal:ChangeJournal)=>RequestExplainer){
 const store=new Store(directory);
 const status=async(state:string,message='')=>store.put('finding',{type:'automatic-request-explanation',taskId:id,status:state,message,updatedAt:new Date().toISOString()});
      const task=new RequestHistory(journal).inspect(id);
      if(task.net.status!=='available'||task.net.scopeChanges.length||task.net.files.some(f=>f.status!=='exact')){await status('skipped','Automatic explanation skipped: the complete request diff is unavailable.');return;}
      if(!task.net.files.length){await status('skipped','No net code changes to explain.');return;}
      await status('preparing');const explainer=create(journal);const plan=await explainer.prepare(id,false);
      if(plan.inputBudget>maxInputTokens){await status('skipped',`Explanation needs ${plan.inputBudget.toLocaleString()} estimated input tokens, above the automatic limit of ${maxInputTokens.toLocaleString()}. No inference was sent.`);return;}
      await status('generating');await explainer.generate(id,plan.receiptId,'project-automatic-explanations-consent');await status('done');
}
