import {parentPort,workerData} from 'node:worker_threads';
import {ChangeJournal} from '../changes/store.js';
import {RequestExplainer} from './request.js';
import {processAutomaticTask} from './automatic.js';
import type {ExplanationJob} from './job.js';
const job=workerData as ExplanationJob;
let journal:ChangeJournal|undefined;
try{
 journal=new ChangeJournal(job.database);
 const explainer=new RequestExplainer(journal,job.directory,job.projectRoot);
 const result=job.action==='question'?await explainer.askCode(job.taskId,job.question!):job.action==='automatic'?await processAutomaticTask(journal,job.directory,job.taskId,job.maxInputTokens!,()=>explainer):job.action==='prepare'?await explainer.prepare(job.taskId):job.action==='generate'?await explainer.generate(job.taskId,job.receiptId!):await explainer.saved(job.taskId);
 parentPort!.postMessage({result});
}catch(e){parentPort!.postMessage({error:(e as Error).message});}finally{journal?.close();}
