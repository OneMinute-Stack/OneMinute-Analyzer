import Database from 'better-sqlite3';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import type {ChangeJournal} from './store.js';
import {SnapshotReader} from './snapshots.js';
import {maintainGraphStorage} from '../project-engine/storage-maintenance.js';

export const RECENT_HISTORY = 256;
/** Run under the existing explanation-store lock. The journal writer lock also
 * serializes semantic publication. Unknown/corrupt reference storage aborts GC. */
export function pruneHistory(journal:ChangeJournal, artifacts:string, recent=RECENT_HISTORY) {
  if(!Number.isSafeInteger(recent)||recent<1)throw Error('Invalid history window');
  const db=journal.db;
  const result=db.transaction(()=>{
    const has=(table:string)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table);
    const snapshots=new Set<number>(),revisions=new Set<number>(),changes=new Set<number>(),hashes=new Set<string>();
    const visit=(value:unknown,key='')=>{
      if(typeof value==='number'&&Number.isSafeInteger(value)&&value>0){
        if(/^(?:baseSnapshotId|snapshotId|observationId)$/.test(key))snapshots.add(value);
        if(/^(?:revision|revisionId|previousRevisionId|currentRevisionId|sourceRevisionId)$/.test(key))revisions.add(value);
        if(key==='changeId')changes.add(value);
      } else if(typeof value==='string'&&/^[a-f0-9]{64}$/.test(value))hashes.add(value);
      else if(Array.isArray(value))for(const item of value)visit(item,key.replace(/Ids$/,'Id'));
      else if(value&&typeof value==='object')for(const [name,item] of Object.entries(value))visit(item,name);
    };
    const knowledge=path.join(path.dirname(journal.filename),'knowledge.sqlite');
    if(existsSync(knowledge)){
      const store=new Database(knowledge,{readonly:true,fileMustExist:true});
      try {
        for(const table of ['semantic_versions','knowledge_citations','knowledge_assessments','knowledge_graphs'])
          if(store.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table))
            for(const row of store.prepare(`SELECT json FROM ${table}`).all() as {json:string}[])visit(JSON.parse(row.json));
      }finally{store.close();}
    }
    const walk=(directory:string)=>{
      if(!existsSync(directory))return;
      for(const entry of readdirSync(directory,{withFileTypes:true})){
        if(entry.isSymbolicLink())throw Error('Retention cannot inspect a symlinked evidence store');
        const file=path.join(directory,entry.name);
        if(entry.isDirectory())walk(file);
        else if(entry.isFile()&&entry.name.endsWith('.json'))visit(JSON.parse(readFileSync(file,'utf8')));
      }
    };
    walk(artifacts);
    db.exec(`CREATE TEMP TABLE retain_snapshots(id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE retain_revisions(id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE retain_changes(id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE retain_hashes(hash TEXT PRIMARY KEY);`);
    for(const [table,values] of [['retain_snapshots',snapshots],['retain_revisions',revisions],['retain_changes',changes],['retain_hashes',hashes]] as const){
      const insert=db.prepare(`INSERT OR IGNORE INTO ${table} VALUES (?)`);
      for(const value of values)insert.run(value);
    }
    db.prepare('INSERT OR IGNORE INTO retain_snapshots SELECT id FROM observations ORDER BY id DESC LIMIT ?').run(recent);
    db.prepare('INSERT OR IGNORE INTO retain_changes SELECT id FROM changes ORDER BY id DESC LIMIT ?').run(recent);
    db.exec('INSERT OR IGNORE INTO retain_snapshots SELECT observationId FROM event_snapshots');
    if(has('agent_associations'))db.exec('INSERT OR IGNORE INTO retain_changes SELECT changeId FROM agent_associations');
    if(has('agent_tasks'))db.exec(`INSERT OR IGNORE INTO retain_changes SELECT c.id FROM changes c WHERE EXISTS
      (SELECT 1 FROM agent_tasks t WHERE c.id>t.startCursor AND (t.endCursor IS NULL OR c.id<=t.endCursor))`);
    db.exec('INSERT OR IGNORE INTO retain_snapshots SELECT observationId FROM observation_changes WHERE changeId IN (SELECT id FROM retain_changes)');
    // Rebase only across gaps. Never delete a delta needed by a surviving snapshot.
    const rows=db.prepare('SELECT id,parentId FROM observations ORDER BY id').all() as {id:number;parentId:number|null}[];
    const keep=new Set((db.prepare('SELECT id FROM retain_snapshots').all() as {id:number}[]).map(r=>r.id));
    const reader=new SnapshotReader(journal),rebases=[];
    let previous:number|null=null;
    for(const row of rows)if(keep.has(row.id)){
      if(row.parentId!==previous || previous===null)rebases.push(reader.inspectSnapshot(row.id));
      previous=row.id;
    }
    for(const snapshot of rebases){
      db.prepare('DELETE FROM snapshot_entries WHERE observationId=?').run(snapshot.id);
      const insert=db.prepare('INSERT INTO snapshot_entries VALUES (?,?,?,?)');
      for(const file of snapshot.files)insert.run(snapshot.id,file.path,file.revisionId,file.status);
      db.prepare('UPDATE observations SET checkpoint=1 WHERE id=?').run(snapshot.id);
    }
    previous=null;
    for(const row of rows)if(keep.has(row.id)){
      db.prepare('UPDATE observations SET parentId=? WHERE id=?').run(previous,row.id);previous=row.id;
    }
    db.exec(`DELETE FROM observation_changes WHERE changeId NOT IN (SELECT id FROM retain_changes);
      DELETE FROM changes WHERE id NOT IN (SELECT id FROM retain_changes);
      DELETE FROM snapshot_entries WHERE observationId NOT IN (SELECT id FROM retain_snapshots);
      UPDATE observations SET parentId=NULL WHERE id NOT IN (SELECT id FROM retain_snapshots);
      DELETE FROM observations WHERE id NOT IN (SELECT id FROM retain_snapshots);
      UPDATE files SET revision=NULL,hash=NULL,identity=NULL WHERE scoped=0;
      UPDATE snapshot_head SET revisionId=NULL WHERE status='excluded';
      INSERT OR IGNORE INTO retain_revisions SELECT revision FROM files WHERE revision IS NOT NULL;
      INSERT OR IGNORE INTO retain_revisions SELECT revisionId FROM snapshot_head WHERE revisionId IS NOT NULL;
      INSERT OR IGNORE INTO retain_revisions SELECT revisionId FROM snapshot_entries WHERE revisionId IS NOT NULL;
      INSERT OR IGNORE INTO retain_revisions SELECT previousRevisionId FROM changes WHERE previousRevisionId IS NOT NULL;
      INSERT OR IGNORE INTO retain_revisions SELECT currentRevisionId FROM changes WHERE currentRevisionId IS NOT NULL;
      UPDATE revisions SET previousRevisionId=NULL WHERE previousRevisionId NOT IN (SELECT id FROM retain_revisions);
      DELETE FROM revisions WHERE id NOT IN (SELECT id FROM retain_revisions);
      INSERT OR IGNORE INTO retain_hashes SELECT hash FROM revisions;
      INSERT OR IGNORE INTO retain_hashes SELECT hash FROM files WHERE hash IS NOT NULL;`);
    if(has('native_graph_blobs'))db.exec('INSERT OR IGNORE INTO retain_hashes SELECT hash FROM native_graph_blobs');
    const blobs=db.prepare('DELETE FROM blobs WHERE hash NOT IN (SELECT hash FROM retain_hashes)').run().changes;
    db.exec(`DELETE FROM observation_coverage WHERE hash NOT IN (SELECT json_extract(coverage,'$.ref') FROM observations);
      DROP TABLE retain_snapshots; DROP TABLE retain_revisions; DROP TABLE retain_changes; DROP TABLE retain_hashes;`);
    journal.setMetadata('historyRetention',JSON.stringify({recent,observationsRemoved:rows.length-keep.size,blobsRemoved:blobs,at:new Date().toISOString()}));
    return {observationsRemoved:rows.length-keep.size,blobsRemoved:blobs};
  }).immediate();
  maintainGraphStorage(db);
  return result;
}
