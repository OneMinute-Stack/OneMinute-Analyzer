import {connectedChatProvider,nativeSignedIn,harnessStatus,runHarness,chatModelAllowed,type ChatProvider} from '../../chat-harness.js';
import {estimateTokens} from '../../inference/tokens.js';
import type {Provider} from './types.js';
export async function activeExplanationProvider(root:string,select=connectedChatProvider){
 const provider=await select(root);
 return createNativeExplanationProvider(provider);
}
export function createNativeExplanationProvider(provider:ChatProvider,dependencies={signedIn:nativeSignedIn,status:harnessStatus,run:runHarness}){
 const model=provider==='claude'?'haiku':'gpt-6-luna';
 const label=provider==='claude'?'Claude':'ChatGPT through Codex';
 const cloud:Provider & {verifyModel():Promise<void>}={
  id:`native-${provider}`,location:'cloud',billingMode:'native-subscription',implementationVersion:'native-explanation-2',
  settings:{provider,model,tools:false,inputBudgetScope:'prepared-context',nativeUsageCap:'unsupported',outputTokenCap:'unsupported'},enforcesTokenLimits:false,
  getModelLimits:async()=>({contextTokens:131072,inputOverheadTokens:4096,maxOutputTokens:4096}),
  async verifyModel(){
   const status=await dependencies.status(provider);
   if(!status.available)throw Error(status.message);
   if(!await dependencies.signedIn(provider))throw Error(`${label} is no longer connected. Connect it before generating an explanation.`);
  },
  async generate(request){
   if(request.model!==model)throw Error('Explanation model selection changed. Prepare a new explanation.');
   await cloud.verifyModel();
   if(estimateTokens(request,model).safetyBound>(request.maxInputTokens??122880))throw Error('Explanation exceeds its input budget. No inference was sent.');
   const instructions=request.messages.filter(m=>m.role==='system').map(m=>m.content).join('\n\n')+'\nReturn only a JSON object matching this schema, without markdown fences:\n'+JSON.stringify(request.schema);
   const signal=AbortSignal.any([AbortSignal.timeout(request.timeoutMs??120000),...(request.signal?[request.signal]:[])]);
   const result=await dependencies.run(provider,JSON.stringify(request.messages.filter(m=>m.role!=='system')),signal,()=>{},instructions);
   if(!chatModelAllowed(provider,result.model))throw Error('Unexpected explanation model. No retry was made.');
   return {model:request.model,data:JSON.parse(result.answer),usage:result.counts};
  },
 };
 return {cloud,model,label};
}
