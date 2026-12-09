import Database from "better-sqlite3";
import { initializeSnapshots } from "./snapshots.js";
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import type { Change, ChangeDiff, Revision } from "./types.js";
import { decodeText, exactDiff } from "./diff.js";

export const sha256 = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
export interface State {
  path: string;
  revision: number | null;
  hash: string | null;
  identity: string | null;
  scoped: number;
  initialized: number;
}
export class ChangeJournal {
  /** Internal storage connection; consumers should use the retrieval methods. */
  readonly db: Database.Database;
  constructor(
    readonly filename: string,
    readonlyMode = true,
  ) {
    this.db = new Database(filename, {
      readonly: readonlyMode,
      fileMustExist: readonlyMode,
      timeout: 250,
    });
    this.db.pragma("foreign_keys = ON");
    if (!readonlyMode) {
      // New journals support bounded incremental reclamation without routine VACUUM.
      if(this.db.pragma("page_count",{simple:true})===0)this.db.pragma("auto_vacuum = INCREMENTAL");
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("journal_size_limit = 8388608");
      this.db.pragma("synchronous = FULL");
      initializeSnapshots(this.db);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS blobs (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, payload BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS revisions (
          id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, hash TEXT NOT NULL REFERENCES blobs(hash),
          previousRevisionId INTEGER REFERENCES revisions(id), observedAt TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS revisions_path ON revisions(path, id);
        CREATE TABLE IF NOT EXISTS files (
          path TEXT PRIMARY KEY, revision INTEGER REFERENCES revisions(id), hash TEXT REFERENCES blobs(hash),
          identity TEXT, scoped INTEGER NOT NULL, initialized INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS changes (
          id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, previousPath TEXT,
          type TEXT NOT NULL, previousRevisionId INTEGER REFERENCES revisions(id),
          currentRevisionId INTEGER REFERENCES revisions(id), observedAt TEXT NOT NULL,
          reason TEXT NOT NULL, attribution TEXT NOT NULL DEFAULT 'unknown', renameBasis TEXT);
        CREATE INDEX IF NOT EXISTS changes_path ON changes(path, id);
      `);
      const first=this.db.prepare('SELECT id,observedAt FROM observations ORDER BY id LIMIT 1').get();
      if(first&&!this.metadata('semanticJournalFirst'))this.setMetadata('semanticJournalFirst',JSON.stringify(first));
    }
  }
  metadata(key: string): string | undefined {
    return (
      this.db.prepare("SELECT value FROM metadata WHERE key=?").get(key) as
        { value: string } | undefined
    )?.value;
  }
  setMetadata(key: string, value: string) {
    this.db
      .prepare("INSERT OR REPLACE INTO metadata VALUES (?, ?)")
      .run(key, value);
  }
  storeContent(bytes: Buffer): string {
    const hash = sha256(bytes);
    if (!this.db.prepare("SELECT 1 FROM blobs WHERE hash=?").get(hash))
      this.db
        .prepare("INSERT INTO blobs VALUES (?, ?, ?)")
        .run(hash, bytes.length, deflateSync(bytes));
    return hash;
  }
  /** Read an existing content-addressed blob without creating a file revision. */
  contentByHash(hash: string): Buffer {
    const row = this.db.prepare("SELECT bytes, payload FROM blobs WHERE hash=?").get(hash) as
      { bytes: number; payload: Buffer } | undefined;
    if (!row) throw Error("Unknown content hash");
    const bytes = inflateSync(row.payload, { maxOutputLength: Math.max(1, row.bytes) });
    if (bytes.length !== row.bytes || sha256(bytes) !== hash) throw Error("Stored content integrity failure");
    return bytes;
  }
  content(revisionId: number): Buffer {
    const row = this.db
      .prepare(
        "SELECT b.* FROM revisions r JOIN blobs b ON b.hash=r.hash WHERE r.id=?",
      )
      .get(revisionId) as
      { hash: string; bytes: number; payload: Buffer } | undefined;
    if (!row) throw Error(`Unknown revision: ${revisionId}`);
    const bytes = inflateSync(row.payload, {
      maxOutputLength: Math.max(1, row.bytes),
    });
    if (bytes.length !== row.bytes || sha256(bytes) !== row.hash)
      throw Error("Stored content integrity failure");
    return bytes;
  }
  revision(id: number): Revision {
    const row = this.db
      .prepare("SELECT * FROM revisions WHERE id=?")
      .get(id) as Revision | undefined;
    if (!row) throw Error(`Unknown revision: ${id}`);
    return row;
  }
  revisions(file: string, after = 0, limit = 100): Revision[] {
    this.validatePage(after, limit);
    return this.db
      .prepare(
        "SELECT * FROM revisions WHERE path=? AND id>? ORDER BY id LIMIT ?",
      )
      .all(file, after, limit) as Revision[];
  }
  changes(after = 0, limit = 100, file?: string): Change[] {
    this.validatePage(after, limit);
    return (
      file
        ? this.db
            .prepare(
              "SELECT * FROM changes WHERE id>? AND (path=? OR previousPath=?) ORDER BY id LIMIT ?",
            )
            .all(after, file, file, limit)
        : this.db
            .prepare("SELECT * FROM changes WHERE id>? ORDER BY id LIMIT ?")
            .all(after, limit)
    ) as Change[];
  }
  change(id: number): Change {
    const row = this.db.prepare("SELECT * FROM changes WHERE id=?").get(id) as
      Change | undefined;
    if (!row) throw Error(`Unknown change: ${id}`);
    return row;
  }
  diff(id: number): ChangeDiff {
    const change = this.change(id);
    const previousContent =
      change.previousRevisionId === null
        ? null
        : decodeText(this.content(change.previousRevisionId));
    const currentContent =
      change.currentRevisionId === null
        ? null
        : decodeText(this.content(change.currentRevisionId));
    const binary =
      (change.previousRevisionId !== null && previousContent === null) ||
      (change.currentRevisionId !== null && currentContent === null);
    const diff = binary
      ? null
      : exactDiff(previousContent ?? "", currentContent ?? "");
    return {
      ...change,
      previousContent,
      currentContent,
      algorithm: "jsdiff-8.0.4-exact-line-tokens-v1",
      diffStatus: binary ? "binary" : diff ? "exact" : "limited",
      hunks: diff?.hunks ?? [],
      addedLines: diff?.addedLines ?? null,
      removedLines: diff?.removedLines ?? null,
    };
  }
  stats() {
    const scalar = (sql: string) =>
      (this.db.prepare(sql).get() as { n: number }).n;
    return {
      files: scalar(
        "SELECT count(*) n FROM files WHERE scoped=1 AND revision IS NOT NULL",
      ),
      revisions: scalar("SELECT count(*) n FROM revisions"),
      changes: scalar("SELECT count(*) n FROM changes"),
      blobs: scalar("SELECT count(*) n FROM blobs"),
      rawBytes: scalar("SELECT coalesce(sum(bytes),0) n FROM blobs"),
      compressedBytes: scalar(
        "SELECT coalesce(sum(length(payload)),0) n FROM blobs",
      ),
      baselineAt: this.metadata("baselineAt"),
      lastScan: this.metadata("lastScan"),
    };
  }
  private validatePage(after: number, limit: number) {
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 10_000
    )
      throw Error("Invalid pagination");
  }
  close() {
    this.db.close();
  }
}
