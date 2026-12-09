import fs from 'node:fs/promises';
import path from 'node:path';
export const RECOMMENDED_INPUT_LIMIT=32000;
export const MIN_INPUT_LIMIT=1000;
export const MAX_INPUT_LIMIT=131072;
export async function explanationPolicy(root:string){
 try{return JSON.parse(await fs.readFile(path.join(root,'.oneminute/automatic-explanations.json'),'utf8'));}
 catch(e:any){if(e.code!=='ENOENT')throw e;return persistPolicy(root,{enabled:true,enabledAt:new Date().toISOString(),maxInputTokens:RECOMMENDED_INPUT_LIMIT});}
}
export async function saveInputLimit(root:string,maxInputTokens:unknown){
 if(!Number.isSafeInteger(maxInputTokens)||(maxInputTokens as number)<MIN_INPUT_LIMIT||(maxInputTokens as number)>MAX_INPUT_LIMIT)throw Error(`Enter a whole number from ${MIN_INPUT_LIMIT.toLocaleString()} to ${MAX_INPUT_LIMIT.toLocaleString()}.`);
 const policy={...await explanationPolicy(root),maxInputTokens};
 return persistPolicy(root,policy);
}
async function persistPolicy(root:string,policy:any){
 const file=path.join(root,'.oneminute/automatic-explanations.json');await fs.mkdir(path.dirname(file),{recursive:true});
 const temporary=file+'.'+crypto.randomUUID()+'.tmp';
 try{await fs.writeFile(temporary,JSON.stringify(policy,null,2)+'\n',{mode:0o600});await fs.rename(temporary,file);}finally{await fs.rm(temporary,{force:true});}
 return policy;
}
export async function saveAutoApproval(root:string,enabled:unknown){
 if(typeof enabled!=='boolean')throw Error('Auto-approval must be on or off.');
 const previous=await explanationPolicy(root);
 return persistPolicy(root,{...previous,enabled,enabledAt:enabled&&!previous.enabled?new Date().toISOString():previous.enabledAt??new Date().toISOString()});
}

export async function enforceInputLimit(root:string,inputBudget:number){
 const policy=await explanationPolicy(root);const limit=policy.maxInputTokens??RECOMMENDED_INPUT_LIMIT;
 if(!Number.isSafeInteger(limit)||limit<MIN_INPUT_LIMIT||limit>MAX_INPUT_LIMIT)throw Error('Invalid OneMinute Analyzer token limit. Update it in Settings.');
 if(inputBudget>limit)throw Error(`This task needs ${inputBudget.toLocaleString()} estimated input tokens, above your ${limit.toLocaleString()} limit. No inference was sent. Adjust the limit in Settings.`);
}
