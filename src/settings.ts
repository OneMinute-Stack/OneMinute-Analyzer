import Database from 'better-sqlite3';
import {stat} from 'node:fs/promises';
import {chatGPTSessionSummaries} from './chatgpt/cli.js';
const quote=(s:string)=>'"'+s.replaceAll('"','""')+'"';
async function bytes(file:string){try{return (await stat(file)).size;}catch(e:any){if(e.code==='ENOENT')return 0;throw e;}}
export async function settingsData(filename:string|undefined,table?:string,offset=0){
 if(!Number.isSafeInteger(offset)||offset<0||offset>1000000)throw Error('Invalid offset');
 if(table){
   if(!filename)throw Error('Journal unavailable');
   const db=new Database(filename,{readonly:true,fileMustExist:true});
   try{
     if(!db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name=? AND name NOT LIKE 'sqlite_%'").get(table))throw Error('Unknown table');
     const columns=(db.prepare(`PRAGMA table_info(${quote(table)})`).all() as {name:string}[]).map(c=>c.name);
     const hidden=(name:string)=>/payload|secret|token|password|credential|authorization|evidence/i.test(name)||(table==='metadata'&&name==='value');
     const expressions=columns.map(c=>hidden(c)?`'[protected content]' AS ${quote(c)}`:`CASE WHEN typeof(${quote(c)})='blob' THEN '[binary content]' WHEN length(CAST(${quote(c)} AS TEXT))>1000 THEN substr(CAST(${quote(c)} AS TEXT),1,1000)||'…' ELSE ${quote(c)} END AS ${quote(c)}`);
     const count=(db.prepare(`SELECT count(*) AS n FROM ${quote(table)}`).get() as {n:number}).n;
     const pk=(db.prepare(`PRAGMA table_info(${quote(table)})`).all() as {name:string;pk:number}[]).filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>quote(c.name));
     const rows=db.prepare(`SELECT ${expressions.join(',')} FROM ${quote(table)} ORDER BY ${pk.length?pk.join(','):'rowid'} LIMIT 50 OFFSET ?`).all(offset);
     return {table,columns,rows,count,offset,pageSize:50};
   }finally{db.close();}
 }
 let accounts:any[]=[],accountError:string|null=null;
 try{accounts=await chatGPTSessionSummaries();}catch{accountError='Protected ChatGPT session storage could not be read.';}
 if(!filename||!(await bytes(filename)))return {accounts,accountError,database:null,agentSessions:[]};
 const db=new Database(filename,{readonly:true,fileMustExist:true});
 try{
   const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {name:string}[];
   const tableMetadata=tables.map(({name})=>{
     const columns=db.prepare(`PRAGMA table_info(${quote(name)})`).all() as {name:string;type:string;pk:number}[];
     return {name,rowCount:(db.prepare(`SELECT count(*) AS n FROM ${quote(name)}`).get() as {n:number}).n,
       columnCount:columns.length,primaryKey:columns.filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>c.name),
       indexCount:db.prepare(`PRAGMA index_list(${quote(name)})`).all().length};
   });
   const agentSessions=tables.some(t=>t.name==='agent_events')?db.prepare(`SELECT installationId,sessionId,json_extract(payload,'$.provider') AS provider, max(receivedAt) AS lastObserved, count(*) AS events FROM agent_events WHERE sessionId IS NOT NULL GROUP BY installationId,sessionId ORDER BY lastObserved DESC LIMIT 50`).all():[];
   const mainBytes=await bytes(filename),walBytes=await bytes(filename+'-wal'),shmBytes=await bytes(filename+'-shm');
   return {accounts,accountError,agentSessions,database:{name:'Project revision journal',mainBytes,walBytes,shmBytes,totalBytes:mainBytes+walBytes+shmBytes,tables:tableMetadata}};
 }finally{db.close();}
}
