import {invalidateRequest,invalidateTask} from './requestCache.js';
type Tasks={versions:Record<string,string>;journal:string;sessions:number};
type Listener={settings?:()=>void;tasks?:(data:Tasks)=>void;usage?:(taskIds:string[])=>void};
let stream:EventSource|undefined,latest:Tasks|undefined;const listeners=new Set<Listener>();
export function subscribeTasks(listener:Listener){
 listeners.add(listener);
 if(!stream){
  stream=new EventSource('/api/task-events');
  stream.addEventListener('tasks',event=>{const next:Tasks=JSON.parse((event as MessageEvent).data);if(latest){for(const id of new Set([...Object.keys(latest.versions),...Object.keys(next.versions)]))if(latest.versions[id]!==next.versions[id])invalidateTask(id);if(latest.journal!==next.journal||JSON.stringify(latest.versions)!==JSON.stringify(next.versions))invalidateRequest('/api/tasks');}latest=next;for(const item of listeners)item.tasks?.(latest!);});
  stream.addEventListener('settings',()=>{invalidateRequest('/api/tasks');for(const item of listeners)item.settings?.();});
  stream.addEventListener('usage',event=>{const data=JSON.parse((event as MessageEvent).data);for(const id of data.taskIds)invalidateTask(id);for(const item of listeners)item.usage?.(data.taskIds);});
 }else if(latest)listener.tasks?.(latest);
 return()=>{listeners.delete(listener);if(!listeners.size){stream?.close();stream=undefined;}};
}
