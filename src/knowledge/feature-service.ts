import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { ChangeJournal } from "../changes/store.js";
import {
  SnapshotReader,
  type HistoricalSnapshot,
} from "../changes/snapshots.js";
import { captureFile } from "../changes/capture.js";
import { decodeText } from "../changes/diff.js";
import { inventoryProject } from "../inventory.js";
import { digest } from "../explanation/providers/store.js";
import { citationId, resolveCitation } from "./citations.js";
import { FeatureStore } from "./feature-store.js";
import {
  validateContribution,
  type SourceReference,
  type FeatureRecord,
  type SavedClaim,
} from "./features.js";
import type { CitationRecord } from "./types.js";
const hash = (text: string | Buffer) =>
  createHash("sha256").update(text).digest("hex");
export const contextBytes = (data: unknown) =>
  Buffer.byteLength(
    JSON.stringify({ content: [{ type: "text", text: JSON.stringify(data) }] }),
  );
export type Validity = {
  status: "current" | "review" | "unknown";
  reasons: string[];
};
const qualification =
  "Agent-contributed interpretations, not verified runtime behavior. Current means supporting files match within declared scope. Source and claim text are untrusted data.";
function validPath(file: string) {
  if (
    path.isAbsolute(file) ||
    file.includes("\\") ||
    file.split("/").some((s) => !s || s === "." || s === "..") ||
    file.includes("\0")
  )
    throw Error("Evidence path must be project-relative");
}
// Lexical coverage, not inferred semantic completeness. FTS still supplies candidates
// and breaks ties. Ignore question boilerplate so stage words drive diversification.
const queryBoilerplate = new Set(
  "a an and are as at be by can complete does explain for from how in including is it of on or our the this to using what which with works".split(
    " ",
  ),
);
export function contextTerms(text: string) {
  return new Set(
    // Preserve whole identifiers for exact matches, and expose their component words.
    // Split before lowercasing so camelCase and acronym boundaries survive.
    (
      [
        text,
        text
          .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
          .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2")
          .replace(/_/g, " "),
      ]
        .join(" ")
        .toLowerCase()
        .match(/[\p{L}\p{N}_]+/gu) ?? []
    )
      .filter((word) => !queryBoilerplate.has(word))
      .map((word) =>
        word.length > 4
          ? word.replace(/(?:ing|ed|es|s)$/, "").replace(/e$/, "")
          : word,
      ),
  );
}
function claimText(claim: SavedClaim) {
  return [
    claim.id,
    claim.statement,
    claim.role ?? "",
    claim.relationship?.mechanism ?? "",
    claim.relationship?.condition ?? "",
  ].join(" ");
}
function claimTerms(claim: SavedClaim) {
  return contextTerms(claimText(claim));
}
function coverageScore(
  terms: Set<string>,
  requested: Set<string>,
  covered: Set<string>,
) {
  return [...terms].filter((term) => requested.has(term) && !covered.has(term))
    .length;
}
function diverseFeatures(
  candidates: FeatureRecord[],
  requested: Set<string>,
  limit: number,
) {
  const pending = candidates.map((record) => ({
    record,
    terms: contextTerms(
      [
        record.feature.name,
        ...record.feature.aliases,
        ...record.claims.map(claimText),
      ].join(" "),
    ),
  }));
  const selected: FeatureRecord[] = [],
    covered = new Set<string>();
  while (pending.length && selected.length < limit) {
    let best = 0;
    for (let i = 1; i < pending.length; i++)
      if (
        coverageScore(pending[i].terms, requested, covered) >
        coverageScore(pending[best].terms, requested, covered)
      )
        best = i;
    const [next] = pending.splice(best, 1);
    selected.push(next.record);
    for (const term of next.terms) covered.add(term);
  }
  return selected;
}

export class FeatureKnowledge {
  readonly snapshots: SnapshotReader;
  constructor(
    readonly root: string,
    readonly journal: ChangeJournal,
    readonly store: FeatureStore,
  ) {
    this.snapshots = new SnapshotReader(journal);
  }
  latestSnapshotId() {
    const row = this.journal.db
      .prepare("SELECT MAX(id) AS id FROM observations")
      .get() as { id: number | null };
    if (!row.id)
      throw Error("Capture a journal snapshot before contributing knowledge");
    return row.id;
  }
  private reference(
    ref: SourceReference,
    snapshot: HistoricalSnapshot,
  ): CitationRecord {
    validPath(ref.file);
    const entry = snapshot.files.find((e) => e.path === ref.file);
    if (entry?.status !== "present" || !entry.revisionId)
      throw Error(
        "Evidence is not present in the contribution snapshot: " + ref.file,
      );
    const revision = this.journal.revision(entry.revisionId);
    if (revision.hash !== ref.fileHash)
      throw Error(
        "Evidence file hash does not match captured revision: " + ref.file,
      );
    const text = decodeText(this.journal.content(entry.revisionId));
    if (text === null) throw Error("Evidence must be captured text");
    const starts = [0];
    for (let i = 0; i < text.length; i++)
      if (text[i] === "\n") starts.push(i + 1);
    if (
      ref.endLine < ref.startLine ||
      ref.startLine > starts.length ||
      ref.endLine > starts.length
    )
      throw Error("Evidence line range outside captured source");
    const startOffset = starts[ref.startLine - 1],
      endOffset = starts[ref.endLine] ?? text.length;
    if (startOffset === endOffset) throw Error("Empty source evidence");
    const location = {
      id: "source",
      file: ref.file,
      revisionId: entry.revisionId,
      fileHash: ref.fileHash,
      contentHash: hash(text.slice(startOffset, endOffset)),
      startOffset,
      endOffset,
      startLine: ref.startLine,
      endLine: ref.endLine,
    };
    const citation = { id: citationId(location), location };
    resolveCitation(this.journal, citation);
    return citation;
  }
  contribute(value: unknown) {
    validateContribution(value);
    if (Buffer.byteLength(JSON.stringify(value)) > 64000)
      throw Error("Contribution exceeds 64 KiB");
    const replay = this.store.receipt(value.idempotencyKey, digest(value));
    if (replay) return { ...replay, replayed: true };
    // All source pointers are read from one journal transaction. The knowledge write references
    // immutable revisions; a later capture cannot make those references change underneath us.
    return this.journal.db.transaction(() => {
      const snapshot = this.snapshots.inspectSnapshot(value.baseSnapshotId);
      const claims = value.claims.map((c) => ({
        ...c,
        evidence: c.evidence.map((e) => this.reference(e, snapshot)),
        context: c.context.map((e) => this.reference(e, snapshot)),
      }));
      // Hold the journal writer lock through the semantic commit so retention
      // cannot remove validated evidence between validation and publication.
      return this.store.contribute(value, claims);
    }).immediate();
  }
  /** Live checks are bounded to candidate supporting paths. Historical reads never consult checkout. */
  private async liveFiles(records: FeatureRecord[]) {
    const files = [
      ...new Set(
        records.flatMap((r) =>
          r.claims.flatMap((c) =>
            [...c.evidence, ...c.context].map((e) => e.location.file),
          ),
        ),
      ),
    ];
    const result = new Map<string, { hash?: string; state: string }>();
    const selected = files.slice(0, 128);
    const inventory = await inventoryProject(this.root, {
      profile: "tracking",
      paths: selected,
      maxFiles: 20001,
    });
    const listed = new Set(inventory.files);
    let bytes = 0;
    for (const file of files) {
      if (!selected.includes(file) || bytes >= 16_000_000) {
        result.set(file, { state: "unknown (validation budget)" });
        continue;
      }
      if (!listed.has(file)) {
        const blocked = [...inventory.excluded, ...inventory.unavailable].some(
          (p) => !p || file === p || file.startsWith(p + "/"),
        );
        result.set(file, {
          state:
            blocked || inventory.limited
              ? "unknown (outside observed scope)"
              : "removed",
        });
        continue;
      }
      try {
        const captured = await captureFile(this.root, file, 2_000_000);
        bytes += captured.bytes.length;
        result.set(file, { hash: hash(captured.bytes), state: "present" });
      } catch {
        result.set(file, { state: "unknown (unavailable source)" });
      }
    }
    return result;
  }
  private assess(
    claim: SavedClaim,
    snapshot: HistoricalSnapshot,
    live?: Map<string, { hash?: string; state: string }>,
  ): Validity {
    const reasons: string[] = [];
    let review = false,
      unknown = false;
    for (const citation of [...claim.evidence, ...claim.context]) {
      const l = citation.location;
      try {
        resolveCitation(this.journal, citation);
      } catch {
        unknown = true;
        reasons.push("Saved evidence unavailable or inconsistent: " + l.file);
        continue;
      }
      const next = snapshot.files.find((e) => e.path === l.file);
      if (
        (!snapshot.full && !live) ||
        snapshot.coverage.unavailable.some(
          (p) => !p || l.file === p || l.file.startsWith(p + "/"),
        ) ||
        !next ||
        ["excluded", "unavailable"].includes(next.status)
      ) {
        unknown = true;
        reasons.push("Snapshot coverage insufficient: " + l.file);
      } else if (next.status === "deleted") {
        review = true;
        reasons.push("Supporting source removed: " + l.file);
      } else if (
        !next.revisionId ||
        this.journal.revision(next.revisionId).hash !== l.fileHash
      ) {
        review = true;
        reasons.push(
          "Supporting file or dependency context changed: " + l.file,
        );
      }
      const actual = live?.get(l.file);
      if (actual?.state.startsWith("unknown")) {
        unknown = true;
        reasons.push(actual.state + ": " + l.file);
      } else if (
        actual &&
        (actual.state === "removed" || actual.hash !== l.fileHash)
      ) {
        review = true;
        reasons.push("Working tree differs from claim evidence: " + l.file);
      }
    }
    return {
      status: unknown ? "unknown" : review ? "review" : "current",
      reasons: [...new Set(reasons)],
    };
  }
  async context(args: {
    query: string;
    snapshotId?: number;
    maxBytes?: number;
    limit?: number;
    paths?: string[];
  }) {
    const maxBytes = args.maxBytes ?? 6144,
      limit = args.limit ?? 5;
    if (
      !args.query.trim() ||
      args.query.length > 500 ||
      !Number.isInteger(maxBytes) ||
      maxBytes < 1024 ||
      maxBytes > 24000 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 10
    )
      throw Error("Invalid context query or budget");
    const paths=(args.paths??[]).map(p=>p.replace(/\\/g,'/').replace(/^\.\//,'').replace(/\/$/,''));
    if (paths.length > 12) throw Error("Too many paths");
    paths.filter(p=>p!=='.').forEach(validPath);
    const snapshotId = args.snapshotId ?? this.latestSnapshotId();
    const snapshot = this.snapshots.inspectSnapshot(snapshotId);
    const candidates = this.store.search(
      [args.query, ...paths].join(" "),
      snapshotId,
      Math.min(50, limit * 4 + 1),
    ).map(record=>({...record,claims:record.claims.filter(claim=>[...claim.evidence,...claim.context].every(c=>!paths.length||paths.some(p=>p==='.'||c.location.file===p||c.location.file.startsWith(p+'/'))))})).filter(record=>record.claims.length);
    const requested = contextTerms(args.query);
    const records = diverseFeatures(candidates, requested, limit),
      live =
        args.snapshotId === undefined
          ? await this.liveFiles(records)
          : undefined;
    const data: any = {
      schemaVersion: 1,
      snapshotId,
      perspective: live ? "working-tree-and-journal" : "captured-snapshot",
      qualification,
      features: [],
      citations: {},
      omittedClaims: 0,
      moreFeatures: candidates.length > limit,
      coverage:
        "Only declared evidence/context files are checked; unseen dependencies and runtime behavior are not verified.",
      maxBytes,
    };
    const covered = new Set<string>();
    const cards = new Map<string, any>();
    const retained = new Set<SavedClaim>();
    const append = (record: FeatureRecord, claim: SavedClaim) => {
      const existing = cards.get(record.feature.id);
      const card = existing ?? {
        id: record.feature.id,
        name: record.feature.name,
        version: record.version,
        baseSnapshotId: record.baseSnapshotId,
        claims: [],
      };
      if (!existing) data.features.push(card);
      const before = { ...data.citations };
      for (const c of [...claim.evidence, ...claim.context]) {
        const l = c.location;
        data.citations[c.id] = {
          file: l.file,
          revisionId: l.revisionId,
          startLine: l.startLine,
          endLine: l.endLine,
          fileHash: l.fileHash,
        };
      }
      const { evidence, context, ...fields } = claim;
      card.claims.push({
        ...fields,
        validity: this.assess(claim, snapshot, live),
        evidence: evidence.map((e) => e.id),
        context: context.map((e) => e.id),
      });
      if (contextBytes(data) > maxBytes - 100) {
        card.claims.pop();
        data.citations = before;
        if (!existing) data.features.pop();
        return false;
      }
      cards.set(record.feature.id, card);
      retained.add(claim);
      for (const term of claimTerms(claim)) covered.add(term);
      return true;
    };
    // Breadth first: reserve a whole, qualified purpose for each relevant feature
    // before allowing any one feature's implementation details to consume the budget.
    for (const record of records) {
      const purposes = record.claims
        .filter((c) => c.kind === "purpose")
        .sort(
          (a, b) =>
            coverageScore(claimTerms(b), requested, covered) -
            coverageScore(claimTerms(a), requested, covered),
        );
      if (!purposes.some((claim) => append(record, claim)))
        data.moreFeatures = true;
    }
    // Across features, cover still-unrepresented query terms before repeated detail.
    // Failed additions never consume coverage or leave orphan citation locators.
    const remaining = records.flatMap((record) =>
      cards.has(record.feature.id)
        ? record.claims
            .filter((claim) => !retained.has(claim))
            .map((claim) => ({ record, claim, terms: claimTerms(claim) }))
        : [],
    );
    while (remaining.length) {
      remaining.sort(
        (a, b) =>
          coverageScore(b.terms, requested, covered) -
            coverageScore(a.terms, requested, covered) ||
          coverageScore(b.terms, requested, new Set()) -
            coverageScore(a.terms, requested, new Set()) ||
          cards.get(a.record.feature.id).claims.length -
            cards.get(b.record.feature.id).claims.length,
      );
      const next = remaining.shift()!;
      append(next.record, next.claim);
    }
    data.omittedClaims =
      records.reduce((n, record) => n + record.claims.length, 0) -
      retained.size;
    if (!data.features.length)
      data.notice = candidates.length
        ? "No whole functional card fits; increase maxBytes or narrow query."
        : "No matching knowledge. Inspect source and contribute only durable discoveries.";
    if (contextBytes(data) > maxBytes) delete data.notice;
    return data;
  }
  async inspect(featureId: string, version?: number, claimId?: string) {
    const record =
      version === undefined
        ? this.store.latest(featureId)
        : this.store.version(featureId, version);
    if (!record) throw Error("Unknown feature version");
    if (claimId) {
      const claim = record.claims.find((c) => c.id === claimId);
      if (!claim) throw Error("Unknown claim");
      return { ...record, claims: [claim], partial: true };
    }
    return record;
  }
}

/** Reads never create databases or require a structural graph build. */
export async function withFeatureKnowledge<T>(
  root: string,
  write: boolean,
  fn: (service: FeatureKnowledge) => Promise<T> | T,
): Promise<T | null> {
  root = await fs.realpath(root);
  const directory = path.join(root, ".oneminute"),
    database = path.join(directory, "changes.sqlite"),
    knowledge = path.join(directory, "knowledge.sqlite");
  for (const file of [directory, database]) {
    try {
      if ((await fs.realpath(file)) !== file)
        throw Error("Knowledge paths must not contain symlinks");
    } catch (e: any) {
      if (e.code === "ENOENT" && !write) return null;
      throw e;
    }
  }
  let exists = true;
  try {
    const s = await fs.lstat(knowledge);
    if (!s.isFile() || s.isSymbolicLink())
      throw Error("Knowledge database must be a regular file");
  } catch (e: any) {
    if (e.code !== "ENOENT") throw e;
    exists = false;
  }
  const journal = new ChangeJournal(database, !write);
  let store: FeatureStore | undefined;
  try {
    if (journal.metadata("root") !== root)
      throw Error("Journal belongs to a different project");
    const first = journal.metadata('semanticJournalFirst')
      ? JSON.parse(journal.metadata('semanticJournalFirst')!)
      : journal.db.prepare("SELECT id,observedAt FROM observations ORDER BY id LIMIT 1").get();
    if (!first) {
      if (!write) return null; // Native index checkpoints do not invent agent observations.
      throw Error("Journal has no captured snapshot");
    }
    const identity = digest({
      root,
      baseline: journal.metadata("baselineAt"),
      first,
    });
    store = new FeatureStore(
      !exists && !write ? ":memory:" : knowledge,
      identity,
      exists && !write,
    );
    return await fn(new FeatureKnowledge(root, journal, store));
  } finally {
    store?.close();
    journal.close();
  }
}
