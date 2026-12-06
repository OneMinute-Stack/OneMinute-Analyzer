import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,stat,readFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import Database from 'better-sqlite3';
import {ChangeJournal} from '../src/changes/store.js';
import {NativeProjectIndex} from '../src/project-engine/store.js';
import {encodeGraphValue,decodeGraphValue} from '../src/project-engine/storage-codec.js';
import {maintainGraphStorage,reclaimLegacyGraphStorage,GRAPH_WAL_LIMIT} from '../src/project-engine/storage-maintenance.js';
const checksum=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
async function fixture(t:import('node:test').TestContext){
 const dir=await mkdtemp(path.join(tmpdir(),'oma-storage-')),root=path.join(dir,'project');await mkdir(root);
 await writeFile(path.join(root,'a.ts'),'export function a(){return external();}\n');
 await writeFile(path.join(root,'b.ts'),"import {a} from './a'; export function b(){return a();}\n");
 const journal=new ChangeJournal(path.join(dir,'journal.sqlite'),false),index=new NativeProjectIndex(journal,root);
 t.after(async()=>{index.close();if(journal.db.open)journal.close();await rm(dir,{recursive:true,force:true});});return {root,journal,index};
}
test('dictionary/compression round trips repeated metadata, unicode, qualifications and prototype-like keys',()=>{
 const value=JSON.parse('{"__proto__":{"safe":true},"evidence":[{"file":"same.ts","hash":"abc","qualification":"unresolved: λ"},{"file":"same.ts","hash":"abc","qualification":"unresolved: λ"}]}');
 assert.deepEqual(decodeGraphValue(encodeGraphValue(value)),value);
 assert.deepEqual(decodeGraphValue(JSON.stringify(value)),value);
 assert.throws(()=>decodeGraphValue(Buffer.from('broken')));
});
async function manifest(index:NativeProjectIndex){return JSON.parse(await readFile(path.join(index.storageDirectory,'current.json'),'utf8'));}
test('single-file changes reuse immutable facts; idle refresh writes neither files nor SQL',async t=>{
 const {root,journal,index}=await fixture(t);await index.refresh();
 const before=await manifest(index),unchanged=path.join(index.storageDirectory,'extraction',before.facts['b.ts'].checksum+'.bin'),original=await stat(unchanged);
 await writeFile(path.join(root,'a.ts'),'export function a(){return external(2);}',);await index.refresh();
 assert.equal(index.lastWrite.cacheUpserts,1);assert.equal(index.lastWrite.cacheDeletes,0);
 assert.deepEqual(await stat(unchanged),original);
 const sql=journal.db.prepare('SELECT total_changes() n').get(),pointer=await stat(path.join(index.storageDirectory,'current.json'));
 await index.refresh();assert.deepEqual(journal.db.prepare('SELECT total_changes() n').get(),sql);
 assert.deepEqual(await stat(path.join(index.storageDirectory,'current.json')),pointer);
 await rm(path.join(root,'a.ts'));await index.refresh();assert.equal(index.lastWrite.cacheDeletes,1);assert.equal(index.lastWrite.cacheUpserts,0);
 for(const table of ['native_graph_checkpoint','native_extraction_cache','native_community_cache'])assert.equal((journal.db.prepare(`SELECT count(*) n FROM ${table}`).get() as any).n,0);
 assert.equal(journal.db.prepare("SELECT name FROM sqlite_master WHERE name='native_syntax_cache'").get(),undefined);
});
test('SQLite migration preserves graph, evidence, facts and history and fences legacy writers',async t=>{
 const {root,journal,index}=await fixture(t);const initial=await index.refresh(),m=await manifest(index);
 const payload=await readFile(path.join(index.storageDirectory,'checkpoints',m.checkpoint+'.bin')),decoded=decodeGraphValue(payload);
 const facts=await Promise.all(Object.entries(m.facts).map(async([file,r]:any)=>({file,...r,payload:await readFile(path.join(index.storageDirectory,'extraction',r.checksum+'.bin'))})));
 index.close();
 for(const row of journal.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'native_%'").all() as any[])journal.db.exec(`DROP TRIGGER ${row.name}`);
 journal.db.exec('UPDATE native_graph_identity SET schema_version=2');
 journal.db.prepare('INSERT INTO native_graph_checkpoint VALUES (1,?,?,?,?)').run(m.generation,m.extractor,payload,checksum(payload));
 for(const r of facts)journal.db.prepare('INSERT INTO native_extraction_cache VALUES (?,?,?,?,?)').run(r.file,r.hash,r.extractor,r.payload,r.checksum);
 await rm(index.storageDirectory,{recursive:true});
 const history=journal.db.prepare('SELECT * FROM blobs ORDER BY hash').all();
 journal.db.exec("CREATE TRIGGER fail_cleanup BEFORE DELETE ON native_graph_checkpoint BEGIN SELECT RAISE(ABORT,'fixture migration interrupted'); END;");
 assert.throws(()=>new NativeProjectIndex(journal,root),/migration interrupted/);
 assert.equal((journal.db.prepare('SELECT count(*) n FROM native_graph_checkpoint').get() as any).n,1);
 assert.equal((await manifest(index)).generation,m.generation,'file publication survives interrupted SQL cleanup');
 journal.db.exec('DROP TRIGGER fail_cleanup');
 const migrated=new NativeProjectIndex(journal,root);t.after(()=>migrated.close());const result=await migrated.refresh();
 assert.equal(result.generation,initial.generation);assert.equal(result.graph.snapshot,initial.graph.snapshot);
 const next=await manifest(migrated);assert.deepEqual(decodeGraphValue(await readFile(path.join(migrated.storageDirectory,'checkpoints',next.checkpoint+'.bin'))),decoded);
 assert.ok(decoded.evidence.calls.some((c:any)=>c.resolution==='unresolved'));
 assert.deepEqual(journal.db.prepare('SELECT * FROM blobs ORDER BY hash').all(),history);
 assert.throws(()=>journal.db.prepare('INSERT INTO native_graph_checkpoint VALUES (1,?,?,?,?)').run(m.generation,m.extractor,payload,checksum(payload)),/Reconnect legacy/);
 assert.equal((journal.db.prepare('SELECT count(*) n FROM native_extraction_cache').get() as any).n,0);
});
test('old in-memory readers retain complete graph and evidence through publication',async t=>{
 const {journal,index,root}=await fixture(t);const old=await index.refresh();
 const other=new NativeProjectIndex(journal,root);t.after(()=>other.close());const reader=other.committed()!;
 assert.equal(other.committed()!.graph,reader.graph,'warm queries retain graph object');
 await writeFile(path.join(root,'a.ts'),'export function a(){return external(3);}',);const next=await index.refresh();
 assert.equal(next.generation,old.generation+1);assert.equal(reader.graph.snapshot,old.graph.snapshot);
 const resolved=reader.graph.resolve('a',reader.graph.snapshot);assert.equal(resolved.status,'resolved');
 if(resolved.status==='resolved')assert.match(reader.inspect(resolved.node.id,reader.graph.snapshot).text,/external\(\)/);
 assert.equal(other.committed()!.graph.snapshot,next.graph.snapshot);
});
test('failed manifest replacement leaves previous generation recoverable on restart',async t=>{
 const {journal,index,root}=await fixture(t);const old=await index.refresh();
 // Simulate an I/O failure at the publication boundary, after durable evidence.
 const files=(index as any).files,original=files.publish;
 files.publish=()=>{throw Error('fixture publication failure');};
 await writeFile(path.join(root,'a.ts'),'export function a(){return external(4);}');
 await assert.rejects(index.refresh(),/publication failure/);files.publish=original;
 assert.equal(index.generation(),old.generation);
 const restart=new NativeProjectIndex(journal,root);t.after(()=>restart.close());
 assert.equal(restart.committed()!.graph.snapshot,old.graph.snapshot);
 assert.equal((await restart.refresh()).generation,old.generation+1);
 assert.deepEqual(journal.db.pragma('integrity_check'),[{integrity_check:'ok'}]);assert.deepEqual(journal.db.pragma('foreign_key_check'),[]);
});
test('WAL management defers to readers, then shrinks safely; legacy reclamation runs once',async t=>{
 const {journal}=await fixture(t),db=journal.db;
 db.exec('CREATE TABLE storage_fixture(payload BLOB);');db.pragma('wal_checkpoint(TRUNCATE)');
 const reader=new Database(journal.filename,{readonly:true});
 try{
  reader.exec('BEGIN');reader.prepare('SELECT count(*) n FROM storage_fixture').get();
  db.prepare('INSERT INTO storage_fixture VALUES (?)').run(Buffer.alloc(GRAPH_WAL_LIMIT+65536,1));
  maintainGraphStorage(db);assert.ok((await stat(journal.filename+'-wal')).size>GRAPH_WAL_LIMIT);
  assert.equal((reader.prepare('SELECT count(*) n FROM storage_fixture').get() as any).n,0);
  reader.exec('COMMIT');maintainGraphStorage(db);assert.ok((await stat(journal.filename+'-wal')).size<=GRAPH_WAL_LIMIT);
 }finally{reader.close();}
 db.exec('DELETE FROM storage_fixture');maintainGraphStorage(db);
 assert.equal(db.pragma('auto_vacuum',{simple:true}),2);assert.deepEqual(reclaimLegacyGraphStorage(db),{converted:false});
 db.pragma('auto_vacuum=NONE');db.exec('VACUUM');
 db.prepare('INSERT INTO storage_fixture VALUES (?)').run(Buffer.alloc(1024*1024,2));db.exec('DELETE FROM storage_fixture');
 assert.deepEqual(reclaimLegacyGraphStorage(db),{converted:true});assert.equal(db.pragma('auto_vacuum',{simple:true}),2);
 assert.deepEqual(reclaimLegacyGraphStorage(db),{converted:false});assert.deepEqual(db.pragma('integrity_check'),[{integrity_check:'ok'}]);assert.deepEqual(db.pragma('foreign_key_check'),[]);
});

test('concurrent index owners cannot overwrite a newer generation',async t=>{
 const {journal,index,root}=await fixture(t);await index.refresh();
 const secondJournal=new ChangeJournal(journal.filename,false),other=new NativeProjectIndex(secondJournal,root);
 t.after(()=>{other.close();secondJournal.close();});
 await writeFile(path.join(root,'a.ts'),'export function a(){return external(8);}');
 const results=await Promise.allSettled([index.refresh(),other.refresh()]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 assert.match(String((results.find(r=>r.status==='rejected') as PromiseRejectedResult).reason),/Concurrent graph refresh/);
 assert.equal((await other.refresh()).graph.snapshot,index.committed()!.graph.snapshot);
});
test('missing checkpoint rebuilds and superseded objects are reclaimed',async t=>{
 const {index,root}=await fixture(t);await index.refresh();
 const m=await manifest(index);await rm(path.join(index.storageDirectory,'checkpoints',m.checkpoint+'.bin'));
 assert.equal((await index.status()).status,'unknown');assert.equal((await index.refresh()).extraction,'full');
 for(let n=0;n<3;n++){
   await writeFile(path.join(root,'a.ts'),`export function a(){return external(${n});}`);await index.refresh();
 }
 assert.equal((await readdir(path.join(index.storageDirectory,'checkpoints'))).length,1);
 assert.equal((await readdir(path.join(index.storageDirectory,'extraction'))).length,2);
});

test('a replaced journal rebuilds file graph evidence instead of serving dangling references',async t=>{
 const {journal,index,root}=await fixture(t);const initial=await index.refresh();index.close();
 // Model a fresh journal next to surviving graph files, without touching real history.
 journal.db.exec('DELETE FROM native_graph_blobs; DELETE FROM blobs;');
 const recovered=new NativeProjectIndex(journal,root);t.after(()=>recovered.close());
 assert.equal(recovered.committed(),undefined);
 const result=await recovered.refresh();assert.equal(result.graph.snapshot,initial.graph.snapshot);
 assert.equal(result.extraction,'full');
 const node=result.graph.resolve('a',result.graph.snapshot);
 if(node.status==='resolved')assert.match(result.inspect(node.node.id,result.graph.snapshot).text,/external/);else assert.fail('Missing a');
});
