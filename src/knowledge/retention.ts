import type Database from 'better-sqlite3';
/** Current knowledge is never aged out. History and replay receipts are bounded;
 * explicit provenance pins may exceed the history window, but never the byte quota. */
export const SEMANTIC_LIMITS={versionsPerFeature:8,receipts:2048,features:4096,bytes:64*1024*1024};
export function compactSemantic(db:Database.Database,limits=SEMANTIC_LIMITS){
 const rows=db.prepare('SELECT featureId,version,json FROM semantic_versions ORDER BY featureId,version DESC').all() as {featureId:string;version:number;json:string}[];
 const key=(f:string,v:number)=>JSON.stringify([f,v]),byId=new Map(rows.map(r=>[key(r.featureId,r.version),r])),keep=new Set<string>(),counts=new Map<string,number>();
 for(const row of rows){const count=(counts.get(row.featureId)??0)+1;counts.set(row.featureId,count);if(count<=limits.versionsPerFeature)keep.add(key(row.featureId,row.version));}
 // Preserve the full lineage of retained records; never turn a learnedFrom pointer into a dangling reference.
 for(const id of keep){const row=byId.get(id);if(!row)throw Error('Missing semantic provenance');const record=JSON.parse(row.json);for(const p of record.contribution.learnedFrom??[]){const target=key(p.featureId,p.version);if(!byId.has(target))throw Error('Missing semantic provenance');keep.add(target);}}
 const remove=db.prepare('DELETE FROM semantic_versions WHERE featureId=? AND version=?'),fts=db.prepare('DELETE FROM semantic_search WHERE featureId=? AND version=?');
 let removed=0;for(const row of rows)if(!keep.has(key(row.featureId,row.version))){remove.run(row.featureId,row.version);fts.run(row.featureId,row.version);removed++;}
 db.prepare('DELETE FROM semantic_receipts WHERE rowid NOT IN (SELECT rowid FROM semantic_receipts ORDER BY rowid DESC LIMIT ?)').run(limits.receipts);
 const bytes=rows.filter(r=>keep.has(key(r.featureId,r.version))).reduce((sum,r)=>sum+Buffer.byteLength(r.json),0);
 if(counts.size>limits.features||bytes>limits.bytes)throw Error('Semantic storage quota reached; current knowledge and pinned evidence were preserved. Review/archive knowledge before adding more.');
 return {removed,retained:keep.size,bytes};
}
