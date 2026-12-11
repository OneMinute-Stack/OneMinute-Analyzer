import path from "node:path";
import ts from "typescript";
import { createHash } from "node:crypto";

export interface FactStorage {
  loadFacts?(file: string, hash: string, extractor: string): Record<string, unknown> | undefined;
}

export type SourceParser = ((file: string, text: string) => ts.SourceFile) & {
  facts?: { get(file: string, key: string): unknown; set(file: string, key: string, value: unknown): void;
    node(file: string, key: string): ts.Node | undefined };
};
export const TYPESCRIPT_FACT_REVISION = `typescript-${ts.version}:facts-1`;
export const syntaxKey = (node: ts.Node) => `${node.kind}:${node.pos}:${node.end}`;

/** ASTs live only in memory. Persist file-local facts and reparse syntax on cold updates. */
export class NativeParseCache {
  private entries = new Map<string, { text: string; source: ts.SourceFile }>();
  private used = new Set<string>();
  private parsed = new Set<string>();
  private reused = new Set<string>();
  private restored = new Set<string>();
  private encoded = new Map<string, { hash: string; extractor: string }>();
  private bypass = false;
  private facts = new Map<string, Record<string, unknown>>();
  private nodeMaps = new Map<string, Map<string, ts.Node>>();
  private extracted = new Set<string>();
  private reusedFacts = new Set<string>();
  constructor(private readonly root: string, private readonly storage?: FactStorage) {}
  begin(force = false) {
    if (force) { this.entries.clear(); this.encoded.clear(); this.facts.clear(); this.nodeMaps.clear(); }
    this.bypass = force;
    this.restored.clear();
    this.used.clear(); this.parsed.clear(); this.reused.clear();
    this.extracted.clear(); this.reusedFacts.clear();
  }
  readonly parse: SourceParser = Object.assign((file: string, text: string) => {
    const full = path.resolve(this.root, file);
    this.used.add(full);
    const existing = this.entries.get(full);
    if (existing?.text === text) {
      if (!this.parsed.has(full)) this.reused.add(full);
      return existing.source;
    }
    const hash = createHash("sha256").update(text).digest("hex");
    this.facts.delete(full); this.nodeMaps.delete(full);
    const source = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true);
    if (!this.bypass && this.storage) {
      try {
        const facts=this.storage.loadFacts?.(path.relative(this.root,full),hash,TYPESCRIPT_FACT_REVISION);
        if(facts){this.facts.set(full,facts);this.restored.add(full);}
      } catch { /* Invalid facts are re-extracted from current source. */ }
    }
    this.encoded.set(full,{hash,extractor:TYPESCRIPT_FACT_REVISION});
    this.entries.set(full, { text, source });
    this.parsed.add(full); this.reused.delete(full);
    return source;
  }, { facts: {
    get: (file: string, key: string) => {
      const full = path.resolve(this.root, file), value = this.facts.get(full)?.[key];
      if (value !== undefined) this.reusedFacts.add(full);
      return value;
    },
    set: (file: string, key: string, value: unknown) => {
      const full = path.resolve(this.root, file);
      this.facts.set(full, { ...this.facts.get(full), [key]: value }); this.extracted.add(full);
    },
    node: (file: string, key: string) => {
      const full = path.resolve(this.root, file);
      let nodes = this.nodeMaps.get(full);
      if (!nodes) {
        nodes = new Map();
        const visit = (node: ts.Node) => { nodes!.set(syntaxKey(node), node); ts.forEachChild(node, visit); };
        const source = this.entries.get(full)?.source;
        if (source) visit(source);
        this.nodeMaps.set(full, nodes);
      }
      return nodes.get(key);
    },
  } });
  async fileFacts<T>(file:string,text:string,extractor:string,extract:()=>Promise<T>):Promise<T> {
    const full=path.resolve(this.root,file),hash=createHash("sha256").update(text).digest("hex");
    this.used.add(full);
    const prior=this.encoded.get(full);
    if(!this.bypass&&prior?.hash===hash&&prior.extractor===extractor&&this.facts.has(full)) {
      this.reusedFacts.add(full);return this.facts.get(full)!.provider as T;
    }
    this.facts.delete(full);this.encoded.delete(full);
    let restored:Record<string,unknown>|undefined;
    if(!this.bypass)try{restored=this.storage?.loadFacts?.(file,hash,extractor);}catch{}
    const facts=restored?.provider!==undefined?restored:{provider:await extract()};
    this.facts.set(full,facts);this.encoded.set(full,{hash,extractor});
    if(restored){this.restored.add(full);this.reusedFacts.add(full);}else{this.parsed.add(full);this.extracted.add(full);}
    return facts.provider as T;
  }
  finish() {
    for (const file of this.entries.keys()) if (!this.used.has(file)) { this.entries.delete(file); this.encoded.delete(file); this.facts.delete(file); this.nodeMaps.delete(file); }
    for(const file of this.encoded.keys())if(!this.used.has(file)){this.encoded.delete(file);this.facts.delete(file);}
    let bytes = 0;
    for (const [file, entry] of this.encoded) {
      const size = Buffer.byteLength(JSON.stringify(this.facts.get(file) ?? {}));
      if (size > 32 * 1024 * 1024 || bytes + size > 128 * 1024 * 1024) this.encoded.delete(file);
      else bytes += size;
    }
    const relative = (files: Set<string>) => [...files].map(f => path.relative(this.root, f).split(path.sep).join("/")).sort();
    return { parsedFiles: relative(this.parsed), reusedFiles: relative(this.reused),
      restoredFiles: relative(this.restored),
      extractedFiles: relative(this.extracted),
      reusedExtractionFiles: relative(new Set([...this.reusedFacts].filter(file => !this.extracted.has(file)))),
      uncachedFiles: relative(new Set([...this.used].filter(file => !this.encoded.has(file)))),
      reconciliation: "full" as const, cacheScope: this.storage ? "persistent" as const : "process" as const };
  }
  records() { return [...this.encoded].filter(([file]) => this.used.has(file)).map(([file, entry]) => ({ file: path.relative(this.root, file), facts: this.facts.get(file) ?? {}, ...entry })); }
  clear() { this.entries.clear(); this.encoded.clear(); this.facts.clear(); this.nodeMaps.clear(); this.used.clear(); this.parsed.clear(); this.reused.clear(); this.restored.clear(); }
}
