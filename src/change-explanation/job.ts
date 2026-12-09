import {runtimeFile} from '../runtime-paths.js';
import {Worker} from 'node:worker_threads';
export const jobIdleListeners=new Set<()=>void>();
let activeJobs=0;
let maintenance:Promise<unknown>|undefined;
export async function maintainChatHistory<T>(work:()=>Promise<T>):Promise<T|undefined>{
 if(activeJobs||maintenance)return undefined;
 const pending=work();maintenance=pending;try{return await pending;}finally{maintenance=undefined;}
}
export type ExplanationJob={action:'prepare'|'generate'|'saved'|'automatic'|'question';database:string;directory:string;projectRoot:string;taskId:string;receiptId?:string;maxInputTokens?:number;question?:Parameters<import('./request.js').RequestExplainer['askCode']>[1]};
/** CPU-heavy diff/source preparation cannot occupy the dashboard event loop. */
export async function explanationJob(job:ExplanationJob):Promise<any>{
 while(maintenance)await maintenance.catch(()=>{});
 activeJobs++;
 try{return await new Promise((resolve,reject)=>{
  const worker=new Worker(runtimeFile('./change-explanation/worker.js'),{workerData:job});let settled=false;
  const finish=(error:Error|null,value?:unknown)=>{if(settled)return;settled=true;clearTimeout(timer);void worker.terminate();if(error)reject(error);else resolve(value);};
  const timer=setTimeout(()=>finish(Error('Explanation processing timed out. No automatic retry was made.')),180000);
  worker.once('message',message=>finish(message.error?Error(message.error):null,message.result));
  worker.once('error',error=>finish(error));worker.once('exit',code=>{if(!settled)finish(Error(`Explanation worker stopped (${code}). No automatic retry was made.`));});
 });}finally{activeJobs--;if(!activeJobs)for(const listener of jobIdleListeners)listener();}
}
