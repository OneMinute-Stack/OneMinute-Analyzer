import {dashboardChatGPTSignIn} from './cli.js';
export type SignInStatus={state:'idle'|'pending'|'connected'|'failed';url?:string;error?:string};
/** One pending browser authorization per server; existing settings events carry completion. */
export function dashboardSignIn(notify:()=>void,authenticate=dashboardChatGPTSignIn){
 let status:SignInStatus={state:'idle'},running:Promise<void>|undefined,ready:Promise<string>|undefined,controller:AbortController|undefined;
 return {
  status:()=>({...status}),
  start(){
   if(running)return ready!;
   controller=new AbortController();const signal=controller.signal;
   let resolve!:(url:string)=>void,reject!:(error:Error)=>void;
   ready=new Promise<string>((yes,no)=>{resolve=yes;reject=no;});
   status={state:'pending'};
   running=Promise.resolve().then(()=>authenticate(url=>{
    const target=new URL(url);
    if(target.origin!=='https://auth.openai.com')throw Error('Unexpected authorization destination.');
    status={state:'pending',url};resolve(url);notify();
   },signal)).then(()=>{status={state:'connected'};}).catch(()=>{
    const error=signal.aborted?'Sign-in cancelled.':'Sign-in could not be completed. Please try again.';
    status=signal.aborted?{state:'idle'}:{state:'failed',error};reject(Error(error));
   }).finally(()=>{running=undefined;notify();});
   notify();return ready;
  },
  cancel(){controller?.abort();},
  close(){controller?.abort();},
 };
}
