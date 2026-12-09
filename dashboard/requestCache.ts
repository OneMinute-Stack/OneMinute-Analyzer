/** Bounded, memory-only GET cache. Mutations never pass through this cache. */
type Entry={value?:any;ready:boolean;expires:number;pending?:Promise<any>};
const entries=new Map<string,Entry>();
const TTL=60_000,MAX=80;
export function peekRequest(url:string){const e=entries.get(url);return e?.ready?e.value:undefined;}
export function invalidateRequest(url:string){entries.delete(url);}
export function invalidateTask(id:string){for(const url of entries.keys())if(url===`/api/tasks/${id}`||url.startsWith(`/api/tasks/${id}/`))entries.delete(url);}
export function cachedRequest(url:string):Promise<any>{
 const old=entries.get(url);
 if(old?.pending)return old.pending;
 if(old?.ready&&old.expires>Date.now()){entries.delete(url);entries.set(url,old);return Promise.resolve(old.value);}
 const entry:Entry={ready:old?.ready??false,value:old?.value,expires:0};
 entries.set(url,entry);
 const pending=fetch(url).then(async response=>{const data=await response.json();if(!response.ok)throw Error(data.error??'Unable to load captured requests.');
  if(entries.get(url)===entry){entry.value=data;entry.ready=true;entry.expires=Date.now()+TTL;}
  return data;
 }).catch(error=>{if(entries.get(url)===entry)entries.delete(url);throw error;}).finally(()=>{entry.pending=undefined;});
 entry.pending=pending;
 while(entries.size>MAX)entries.delete(entries.keys().next().value!);
 return pending;
}
export function storeRequest(url:string,value:any){entries.delete(url);entries.set(url,{ready:true,value,expires:Date.now()+TTL});while(entries.size>MAX)entries.delete(entries.keys().next().value!);}
