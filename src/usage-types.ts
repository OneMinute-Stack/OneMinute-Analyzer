export const tokenFields=['inputTokens','cachedInputTokens','uncachedInputTokens','cacheWriteTokens','outputTokens','reasoningTokens','totalTokens'] as const;
export type TokenField=typeof tokenFields[number];
export type Counts=Partial<Record<TokenField,number>>;
export type UsageEntry={id:string;day:string;agent:string;model:string;category?:'code-explanation'|'chatbot'|'other';counts?:Counts;request?:boolean;hasUsage?:boolean};
export type UsageTotals={requests:number;unreportedRequests:number;samples:number;values:Record<TokenField,number>;reported:Record<TokenField,number>};
export const emptyTotals=():UsageTotals=>({requests:0,unreportedRequests:0,samples:0,values:Object.fromEntries(tokenFields.map(k=>[k,0])) as any,reported:Object.fromEntries(tokenFields.map(k=>[k,0])) as any});
export function mergeTotals(target:UsageTotals,source:UsageTotals,sign=1){
 for(const k of ['requests','unreportedRequests','samples'] as const)target[k]+=sign*source[k];
 for(const k of tokenFields){target.values[k]+=sign*source.values[k];target.reported[k]+=sign*source.reported[k];}
 return target;
}
export function entryTotals(entry:UsageEntry){const t=emptyTotals();t.requests=entry.request?1:0;t.unreportedRequests=entry.request&&!entry.hasUsage?1:0;t.samples=entry.counts?1:0;for(const k of tokenFields)if(entry.counts?.[k]!==undefined){t.values[k]=entry.counts[k]!;t.reported[k]=1;}return t;}
