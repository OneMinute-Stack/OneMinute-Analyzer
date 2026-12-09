import {watch,realpathSync,type FSWatcher} from 'node:fs';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import type {ServerResponse} from 'node:http';
import Database from 'better-sqlite3';

/** One filesystem-driven feed shared by dashboard clients. No task/diff polling. */
export function taskEvents(database:string,records:string){
 const listeners=new Set<()=>void>();
 const clients=new Set<ServerResponse>();let watcher:FSWatcher|undefined,recordWatcher:FSWatcher|undefined,walWatcher:FSWatcher|undefined,timer:NodeJS.Timeout|undefined;
 let previous='',latest:{versions:Record<string,string>;journal:string;sessions:number}={versions:{},journal:'',sessions:0};const pendingUsage=new Set<string>();
 const send=(event:string,data:unknown,target?:ServerResponse)=>{const body=`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;for(const res of target?[target]:clients){if(!res.destroyed)res.write(body);}};
 const manifest=()=>{
  let db:Database.Database|undefined;
  try{
   db=new Database(database,{readonly:true,fileMustExist:true});
   const exists=(name:string)=>!!db!.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(name);
   const versions:Record<string,string>={};
   if(exists('agent_tasks')){
    const titles=exists('agent_request_titles');
    const rows=db.prepare(`SELECT t.id,t.state,t.endCursor,t.boundaryQuality,COALESCE((SELECT MAX(a.id) FROM agent_associations a WHERE a.taskId=t.id),0) AS watermark${titles?",(SELECT title FROM agent_request_titles x WHERE x.sessionId=t.sessionId AND x.turnId=t.turnId) AS title":''} FROM agent_tasks t`).all() as {id:string}[];
    for(const row of rows)versions[row.id]=JSON.stringify(row);
   }
   return {versions,journal:JSON.stringify(db.prepare('SELECT MAX(id) AS cursor FROM changes').get()),sessions:exists('agent_events')?(db.prepare('SELECT COALESCE(MAX(sequence),0) AS value FROM agent_events').get() as {value:number}).value:0};
  }catch{return {versions:{},journal:'',sessions:0};}finally{db?.close();}
 };
 const flush=async()=>{
  timer=undefined;if(!clients.size&&!listeners.size)return;
  const next=manifest(),key=JSON.stringify(next);
  if(key!==previous){previous=key;latest=next;send('tasks',next);for(const listener of listeners)listener();}
  const names=[...pendingUsage];pendingUsage.clear();const ids=new Set<string>();
  for(const file of names){try{const record=JSON.parse(await readFile(path.join(records,'finding',file),'utf8'));if(typeof record.data?.taskId==='string')ids.add(record.data.taskId);}catch{/* A later write event retries incomplete files. */}}
  if(ids.size)send('usage',{taskIds:[...ids]});
 };
 const watchWal=()=>{if(walWatcher)return;try{walWatcher=watch(database+'-wal',event=>{if(event==='rename'){walWatcher?.close();walWatcher=undefined;}changed(path.basename(database)+'-wal');});walWatcher.on('error',()=>{walWatcher?.close();walWatcher=undefined;});}catch{/* The directory watcher attaches when the WAL is created. */}};
 const changed=(name:string|null)=>{
  if(!name)return;
  if(path.basename(name)===path.basename(database)+'-wal')watchWal();
  if(name.includes(`${path.sep}finding${path.sep}`)&&/^finding-[a-f0-9]{64}\.json$/.test(path.basename(name)))pendingUsage.add(path.basename(name));
  if(!pendingUsage.size&&path.basename(name)!==path.basename(database)&&path.basename(name)!==path.basename(database)+'-wal')return;
  if(!timer)timer=setTimeout(()=>void flush(),400);
 };
 const stop=()=>{walWatcher?.close();walWatcher=undefined;watcher?.close();watcher=undefined;recordWatcher?.close();recordWatcher=undefined;if(timer)clearTimeout(timer);timer=undefined;pendingUsage.clear();};
 const start=()=>{
   if(!clients.size&&!listeners.size){
    try{watcher=watch(realpathSync(path.dirname(database)),{recursive:false},(_event,name)=>changed(name?.toString()??null));watcher.on('error',()=>{for(const client of clients)client.end();stop();});}catch{/* Initial data still works; reconnect can attach once storage exists. */}
    {
     try{recordWatcher=watch(realpathSync(records),{recursive:true},(_event,name)=>changed(path.join('records',name?.toString()??'')));recordWatcher.on('error',()=>recordWatcher?.close());}catch{/* Optional records directory may not exist yet. */}
    }
    watchWal();
    latest=manifest();previous=JSON.stringify(latest);
   }
 };
 return {
  settingsChanged(){send('settings',{});},
  subscribe(listener:()=>void){start();listeners.add(listener);listener();return()=>{listeners.delete(listener);if(!clients.size&&!listeners.size)stop();};},
  connect(res:ServerResponse){
   start();
   clients.add(res);res.writeHead(200,{'Content-Type':'text/event-stream','Connection':'keep-alive','Cache-Control':'no-cache, no-transform'});res.flushHeaders();res.write('retry: 3000\n\n');send('tasks',latest,res);
   res.on('close',()=>{clients.delete(res);if(!clients.size&&!listeners.size)stop();});
  },
  close(){for(const res of clients)res.end();clients.clear();listeners.clear();stop();},
 };
}
