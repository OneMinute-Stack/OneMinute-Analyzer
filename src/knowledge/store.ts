import Database from "better-sqlite3";
import { isDeepStrictEqual } from "node:util";
import type { PreparedKnowledge, CitationRecord } from "./types.js";
import type { ProjectExplanation } from "../explanation/types.js";
import { hash } from "./validity.js";
/** Bounded immutable derived records; never updates graph.json, interpretations or journal history. */
export class KnowledgeStore {
  protected db: Database.Database;
  constructor(filename: string, readonlyMode = false) {
    this.db = new Database(filename, {
      readonly: readonlyMode,
      fileMustExist: readonlyMode,
    });
    if (readonlyMode) return;
    this.db.pragma("journal_mode=WAL");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS knowledge_graphs(id TEXT PRIMARY KEY,json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS knowledge_assessments(id TEXT PRIMARY KEY,json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS knowledge_citations(id TEXT PRIMARY KEY,json TEXT NOT NULL);",
    );
  }
  save(result: PreparedKnowledge, graph: ProjectExplanation | null = null) {
    if (
      result.id !==
      hash(
        JSON.stringify({
          context: result.context,
          assessments: result.assessments,
          citations: result.citations,
          omittedContext: result.omittedContext,
        }),
      )
    )
      throw Error("Assessment identity mismatch");
    if(Buffer.byteLength(JSON.stringify(result))+Buffer.byteLength(JSON.stringify(graph))>8*1024*1024)throw Error("Knowledge receipt exceeds storage budget");
    this.db.transaction(() => {
      if (graph) {
        const json = JSON.stringify(graph),
          id = hash(json);
        if (result.assessments.some((a) => a.graphId !== id))
          throw Error("Graph identity mismatch");
        this.db
          .prepare("INSERT OR IGNORE INTO knowledge_graphs VALUES (?,?)")
          .run(id, json);
      }
      const stable = {
        ...result,
        metrics: { ...result.metrics, preparationMs: 0 },
      };
      this.db
        .prepare("INSERT OR IGNORE INTO knowledge_assessments VALUES (?,?)")
        .run(result.id, JSON.stringify(stable));
      for (const c of result.citations) {
        const prior = this.db
          .prepare("SELECT json FROM knowledge_citations WHERE id=?")
          .get(c.id) as { json: string } | undefined;
        const json = JSON.stringify(c);
        if (prior && !isDeepStrictEqual(JSON.parse(prior.json), c))
          throw Error("Citation collision");
        this.db
          .prepare("INSERT OR IGNORE INTO knowledge_citations VALUES (?,?)")
          .run(c.id, json);
      }
      // These are derived inspection receipts, not current semantic authority.
      const rows=this.db.prepare('SELECT id,json FROM knowledge_assessments ORDER BY rowid DESC').all() as {id:string;json:string}[];
      let bytes=0,full=false;const graphs=new Set<string>(),citations=new Set<string>();
      const graphBytes=this.db.prepare('SELECT length(CAST(json AS BLOB)) bytes FROM knowledge_graphs WHERE id=?');
      const citationBytes=this.db.prepare('SELECT length(CAST(json AS BLOB)) bytes FROM knowledge_citations WHERE id=?');
      for(let i=0;i<rows.length;i++){
        const row=rows[i];
        const value=JSON.parse(row.json) as PreparedKnowledge;
        const nextGraphs=new Set(value.assessments.map(a=>a.graphId).filter((id):id is string=>!!id&&!graphs.has(id)));
        const nextCitations=new Set(value.citations.map(c=>c.id).filter(id=>!citations.has(id)));
        let added=Buffer.byteLength(row.json);
        for(const [ids,query] of [[nextGraphs,graphBytes],[nextCitations,citationBytes]] as const)
          for(const id of ids){const stored=query.get(id) as {bytes:number}|undefined;if(!stored)throw Error('Missing derived evidence receipt');added+=stored.bytes;}
        if(i===0&&added>16*1024*1024)throw Error('Derived knowledge storage quota exceeded');
        if(full||i>=128||bytes+added>16*1024*1024){full=true;this.db.prepare('DELETE FROM knowledge_assessments WHERE id=?').run(row.id);continue;}
        bytes+=added;for(const id of nextGraphs)graphs.add(id);for(const id of nextCitations)citations.add(id);
      }
      for(const [table,keep] of [['knowledge_graphs',graphs],['knowledge_citations',citations]] as const){
        for(const row of this.db.prepare('SELECT id FROM '+table).all() as {id:string}[])if(!keep.has(row.id))this.db.prepare('DELETE FROM '+table+' WHERE id=?').run(row.id);
      }
    })();
    return result.id;
  }
  get(id: string): PreparedKnowledge {
    const row = this.db
      .prepare("SELECT json FROM knowledge_assessments WHERE id=?")
      .get(id) as { json: string } | undefined;
    if (!row) throw Error("Unknown knowledge assessment");
    return JSON.parse(row.json);
  }
  graph(id: string): ProjectExplanation {
    const row = this.db
      .prepare("SELECT json FROM knowledge_graphs WHERE id=?")
      .get(id) as { json: string } | undefined;
    if (!row || hash(row.json) !== id)
      throw Error("Unknown or invalid graph receipt");
    return JSON.parse(row.json);
  }
  citation(id: string): CitationRecord {
    const row = this.db
      .prepare("SELECT json FROM knowledge_citations WHERE id=?")
      .get(id) as { json: string } | undefined;
    if (!row) throw Error("Unknown citation");
    return JSON.parse(row.json);
  }
  close() {
    this.db.close();
  }
}
