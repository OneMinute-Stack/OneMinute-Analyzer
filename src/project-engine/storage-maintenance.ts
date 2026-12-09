import type Database from 'better-sqlite3';
import {statSync} from 'node:fs';
export const GRAPH_WAL_LIMIT=8*1024*1024;
/** Only after graph publication, never on idle reads. Never wait for another reader/writer. */
export function maintainGraphStorage(db:Database.Database){
 if(db.inTransaction)return {deferred:true};
 const incremental=db.pragma('auto_vacuum',{simple:true})===2;
 const free=Number(db.pragma('freelist_count',{simple:true}));
 const timeout=Number(db.pragma('busy_timeout',{simple:true}));
 try{
  db.pragma('busy_timeout=0');
  if(incremental&&free>256)db.pragma('incremental_vacuum(256)');
  let bytes=0;try{bytes=statSync(db.name+'-wal').size;}catch{}
  if(bytes>GRAPH_WAL_LIMIT){
   const checkpoint=db.pragma('wal_checkpoint(PASSIVE)') as {busy:number;log:number;checkpointed:number}[];
   if(checkpoint[0]?.log===checkpoint[0]?.checkpointed)db.pragma('wal_checkpoint(TRUNCATE)');
  }
  return {deferred:false,reclamationPending:!incremental&&free>1024};
 }catch(error:any){if(error.code==='SQLITE_BUSY'||error.code==='SQLITE_LOCKED')return {deferred:true};throw error;}
 finally{db.pragma(`busy_timeout=${timeout}`);}
}
/** Explicit one-time maintenance for legacy databases; not called from tasks or refresh loops.
 * SQLite VACUUM is transactional. Existing readers/writers defer it, never replace a live DB file.
 */
export function reclaimLegacyGraphStorage(db:Database.Database){
 if(db.inTransaction)throw Error('Reclamation requires an idle connection');
 if(db.pragma('auto_vacuum',{simple:true})===2)return {converted:false};
 const timeout=Number(db.pragma('busy_timeout',{simple:true}));
 try{
  db.pragma('busy_timeout=0');
  const check=db.pragma('wal_checkpoint(TRUNCATE)') as {busy:number}[];
  if(check[0]?.busy)throw Error('Storage reclamation deferred: active SQLite reader or writer');
  db.pragma('auto_vacuum=INCREMENTAL');
  db.exec('VACUUM');
  db.pragma('wal_checkpoint(TRUNCATE)');
  return {converted:true};
 }finally{db.pragma(`busy_timeout=${timeout}`);}
}
