import { compactSemantic } from "./retention.js";
import Database from "better-sqlite3";
import { digest } from "../explanation/providers/store.js";
import type {
  FeatureContribution,
  FeatureRecord,
  SavedClaim,
} from "./features.js";

/** Immutable feature versions; FTS is a rebuildable projection, never semantic authority. */
export class FeatureStore {
  protected db: Database.Database;
  constructor(filename: string, identity: string, readonlyMode = false) {
    this.db = new Database(filename, {
      readonly: readonlyMode,
      fileMustExist: readonlyMode,
    });
    try {
      if (!readonlyMode) {
        this.db.pragma("journal_mode=WAL");
        this.db.pragma("synchronous=FULL");
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS semantic_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS semantic_versions(featureId TEXT NOT NULL,version INTEGER NOT NULL,snapshotId INTEGER NOT NULL,json TEXT NOT NULL,recordHash TEXT NOT NULL,PRIMARY KEY(featureId,version));
          CREATE INDEX IF NOT EXISTS semantic_snapshots ON semantic_versions(snapshotId);
          CREATE TABLE IF NOT EXISTS semantic_receipts(key TEXT PRIMARY KEY,inputHash TEXT NOT NULL,json TEXT NOT NULL);
          CREATE VIRTUAL TABLE IF NOT EXISTS semantic_search USING fts5(featureId UNINDEXED,version UNINDEXED,name,aliases,body,paths,tokenize='unicode61');
        `);
        this.db
          .transaction(() => {
            this.db
              .prepare("INSERT OR IGNORE INTO semantic_meta VALUES (?,?)")
              .run("identity", identity);
            this.db
              .prepare("INSERT OR IGNORE INTO semantic_meta VALUES (?,?)")
              .run("schema", "1");
          })
          .immediate();
      }
      if (
        (
          this.db
            .prepare("SELECT value FROM semantic_meta WHERE key='identity'")
            .get() as any
        )?.value !== identity
      )
        throw Error(
          "Semantic knowledge belongs to a different project or journal",
        );
      if (
        (
          this.db
            .prepare("SELECT value FROM semantic_meta WHERE key='schema'")
            .get() as any
        )?.value !== "1"
      )
        throw Error("Unsupported semantic knowledge schema");
    } catch (error) {
      this.close();
      throw error;
    }
  }
  close() {
    this.db.close();
  }
  private decode(row: any): FeatureRecord | null {
    if (!row) return null;
    const record = JSON.parse(row.json);
    if (
      digest(record) !== row.recordHash ||
      record.contentHash !==
        digest({ feature: record.feature, claims: record.claims })
    )
      throw Error("Semantic record integrity failure");
    return record;
  }
  latest(featureId: string, snapshotId = Number.MAX_SAFE_INTEGER) {
    return this.decode(
      this.db
        .prepare(
          "SELECT * FROM semantic_versions WHERE featureId=? AND snapshotId<=? ORDER BY version DESC LIMIT 1",
        )
        .get(featureId, snapshotId),
    );
  }
  version(featureId: string, version: number) {
    return this.decode(
      this.db
        .prepare(
          "SELECT * FROM semantic_versions WHERE featureId=? AND version=?",
        )
        .get(featureId, version),
    );
  }
  /** Exact observations deduplicate across corrections and independent sessions. */
  matchingNote(statement: string, evidence: string[], context: string[]) {
    const rows = this.db
      .prepare(
        `SELECT v.* FROM semantic_versions v
      WHERE v.featureId LIKE 'note-%' AND v.version=(SELECT MAX(x.version) FROM semantic_versions x WHERE x.featureId=v.featureId)
      AND json_array_length(v.json,'$.claims')=1 AND json_extract(v.json,'$.claims[0].statement')=?`,
      )
      .all(statement);
    const paths = (refs: SavedClaim["evidence"]) =>
      JSON.stringify([...new Set(refs.map((ref) => ref.location.file))].sort());
    return rows
      .map((row) => this.decode(row)!)
      .find(
        (record) =>
          paths(record.claims[0].evidence) === JSON.stringify(evidence) &&
          paths(record.claims[0].context) === JSON.stringify(context),
      );
  }
  receipt(key: string, inputHash: string) {
    const r = this.db
      .prepare("SELECT * FROM semantic_receipts WHERE key=?")
      .get(key) as any;
    if (!r) return null;
    if (r.inputHash !== inputHash)
      throw Error("Idempotency key already used for different content");
    return JSON.parse(r.json) as {
      featureId: string;
      version: number;
      status: string;
    };
  }
  contribute(input: FeatureContribution, claims: SavedClaim[], receipt = true) {
    const inputHash = digest(input);
    return this.db
      .transaction(() => {
        const prior = receipt
          ? this.receipt(input.idempotencyKey, inputHash)
          : null;
        if (prior) return { ...prior, replayed: true };
        const current = this.latest(input.feature.id);
        const contentHash = digest({ feature: input.feature, claims });
        if (
          (current?.version ?? null) !== input.expectedVersion &&
          current?.contentHash !== contentHash
        )
          throw Error(
            "Feature version conflict; retrieve current claims before contributing",
          );
        if (current && input.baseSnapshotId < current.baseSnapshotId)
          throw Error("Cannot replace a feature with an older source snapshot");
        if (!current && input.change !== "new-feature")
          throw Error("First contribution must declare new-feature");
        if (current && input.change === "new-feature")
          throw Error("Feature already exists");
        for (const source of input.learnedFrom)
          if (!this.version(source.featureId, source.version))
            throw Error("Unknown learnedFrom version");
        for (const claim of claims)
          if (
            claim.relationship &&
            claim.relationship.targetFeatureId !== input.feature.id
          ) {
            const target = this.latest(
              claim.relationship.targetFeatureId,
              input.baseSnapshotId,
            );
            if (!target)
              throw Error("Unknown relationship target at base snapshot");
            const targetEvidence = target.claims.flatMap((c) => c.evidence);
            if (
              !claim.context.some((c) =>
                targetEvidence.some(
                  (e) =>
                    e.location.file === c.location.file &&
                    e.location.fileHash === c.location.fileHash,
                ),
              )
            )
              throw Error(
                "Behavioral relationship requires context evidence from its target feature",
              );
          }
        const unchanged = current?.contentHash === contentHash;
        const version = unchanged
          ? current.version
          : (current?.version ?? 0) + 1;
        if (!unchanged) {
          const { feature: _, claims: __, ...contribution } = input;
          const record: FeatureRecord = {
            feature: input.feature,
            claims,
            version,
            baseSnapshotId: input.baseSnapshotId,
            contribution,
            createdAt: new Date().toISOString(),
            contentHash,
          };
          this.db
            .prepare("INSERT INTO semantic_versions VALUES (?,?,?,?,?)")
            .run(
              input.feature.id,
              version,
              input.baseSnapshotId,
              JSON.stringify(record),
              digest(record),
            );
          this.db
            .prepare("INSERT INTO semantic_search VALUES (?,?,?,?,?,?)")
            .run(
              input.feature.id,
              version,
              input.feature.name,
              input.feature.aliases.join(" "),
              claims
                .map((c) =>
                  [
                    c.statement,
                    c.role ?? "",
                    c.relationship?.mechanism ?? "",
                  ].join(" "),
                )
                .join("\n"),
              [
                ...new Set(
                  claims.flatMap((c) =>
                    [...c.evidence, ...c.context].map((e) => e.location.file),
                  ),
                ),
              ].join(" "),
            );
        }
        const result = {
          featureId: input.feature.id,
          version,
          status: unchanged ? "unchanged" : "contributed",
          replayed: false,
        };
        if (receipt)
          this.db
            .prepare("INSERT INTO semantic_receipts VALUES (?,?,?)")
            .run(input.idempotencyKey, inputHash, JSON.stringify(result));
        compactSemantic(this.db);
        return result;
      })
      .immediate();
  }
  named(name: string) {
    const rows = this.db
      .prepare(
        `SELECT v.* FROM semantic_versions v
      WHERE json_extract(v.json,'$.feature.name')=?
      AND v.version=(SELECT MAX(x.version) FROM semantic_versions x WHERE x.featureId=v.featureId)
      ORDER BY v.featureId LIMIT 2`,
      )
      .all(name);
    if (rows.length > 1)
      throw Error(
        "Multiple notes share this name; browse their note IDs to select one",
      );
    return rows.length ? this.decode(rows[0]) : null;
  }
  search(
    query: string,
    snapshotId: number,
    limit: number,
    paths: string[] = [],
    offset = 0,
  ) {
    const tokens = [
      ...new Set(query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []),
    ].slice(0, 24);
    if (query && !tokens.length && !paths.length) return [];
    // Names and source scopes are discovery routes, not extra ranking signals.
    // Exact source association must not depend on the query sharing note words.
    if (!tokens.length || paths.length) {
      const scope = paths.filter((p) => p !== ".");
      const where =
        paths.includes(".") || !scope.length
          ? ""
          : `AND EXISTS (
        SELECT 1 FROM json_tree(v.json,'$.claims') r WHERE r.key='file' AND (
          ${scope.map(() => "r.value=? OR substr(r.value,1,length(?))=?").join(" OR ")}
        ))`;
      const params = where ? scope.flatMap((p) => [p, p + "/", p + "/"]) : [];
      const rows = this.db
        .prepare(
          `SELECT v.* FROM semantic_versions v
        WHERE v.snapshotId<=? AND v.version=(SELECT MAX(x.version) FROM semantic_versions x
          WHERE x.featureId=v.featureId AND x.snapshotId<=?) ${where}
        ORDER BY json_extract(v.json,'$.feature.name') COLLATE NOCASE,v.featureId LIMIT ? OFFSET ?`,
        )
        .all(snapshotId, snapshotId, ...params, limit, offset);
      return rows.map((r) => this.decode(r)!);
    }
    const match = tokens.map((t) => '"' + t + '"').join(" OR ");
    const rows = this.db
      .prepare(
        `SELECT v.*,bm25(semantic_search,0,0,4,6,1,2) AS rank
      FROM semantic_search JOIN semantic_versions v ON v.featureId=semantic_search.featureId AND v.version=semantic_search.version
      WHERE semantic_search MATCH ? AND v.snapshotId<=? AND v.version=(SELECT MAX(x.version) FROM semantic_versions x WHERE x.featureId=v.featureId AND x.snapshotId<=?)
      ORDER BY rank,v.featureId LIMIT ? OFFSET ?`,
      )
      .all(match, snapshotId, snapshotId, limit, offset);
    return rows.map((r) => this.decode(r)!);
  }
}
