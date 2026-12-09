import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { ChangeJournal, State } from "./store.js";
import { decodeText } from "./diff.js";
export interface SnapshotEntry {
  path: string;
  revisionId: number | null;
  status: "present" | "deleted" | "excluded" | "unavailable";
}
export interface HistoricalSnapshot {
  id: number;
  parentId: number | null;
  changeCursor: number;
  observedAt: string;
  full: boolean;
  consistency: "observed-state";
  files: SnapshotEntry[];
  coverage: {
    warnings: string[];
    excluded: string[];
    unavailable: string[];
    historicalStart: true;
  };
}
export function initializeSnapshots(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS observation_coverage(hash TEXT PRIMARY KEY,json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS observations(id INTEGER PRIMARY KEY AUTOINCREMENT,parentId INTEGER REFERENCES observations(id),changeCursor INTEGER NOT NULL,observedAt TEXT NOT NULL,full INTEGER NOT NULL,checkpoint INTEGER NOT NULL,coverage TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS observation_checkpoints ON observations(id) WHERE checkpoint=1;
    CREATE TABLE IF NOT EXISTS snapshot_entries(observationId INTEGER NOT NULL REFERENCES observations(id),path TEXT NOT NULL,revisionId INTEGER REFERENCES revisions(id),status TEXT NOT NULL,PRIMARY KEY(observationId,path));
    CREATE TABLE IF NOT EXISTS snapshot_head(path TEXT PRIMARY KEY,revisionId INTEGER REFERENCES revisions(id),status TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS observation_changes(changeId INTEGER PRIMARY KEY REFERENCES changes(id),observationId INTEGER NOT NULL REFERENCES observations(id));
    CREATE TABLE IF NOT EXISTS event_snapshots(eventId TEXT PRIMARY KEY,observationId INTEGER NOT NULL REFERENCES observations(id),quality TEXT NOT NULL);
  `);
  // Upgrade in place. Readers also accept the original inline representation.
  db.transaction(()=>{
    const update=db.prepare('UPDATE observations SET coverage=? WHERE id=?');
    for(const row of db.prepare("SELECT id,coverage FROM observations WHERE coverage NOT LIKE '{\"ref\":%'").all() as {id:number;coverage:string}[])
      update.run(storeCoverage(db,JSON.parse(row.coverage)),row.id);
  }).immediate();
}
function storeCoverage(db:Database.Database, coverage:HistoricalSnapshot['coverage']) {
  const json=JSON.stringify(coverage),hash=createHash('sha256').update(json).digest('hex');
  db.prepare('INSERT OR IGNORE INTO observation_coverage VALUES (?,?)').run(hash,json);
  return JSON.stringify({ref:hash});
}
function readCoverage(db:Database.Database, value:string):HistoricalSnapshot['coverage'] {
  const parsed=JSON.parse(value);
  if(!parsed.ref)return parsed;
  const row=db.prepare('SELECT json FROM observation_coverage WHERE hash=?').get(parsed.ref) as {json:string}|undefined;
  if(!row || createHash('sha256').update(row.json).digest('hex')!==parsed.ref)throw Error('Snapshot coverage integrity failure');
  return JSON.parse(row.json);
}
const under = (file: string, scope: string) =>
  !scope || file === scope || file.startsWith(scope + "/");
/** Called inside the journal observation transaction. Contains pointers only, never source copies. */
export function recordSnapshot(
  journal: ChangeJournal,
  input: {
    full: boolean;
    warnings: string[];
    excluded: string[];
    unavailable: string[];
    failed: string[];
    refreshed: string[];
    changes: number[];
  },
) {
  const db = journal.db;
  if (!db.inTransaction)
    throw Error("Snapshot recording requires an observation transaction");
  const previous = db
    .prepare("SELECT * FROM observations ORDER BY id DESC LIMIT 1")
    .get() as any;
  const parentId = previous?.id ?? null;
  let checkpoint = !parentId;
  const cursor = Number(
    (db.prepare("SELECT COALESCE(MAX(id),0) AS id FROM changes").get() as any)
      .id,
  );
  const old = new Map(
    (db.prepare("SELECT * FROM snapshot_head").all() as SnapshotEntry[]).map(
      (e) => [e.path, e],
    ),
  );
  const entries: SnapshotEntry[] = [];
  const refreshed = new Set(input.refreshed);
  const unavailable = [...input.unavailable, ...input.failed];
  for (const row of db.prepare("SELECT * FROM files").all() as State[]) {
    const prior = old.get(row.path);
    const failed = unavailable.some((s) => under(row.path, s));
    const retainedUnavailable =
      !input.full &&
      prior?.status === "unavailable" &&
      !refreshed.has(row.path);
    entries.push({
      path: row.path,
      revisionId: row.scoped ? row.revision : null,
      status:
        failed || retainedUnavailable
          ? "unavailable"
          : !row.scoped
            ? "excluded"
            : row.revision === null
              ? row.initialized
                ? "deleted"
                : "unavailable"
              : "present",
    });
  }
  const paths = new Set(entries.map((e) => e.path));
  for (const file of input.failed)
    if (!paths.has(file)) {
      entries.push({ path: file, revisionId: null, status: "unavailable" });
      paths.add(file);
    }
  for (const [file, e] of old)
    if (!paths.has(file))
      entries.push({
        ...e,
        status: unavailable.some((scope) => under(file, scope))
          ? "unavailable"
          : input.excluded.some((scope) => under(file, scope))
            ? "excluded"
            : input.full
              ? "deleted"
              : e.status,
      });
  const changedEntry = (e: SnapshotEntry) => {
    const prior = old.get(e.path);
    return (
      !prior || prior.revisionId !== e.revisionId || prior.status !== e.status
    );
  };
  if (!checkpoint && entries.some(changedEntry)) {
    const last = (
      db
        .prepare("SELECT MAX(id) AS id FROM observations WHERE checkpoint=1")
        .get() as { id: number }
    ).id;
    checkpoint = parentId - last >= 128;
  }
  const priorCoverage = previous ? readCoverage(db,previous.coverage) : null;
  const merge = (key: "excluded" | "unavailable", values: string[]) =>
    input.full
      ? values
      : [...new Set([...(priorCoverage?.[key] ?? []), ...values])];
  const coverage = {
    warnings: input.warnings,
    excluded: merge("excluded", input.excluded),
    unavailable: merge("unavailable", unavailable),
    historicalStart: true as const,
  };
  const id = Number(
    db
      .prepare(
        "INSERT INTO observations(parentId,changeCursor,observedAt,full,checkpoint,coverage) VALUES(?,?,?,?,?,?)",
      )
      .run(
        parentId,
        cursor,
        new Date().toISOString(),
        Number(input.full),
        Number(checkpoint),
        storeCoverage(db,coverage),
      ).lastInsertRowid,
  );
  const insert = db.prepare("INSERT INTO snapshot_entries VALUES(?,?,?,?)");
  const update = db.prepare(
    "INSERT OR REPLACE INTO snapshot_head VALUES(?,?,?)",
  );
  for (const e of entries) {
    const prior = old.get(e.path);
    const changed =
      !prior || prior.revisionId !== e.revisionId || prior.status !== e.status;
    if (checkpoint || changed) insert.run(id, e.path, e.revisionId, e.status);
    if (changed) update.run(e.path, e.revisionId, e.status);
  }
  for (const changeId of input.changes)
    db.prepare("INSERT INTO observation_changes VALUES(?,?)").run(changeId, id);
  return id;
}
export class SnapshotReader {
  constructor(readonly journal: ChangeJournal) {}
  inspectSnapshot(id: number): HistoricalSnapshot {
    if (!Number.isSafeInteger(id) || id < 1) throw Error("Invalid snapshot ID");
    if (
      !this.journal.db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='observations'")
        .get()
    )
      throw Error(
        "Historical snapshots unavailable: this journal predates snapshot capture",
      );
    const row = this.journal.db
      .prepare("SELECT * FROM observations WHERE id=?")
      .get(id) as any;
    if (!row)
      throw Error(
        "Unknown snapshot; historical completeness cannot be inferred from a change cursor",
      );
    const checkpoint = (
      this.journal.db
        .prepare(
          "SELECT MAX(id) AS id FROM observations WHERE id<=? AND checkpoint=1",
        )
        .get(id) as any
    ).id;
    const files = new Map<string, SnapshotEntry>();
    for (const e of this.journal.db
      .prepare(
        "SELECT path,revisionId,status FROM snapshot_entries WHERE observationId>=? AND observationId<=? ORDER BY observationId,path",
      )
      .all(checkpoint, id) as SnapshotEntry[])
      files.set(e.path, e);
    return {
      id: row.id,
      parentId: row.parentId,
      changeCursor: row.changeCursor,
      observedAt: row.observedAt,
      full: !!row.full,
      consistency: "observed-state",
      files: [...files.values()].sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      ),
      coverage: readCoverage(this.journal.db,row.coverage),
    };
  }
  sources(id: number) {
    const snapshot = this.inspectSnapshot(id),
      sources = new Map<string, string>(),
      warnings = [...snapshot.coverage.warnings];
    for (const e of snapshot.files)
      if (e.status === "present" && e.revisionId !== null) {
        const text = decodeText(this.journal.content(e.revisionId));
        if (text !== null) sources.set(e.path, text);
        else warnings.push(`Unsupported source encoding: ${e.path}`);
      }
    return { snapshot, sources, warnings };
  }
}
