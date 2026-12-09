import Database from "better-sqlite3";
import { isDeepStrictEqual } from "node:util";
import type { PreparedKnowledge, CitationRecord } from "./types.js";
import type { ProjectExplanation } from "../explanation/types.js";
import { hash } from "./validity.js";
/** Separate append-only derived records; never updates graph.json, interpretations or journal history. */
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
