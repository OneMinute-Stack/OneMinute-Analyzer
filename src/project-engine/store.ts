import type {ExtractionOptions} from '../extraction/pipeline.js';
import {encodeGraphValue,decodeGraphValue} from './storage-codec.js';
import {maintainGraphStorage} from './storage-maintenance.js';
import { createHash } from "node:crypto";
import { realpathSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import {GraphFiles, type GraphManifest, type FactReference} from "./file-storage.js";
import path from "node:path";

import { ChangeJournal } from "../changes/store.js";
import { buildNativeProjectEngine } from "./build.js";
import { NativeProjectGraph, type GraphInput } from "./graph.js";
import { fingerprint, differences } from "./fingerprint.js";
import { NativeParseCache,TYPESCRIPT_FACT_REVISION } from "./parse-cache.js";
import { navigationView } from "./navigation-view.js";
import type { EvidenceIndex } from "../evidence-types.js";

// Bump whenever extraction, graph normalization, inventory or checkpoint semantics change.
export const NATIVE_EXTRACTOR_REVISION = `oma-native-4:${TYPESCRIPT_FACT_REVISION}:v8-${process.versions.v8}`;
type Capture = Awaited<ReturnType<typeof buildNativeProjectEngine>>;
type StoredSource = Omit<Capture["checkpoint"]["sources"][number], "text"> & { blobHash: string };
interface Checkpoint {
  evidence: EvidenceIndex;
  input: GraphInput;
  sources: StoredSource[];
  coverage: Capture["coverage"];
  inventory: [string, string][];
  snapshot: string;
}
interface Row { generation: number; extractor: string; payload: string | Buffer; checksum: string }
const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

/** Persistent graph files with journal-backed historical source evidence.
 * Explicit refresh only. File-local facts are reused; relationships reconcile globally. */
export class NativeProjectIndex {
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  private badFacts=new Set<string>();
  private readonly files:GraphFiles;
  readonly storageDirectory:string;
  private decoded?:{row:Row; data:Checkpoint};
  private restored?:{data:Checkpoint; value:ReturnType<NativeProjectIndex["restoreFresh"]>};
  lastWrite={cacheUpserts:0,cacheDeletes:0,cacheBytes:0,checkpointBytes:0,manifestBytes:0};
  readonly root: string;
  private readonly parser: NativeParseCache;
  constructor(private readonly journal: ChangeJournal, root: string,
    private readonly extractor = NATIVE_EXTRACTOR_REVISION, private readonly extractionOptions:ExtractionOptions={}) {
    this.root = realpathSync(root);
    if (journal.filename !== ":memory:") {
      const relative = path.relative(this.root, realpathSync(journal.filename));
      if (!relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
          && !relative.split(path.sep)[0].startsWith("."))
        throw Error("Graph journal must be outside scanned source or inside a hidden state directory");
    }
    journal.db.exec(`CREATE TABLE IF NOT EXISTS native_graph_identity (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), root TEXT NOT NULL, schema_version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS native_graph_checkpoint (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation INTEGER NOT NULL,
      extractor TEXT NOT NULL, payload TEXT NOT NULL, checksum TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_graph_blobs (
      hash TEXT PRIMARY KEY REFERENCES blobs(hash));
      CREATE TABLE IF NOT EXISTS native_extraction_cache (
      file TEXT PRIMARY KEY, hash TEXT NOT NULL, extractor TEXT NOT NULL,
      payload TEXT NOT NULL, checksum TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_community_cache (
      key TEXT PRIMARY KEY, payload TEXT NOT NULL, checksum TEXT NOT NULL);`);
    journal.db.transaction(() => {
      journal.db.prepare("INSERT OR IGNORE INTO native_graph_identity VALUES (1, ?, 2)").run(this.root);
      const identity = journal.db.prepare("SELECT root, schema_version FROM native_graph_identity WHERE singleton=1").get() as
        { root: string; schema_version: number };
      if (identity.root !== this.root) throw Error("Graph journal belongs to another project");
      if (![1,2,3].includes(identity.schema_version)) throw Error("Unsupported native graph schema");
    })();
    this.storageDirectory=journal.filename===":memory:"?mkdtempSync(path.join(tmpdir(),'oma-graph-')):journal.filename+'.graph';
    this.files=new GraphFiles(this.storageDirectory,this.root);
    this.parser = new NativeParseCache(this.root, {loadFacts:(file,contentHash,extractor)=>{
      try{return this.files.facts(file,contentHash,extractor);}
      catch(error){this.badFacts.add(file);throw error;}
    }});
    this.compactStorage();
  }

  private legacyRow() {
    return this.journal.db.prepare("SELECT generation, extractor, payload, checksum FROM native_graph_checkpoint WHERE singleton=1").get() as Row | undefined;
  }
  private row(){return this.files.row()??this.legacyRow();}
  private decode(row: Row): Checkpoint {
    if(this.decoded?.row===row)return this.decoded.data;
    if (hash(row.payload) !== row.checksum) throw Error("Graph checkpoint integrity failure");
    const data: Checkpoint = decodeGraphValue(row.payload);
    if (!data.evidence) throw Error("Checkpoint needs native MCP migration");
    const content=this.journal.db.prepare('SELECT 1 FROM blobs WHERE hash=?');
    for(const sourceHash of new Set(data.sources.map(source=>source.blobHash)))
      if(!content.get(sourceHash))throw Error('Graph source evidence is missing from journal');
    if (new NativeProjectGraph(data.input).snapshot !== data.snapshot) throw Error("Graph snapshot integrity failure");
    this.decoded={row,data};return data;
  }
  generation() { return this.files.manifest()?.generation??this.legacyRow()?.generation; }
  maintenance(): { state: string; updatedAt?: string; pid?: number; error?: string } | undefined {
    const raw = this.journal.metadata("nativeGraphMaintenance");
    if (!raw) return;
    try {
      const value = JSON.parse(raw);
      if (!["pending", "updating", "current", "error", "stopped"].includes(value.state)) return;
      if (["pending", "updating"].includes(value.state) && Number.isInteger(value.pid)) {
        try { process.kill(value.pid, 0); }
        catch (error: any) { if (error.code === "ESRCH") return { ...value, state: "interrupted" }; }
      }
      return value;
    } catch { return; }
  }
  /** Serve only an atomically committed generation while another owner is updating. */
  committed() {
    const row = this.row();
    if (!row || row.extractor !== this.extractor) return;
    try {
      const data = this.decode(row);
      return { ...this.restore(data), cache: "hit" as const, extraction: "none" as const,
        generation: row.generation, changedFiles: [] as string[], freshness: "unchecked" as const,
        parsing: { parsedFiles: [] as string[], reusedFiles: [] as string[], restoredFiles: [] as string[], uncachedFiles: [] as string[], extractedFiles: [] as string[], reusedExtractionFiles: [] as string[], reconciliation: "none" as const, cacheScope: "persistent" as const } };
    } catch { return; }
  }
  /** Serializes refreshes within this instance; cross-instance commits use generation checks. */
  refresh(force = false) {
    const pending = this.tail.then(() => this.update(force));
    this.tail = pending.catch(() => undefined);
    return pending;
  }
  private async update(force: boolean) {
    if (this.closed) throw Error("Index is closed");
    this.lastWrite={cacheUpserts:0,cacheDeletes:0,cacheBytes:0,checkpointBytes:0,manifestBytes:0};
    const before = await fingerprint(this.root,this.extractionOptions), previous = this.row();
    let old: Checkpoint | undefined;
    try { if (previous) old = this.decode(previous); } catch { /* corrupt cache is rebuilt, never served */ }
    const changedFiles = old ? differences(new Map(old.inventory), before) : [...before.keys()];
    if (!force && old && previous?.extractor === this.extractor && !changedFiles.length) {

      return { ...this.restore(old), cache: "hit" as const, extraction: "none" as const,
        generation: previous.generation, changedFiles, freshness: "current" as const,
        parsing: { parsedFiles: [] as string[], reusedFiles: [] as string[], restoredFiles: [] as string[], uncachedFiles: [] as string[], extractedFiles: [] as string[], reusedExtractionFiles: [] as string[], reconciliation: "none" as const, cacheScope: "persistent" as const } };
    }
    this.parser.begin(force || !old);
    let capture: Capture;
    try { capture = await buildNativeProjectEngine(this.root, this.parser,this.extractionOptions); }
    catch (error) { this.parser.clear(); throw error; }
    const parsing = this.parser.finish();
    const after = await fingerprint(this.root,this.extractionOptions);
    if (differences(before, after).length) throw Error("Source changed during graph build; checkpoint preserved");
    // Check captured source hashes as well as before/after inventory (which is not an atomic FS snapshot).
    const capturedSources = new Map(capture.checkpoint.sources.map(source => [source.nodeId, source]));
    for (const node of capture.checkpoint.input.nodes) {
      const source = capturedSources.get(node.id)!;
      if (after.get(node.file) !== source.fileHash) throw Error("Captured source does not match inventory");
    }
    const generation = (previous?.generation ?? 0) + 1;
    // Source evidence must be durable before publishing a file pointer. A failed
    // publication can leave unreferenced blobs, but never a graph with missing evidence.
    const checkpoint = this.journal.db.transaction(() => {
      if (this.closed) throw Error("Index is closed");
      if ((this.generation() ?? 0) !== (previous?.generation ?? 0)) throw Error("Concurrent graph refresh; retry explicitly");
      const sources = capture.checkpoint.sources.map(({ text, ...source }) => ({ ...source,
        blobHash: this.journal.storeContent(Buffer.from(text, "utf8")) }));
      const pins=new Set((this.journal.db.prepare("SELECT hash FROM native_graph_blobs").all() as {hash:string}[]).map(r=>r.hash));
      const pin=this.journal.db.prepare("INSERT OR IGNORE INTO native_graph_blobs VALUES (?)");
      for(const value of new Set(sources.map(s=>s.blobHash)))if(!pins.has(value))pin.run(value);
      return {input:capture.checkpoint.input,evidence:capture.checkpoint.evidence,sources,coverage:capture.coverage,
        inventory:[...after],snapshot:capture.graph.snapshot} satisfies Checkpoint;
    }).immediate();
    // Reuse the existing journal writer lock, including across processes. No new
    // lock service or watcher. The only publication point is current.json rename.
    this.journal.db.transaction(()=>{
      if((this.generation()??0)!==(previous?.generation??0))throw Error('Concurrent graph refresh; retry explicitly');
      const prior=this.files.manifest(),facts:Record<string,FactReference>=Object.create(null);
      for(const entry of this.parser.records()){
        const existing=prior?.facts[entry.file];
        if(existing?.hash===entry.hash&&existing.extractor===entry.extractor&&!this.badFacts.has(entry.file)){
          facts[entry.file]=existing;continue;
        }
        const saved=this.files.object('extraction',encodeGraphValue(entry.facts));
        facts[entry.file]={hash:entry.hash,extractor:entry.extractor,checksum:saved.checksum};
        this.lastWrite.cacheUpserts++;this.lastWrite.cacheBytes+=saved.bytes;
      }
      this.lastWrite.cacheDeletes=Object.keys(prior?.facts??{}).filter(file=>!facts[file]).length;
      const saved=this.files.object('checkpoints',encodeGraphValue(checkpoint));
      this.lastWrite.checkpointBytes=saved.bytes;
      const manifest:GraphManifest={version:1,root:this.root,generation,extractor:this.extractor,checkpoint:saved.checksum,facts};
      this.lastWrite.manifestBytes=this.files.publish(manifest);
      // Garbage collection is best-effort after commit: failure must not turn a
      // successfully published generation into an apparent failed refresh.
      this.finishStorageMigration();
      const livePins=new Set(checkpoint.sources.map(source=>source.blobHash));
      const unpin=this.journal.db.prepare('DELETE FROM native_graph_blobs WHERE hash=?');
      for(const pin of this.journal.db.prepare('SELECT hash FROM native_graph_blobs').all() as {hash:string}[])if(!livePins.has(pin.hash))unpin.run(pin.hash);
      try{this.files.collect(manifest);}catch{}
    }).immediate();
    this.badFacts.clear();
    maintainGraphStorage(this.journal.db);
    return { ...this.restore(checkpoint), cache: "miss" as const,
      extraction: parsing.reusedExtractionFiles.length ? "incremental" as const : "full" as const,
      generation, changedFiles, freshness: "current" as const, parsing };
  }
  /** Copy verified derived data before removing its SQLite representation. Crash
   * recovery repeats cleanup if the file pointer was published before SQL commit. */
  compactStorage(){
    if(this.closed)throw Error('Index is closed');
    let cleaned=false;
    const result=this.journal.db.transaction(()=>{
      if(this.files.manifest()){
        try{this.decode(this.files.row()!);}catch{return {converted:false};}
        const version=this.journal.db.prepare('SELECT schema_version FROM native_graph_identity WHERE singleton=1').get() as {schema_version:number};
        cleaned=version.schema_version!==3;
        this.finishStorageMigration();
        try{this.files.collect(this.files.manifest()!);}catch{}
        return {converted:false};
      }
      const row=this.legacyRow();if(!row)return {converted:false};
      let data:Checkpoint;
      try{data=this.decode(row);}catch{return {converted:false};} // refresh rebuilds corrupt derived state
      const facts:Record<string,FactReference>=Object.create(null);
      for(const entry of this.journal.db.prepare('SELECT * FROM native_extraction_cache').all() as any[]){
        try{
          if(hash(entry.payload)!==entry.checksum)continue;
          const saved=this.files.object('extraction',encodeGraphValue(decodeGraphValue(entry.payload)));
          facts[entry.file]={hash:entry.hash,extractor:entry.extractor,checksum:saved.checksum};
        }catch{/* Invalid derived facts are re-extracted. */}
      }
      for(const entry of this.journal.db.prepare('SELECT * FROM native_community_cache ORDER BY rowid DESC LIMIT 8').all() as any[]){
        try{if(hash(entry.payload)===entry.checksum)this.files.saveCommunity(entry.key,decodeGraphValue(entry.payload));}catch{}
      }
      const saved=this.files.object('checkpoints',encodeGraphValue(data));
      const manifest:GraphManifest={version:1,root:this.root,generation:row.generation,extractor:row.extractor,checkpoint:saved.checksum,facts};
      this.files.publish(manifest);
      // Verify the actual bytes on disk before deleting legacy graph payloads.
      this.decode(this.files.row()!);
      this.finishStorageMigration();
      try{this.files.collect(manifest);}catch{}
      return {converted:true,generation:row.generation,snapshot:data.snapshot};
    }).immediate();
    if(result.converted||cleaned)maintainGraphStorage(this.journal.db);
    return result;
  }
  private finishStorageMigration(){
    if(!this.files.manifest())return;
    const version=this.journal.db.prepare('SELECT schema_version FROM native_graph_identity WHERE singleton=1').get() as {schema_version:number};
    if(version.schema_version===3)return;
    this.journal.db.transaction(()=>{
      this.journal.db.exec('DELETE FROM native_graph_checkpoint; DELETE FROM native_extraction_cache; DELETE FROM native_community_cache; DROP TABLE IF EXISTS native_syntax_cache;');
      this.journal.db.prepare('UPDATE native_graph_identity SET schema_version=3 WHERE singleton=1').run();
      // Empty compatibility tables fence already-running SQLite writers. Retain
      // source pins and all historical journal tables unchanged.
      for(const table of ['native_graph_checkpoint','native_extraction_cache','native_community_cache']){
        for(const action of ['INSERT','UPDATE'])this.journal.db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_files_${action} BEFORE ${action} ON ${table}
          BEGIN SELECT RAISE(ABORT,'Reconnect legacy graph client: file storage required'); END;`);
      }
    })();
  }
  /** Read-only freshness check; does not silently refresh or label cached data current. */
  async status() {
    if (this.closed) throw Error("Index is closed");
    const row = this.row();
    if (!row) return { status: "missing" as const, changedFiles: [] };
    try {
      const data = this.decode(row);
      const changedFiles = differences(new Map(data.inventory), await fingerprint(this.root,this.extractionOptions));
      const maintenance = this.maintenance();
      return { status: maintenance?.state === "updating" ? "updating" as const
        : maintenance?.state === "pending" || row.extractor !== this.extractor || changedFiles.length ? "stale" as const : "current" as const,
        maintenance, changedFiles, generation: row.generation, snapshot: data.snapshot };
    } catch { return { status: "unknown" as const, changedFiles: [] }; }
  }
  private restore(data:Checkpoint){
    if(this.restored?.data===data)return this.restored.value;
    const value=this.restoreFresh(data);this.restored={data,value};return value;
  }
  private restoreFresh(data: Checkpoint) {
    const graph = new NativeProjectGraph(data.input, {
      get:key=>this.closed?undefined:this.files.community(key),
      set:(key,result)=>{if(!this.closed)this.journal.db.transaction(()=>this.files.saveCommunity(key,result)).immediate();},
    });
    const nodes = new Map(data.input.nodes.map(n => [n.id, n]));
    const sources = new Map(data.sources.map(s => [s.nodeId, s]));
    return { graph, coverage: data.coverage, inventory: data.inventory,
      navigator: navigationView(data.input, data.evidence, data.sources,
        hash => this.journal.contentByHash(hash).toString("utf8"), data.coverage.warnings, data.snapshot),
      qualification: "Inventory matched at refresh time; not an atomic filesystem snapshot. Recheck status after edits.",
      inspect: (id: string, snapshot: string, maxChars = 5000) => {
        if (this.closed) throw Error("Index is closed");
        if (snapshot !== graph.snapshot) throw Error("Graph snapshot mismatch");
        if (!Number.isInteger(maxChars) || maxChars < 100 || maxChars > 100000) throw Error("Invalid inspection bound");
        const node = nodes.get(id), source = sources.get(id);
        if (!node || !source) throw Error("Unknown graph node");
        const lines = this.journal.contentByHash(source.blobHash).toString("utf8").split("\n")
          .slice(node.startLine - source.firstLine, node.endLine - source.firstLine + 1);
        let text = "", count = 0;
        for (const line of lines) {
          const addition = (count ? "\n" : "") + line;
          if (text.length + addition.length > maxChars) break;
          text += addition; count++;
        }
        if (!count) throw Error("Source line exceeds inspection budget");
        const endLine = node.startLine + count - 1;
        return { node: id, file: node.file, startLine: node.startLine, endLine,
          requestedRange: { startLine: node.startLine, endLine: node.endLine },
          text, contentHash: hash(text), complete: endLine === node.endLine,
          nextLine: endLine < node.endLine ? endLine + 1 : null,
          fileHash: source.fileHash, kind: source.kind, qualification: source.qualification,
          freshness: "captured" as const };
      } };
  }
  /** Does not close the caller-owned journal. */
  close() { this.closed = true; this.parser.clear(); this.restored=undefined; this.decoded=undefined; if(this.journal.filename===":memory:")rmSync(this.storageDirectory,{recursive:true,force:true}); }
}
