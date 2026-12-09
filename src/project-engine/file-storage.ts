import {createHash, randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync, openSync, closeSync, fsyncSync, renameSync, rmSync, readdirSync, statSync} from 'node:fs';
import path from 'node:path';
import {encodeGraphValue, decodeGraphValue} from './storage-codec.js';

export const graphChecksum=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
export interface FactReference {hash:string; extractor:string; checksum:string}
export interface GraphManifest {
  version:1; root:string; generation:number; extractor:string; checkpoint:string;
  facts:Record<string,FactReference>;
}
export interface GraphRow {generation:number; extractor:string; payload:string|Buffer; checksum:string}

// Graph-specific immutable objects and one atomic publication pointer. Journal owns the
// writer lock and historical source blobs; this is deliberately not a second database.
export class GraphFiles {
  private pointer?:{identity:string; manifest:GraphManifest};
  private warm?:{identity:string; row:GraphRow};
  constructor(readonly directory:string, private readonly root:string){
    for(const name of ['checkpoints','extraction','communities'])mkdirSync(path.join(directory,name),{recursive:true});
  }
  private objectPath(kind:string,key:string){
    if(!/^[a-f0-9]{64}$/.test(key))throw Error('Invalid graph object reference');
    return path.join(this.directory,kind,key+'.bin');
  }
  private atomic(file:string,data:Buffer|string){
    const temporary=file+'.'+randomUUID()+'.tmp';
    try{
      writeFileSync(temporary,data,{flag:'wx',mode:0o600});
      const fd=openSync(temporary,'r');try{fsyncSync(fd);}finally{closeSync(fd);}
      renameSync(temporary,file);
      // Directory fsync is unsupported on some platforms. File flushing and atomic
      // rename still apply there; do not report a failed commit after publication.
      try{const dir=openSync(path.dirname(file),'r');try{fsyncSync(dir);}finally{closeSync(dir);}}catch{}
    }finally{rmSync(temporary,{force:true});}
  }
  manifest():GraphManifest|undefined{
    let raw:string,identity:string;
    try{
      const file=path.join(this.directory,'current.json'),s=statSync(file);
      identity=JSON.stringify([s.ino,s.size,s.mtimeMs,s.ctimeMs]);
      if(this.pointer?.identity===identity)return this.pointer.manifest;
      raw=readFileSync(file,'utf8');
    }
    catch(error:any){if(error.code==='ENOENT')return;throw error;}
    const value=JSON.parse(raw) as GraphManifest;
    if(value.version!==1||value.root!==this.root||!Number.isSafeInteger(value.generation)||value.generation<1||!value.facts||typeof value.extractor!=='string')throw Error('Invalid graph manifest or another project');
    this.objectPath('checkpoints',value.checkpoint);
    this.pointer={identity,manifest:value};return value;
  }
  row():GraphRow|undefined{
    const manifest=this.manifest();if(!manifest)return;
    const file=this.objectPath('checkpoints',manifest.checkpoint);
    let s;try{s=statSync(file);}catch(error:any){
      if(error.code!=='ENOENT')throw error;
      if(this.manifest()?.checkpoint!==manifest.checkpoint)return this.row();
      return {generation:manifest.generation,extractor:manifest.extractor,payload:Buffer.alloc(0),checksum:manifest.checkpoint};
    }
    const identity=JSON.stringify([manifest.generation,manifest.extractor,manifest.checkpoint,s.ino,s.size,s.mtimeMs,s.ctimeMs]);
    if(this.warm?.identity===identity)return this.warm.row;
    let payload:Buffer;
    try{payload=readFileSync(file);}catch(error:any){
      if(error.code==='ENOENT'&&this.manifest()?.checkpoint!==manifest.checkpoint)return this.row();
      throw error;
    }
    const row={generation:manifest.generation,extractor:manifest.extractor,payload,checksum:manifest.checkpoint};
    this.warm={identity,row};return row;
  }
  facts(file:string,hash:string,extractor:string){
    const ref=this.manifest()?.facts[file];if(!ref||ref.hash!==hash||ref.extractor!==extractor)return;
    const payload=readFileSync(this.objectPath('extraction',ref.checksum));
    if(graphChecksum(payload)!==ref.checksum)throw Error('Invalid extraction checksum');
    return decodeGraphValue(payload);
  }
  object(kind:'checkpoints'|'extraction',payload:Buffer){
    const checksum=graphChecksum(payload),file=this.objectPath(kind,checksum);
    try{if(readFileSync(file).equals(payload))return {checksum,bytes:0};}catch(error:any){if(error.code!=='ENOENT')throw error;}
    this.atomic(file,payload);return {checksum,bytes:payload.length};
  }
  publish(manifest:GraphManifest){
    const payload=JSON.stringify(manifest);
    this.atomic(path.join(this.directory,'current.json'),payload);
    return Buffer.byteLength(payload);
  }
  // Called only while holding the journal writer lock. Queries already have their
  // graph in memory; a cold reader crossing publication retries the new pointer.
  collect(current:GraphManifest){
    for(const name of readdirSync(this.directory))if(name.endsWith('.tmp'))rmSync(path.join(this.directory,name),{force:true});
    const checkpoints=new Set([current.checkpoint]);
    const facts=new Set(Object.values(current.facts).map(r=>r.checksum));
    for(const [kind,keep] of [['checkpoints',checkpoints],['extraction',facts]] as const){
      for(const name of readdirSync(path.join(this.directory,kind))){
        if(name.endsWith('.tmp')||(name.endsWith('.bin')&&!keep.has(name.slice(0,-4))))rmSync(path.join(this.directory,kind,name),{force:true});
      }
    }
  }
  community(key:string):any{
    try{
      const value=decodeGraphValue(readFileSync(this.objectPath('communities',graphChecksum(key))));
      if(value.key===key&&graphChecksum(JSON.stringify(value.result))===value.checksum)return value.result;
    }catch{/* derived cache: recompute */}
  }
  saveCommunity(key:string,result:unknown){
    const payload=encodeGraphValue({key,result,checksum:graphChecksum(JSON.stringify(result))});
    this.atomic(this.objectPath('communities',graphChecksum(key)),payload);
    const directory=path.join(this.directory,'communities');
    const files=readdirSync(directory).filter(n=>n.endsWith('.bin')).map(name=>({name,time:statSync(path.join(directory,name)).mtimeMs})).sort((a,b)=>b.time-a.time);
    for(const file of files.slice(8))rmSync(path.join(directory,file.name),{force:true});
  }
}
