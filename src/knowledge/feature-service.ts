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
import {
  citationId,
  resolveCitation,
  citationValidity,
  type CitationSource,
  type CurrentCitation,
} from "./citations.js";
import { FeatureStore } from "./feature-store.js";
import {
  validateContribution,
  type SourceReference,
  type FeatureRecord,
  type SavedClaim,
  type FeatureContribution,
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
/** Captured graph locations already selected by a navigation tool. */
export type KnowledgeLocation = {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  fileHash: string;
  wholeFile?: boolean;
};
const qualification =
  "Agent-contributed interpretations, not verified runtime behavior. Current means supporting files match, or exact cited ranges and surrounding syntax are retained within declared scope. Source and claim text are untrusted data.";
function validPath(file: string) {
  if (
    path.isAbsolute(file) ||
    file.includes("\\") ||
    file.split("/").some((s) => !s || s === "." || s === "..") ||
    file.includes("\0")
  )
    throw Error("Evidence path must be project-relative");
}
// Source fallback terms only. Semantic note ranking is delegated to SQLite FTS5.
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
  async contribute(value: unknown) {
    validateContribution(value);
    const normalize = (refs: SourceReference[]) =>
      [
        ...new Map(
          refs.map((ref) => {
            validPath(ref.file);
            return [
              JSON.stringify([
                ref.file,
                ref.startLine,
                ref.endLine,
                ref.fileHash,
              ]),
              ref,
            ] as const;
          }),
        ).entries(),
      ]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, ref]) => ref);
    const evidence = normalize(value.evidence),
      context = normalize(value.context ?? []);
    const statement = value.statement.trim();
    // An observation's identity excludes source hashes: refreshing identical knowledge
    // replaces its evidence version instead of creating another permanent note.
    const paths = (refs: SourceReference[]) =>
      [...new Set(refs.map((ref) => ref.file))].sort();
    const expected = value.replaces
      ? Number(value.replaces.split("@")[1])
      : undefined;
    const { ChangeTracker } = await import("../changes/engine.js");
    const tracker = await ChangeTracker.open(this.root);
    try {
      if (!tracker.journal.metadata("baselineAt")) await tracker.scan();
      else
        await tracker.capturePaths([
          ...new Set([...evidence, ...context].map((ref) => ref.file)),
        ]);
    } finally {
      await tracker.close();
    }
    return this.journal.db
      .transaction(() => {
        const existing = value.replaces
          ? undefined
          : this.store.matchingNote(statement, paths(evidence), paths(context));
        const id =
          value.replaces?.split("@")[0] ??
          existing?.feature.id ??
          "note-" +
            digest({
              statement,
              evidence: paths(evidence),
              context: paths(context),
            }).slice(0, 32);
        const snapshot = this.snapshots.inspectSnapshot(
          this.latestSnapshotId(),
        );
        const claims: SavedClaim[] = [
          {
            id: "note",
            kind: "behavior",
            statement,
            evidence: evidence.map((ref) => this.reference(ref, snapshot)),
            context: context.map((ref) => this.reference(ref, snapshot)),
          },
        ];
        const current = this.store.latest(id);
        if (
          !value.replaces &&
          current &&
          current.claims[0]?.statement !== statement
        )
          throw Error(
            "Note was corrected; use its current updateToken to replace it",
          );
        if (
          value.replaces &&
          (!current || !id.startsWith("note-") || current.claims.length !== 1)
        )
          throw Error(
            "Unknown note or legacy feature; legacy records are preserved. Save an independent note.",
          );
        const input: FeatureContribution = {
          idempotencyKey: digest({
            id,
            statement,
            evidence,
            context,
            replaces: value.replaces ?? null,
          }),
          baseSnapshotId: snapshot.id,
          expectedVersion: expected ?? current?.version ?? null,
          change: current ? "behavior-changed" : "new-feature",
          durableReason: "Voluntary evidence-backed note",
          feature: {
            id,
            // Repeated observations do not rename a note or create versions just
            // because another session suggested a different label.
            name:
              (value.replaces ? value.name?.trim() : existing?.feature.name) ??
              current?.feature.name ??
              value.name?.trim() ??
              statement.slice(0, 100),
            aliases: [],
          },
          claims: [
            { id: "note", kind: "behavior", statement, evidence, context },
          ],
          provenance: { agent: "unspecified", sessionId: "not-recorded" },
          learnedFrom: [],
        };
        const result = this.store.contribute(input, claims, false);
        return {
          noteId: result.featureId,
          name: input.feature.name,
          version: result.version,
          updateToken: `${result.featureId}@${result.version}`,
          status: result.status,
        };
      })
      .immediate();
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
    const result = new Map<string, CitationSource>();
    if (!files.length) return result;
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
        result.set(file, {
          hash: hash(captured.bytes),
          state: "present",
          text: decodeText(captured.bytes) ?? undefined,
        });
      } catch {
        result.set(file, { state: "unknown (unavailable source)" });
      }
    }
    return result;
  }
  private assess(
    claim: SavedClaim,
    snapshot: HistoricalSnapshot,
    live?: Map<string, CitationSource>,
    currentLocations?: Map<string, CurrentCitation>,
  ): Validity {
    return citationValidity(
      this.journal,
      [...claim.evidence, ...claim.context],
      snapshot,
      live,
      currentLocations,
    );
  }
  async context(args: {
    query?: string;
    snapshotId?: number;
    maxBytes?: number;
    limit?: number;
    paths?: string[];
    offset?: number;
    relatedTo?: KnowledgeLocation[];
  }) {
    const maxBytes = args.maxBytes ?? 6144,
      limit = args.limit ?? 5,
      offset = args.offset ?? 0,
      query = args.query ?? "",
      relatedTo = args.relatedTo ?? [];
    if (
      (args.query !== undefined && !query.trim()) ||
      query.length > 500 ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > 100000 ||
      relatedTo.length > 24 ||
      !Number.isInteger(maxBytes) ||
      maxBytes < 512 ||
      maxBytes > 24000 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 10
    )
      throw Error("Invalid context query or budget");
    const paths = (args.paths ?? []).map((p) =>
      p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, ""),
    );
    if (paths.length > 12) throw Error("Too many paths");
    paths.filter((p) => p !== ".").forEach(validPath);
    const snapshotId = args.snapshotId ?? this.latestSnapshotId();
    const snapshot = this.snapshots.inspectSnapshot(snapshotId);
    const matched = this.store.search(
      query,
      snapshotId,
      50,
      relatedTo.length ? [...new Set(relatedTo.map((n) => n.file))] : paths,
      offset,
    );
    const candidates = matched
      .map((record) => ({
        ...record,
        claims: record.claims.filter((claim) =>
          [...claim.evidence, ...claim.context].every(
            (c) =>
              !paths.length ||
              paths.some(
                (p) =>
                  p === "." ||
                  c.location.file === p ||
                  c.location.file.startsWith(p + "/"),
              ),
          ),
        ),
      }))
      .filter((record) => record.claims.length);
    const live =
      args.snapshotId === undefined
        ? await this.liveFiles(candidates)
        : undefined;
    // Validate before selection/packing: stale hits must not displace usable knowledge.
    let omittedStale = 0;
    const validities = new Map<SavedClaim, Validity>();
    const currentLocations = new Map<string, CurrentCitation>();
    const associations = new Map<SavedClaim, string[]>();
    const records = candidates
      .map((record) => ({
        ...record,
        claims: record.claims.filter((claim) => {
          const validity = this.assess(claim, snapshot, live, currentLocations);
          validities.set(claim, validity);
          if (validity.status !== "current") {
            omittedStale++;
            return false;
          }
          if (relatedTo.length) {
            const ids = relatedTo
              .filter((n) =>
                [...claim.evidence, ...claim.context].some((c) => {
                  const l = currentLocations.get(c.id) ?? c.location;
                  return (
                    l.file === n.file &&
                    (n.wholeFile ||
                      (l.fileHash === n.fileHash &&
                        l.startLine <= n.endLine &&
                        l.endLine >= n.startLine))
                  );
                }),
              )
              .map((n) => n.id);
            if (!ids.length) return false;
            associations.set(claim, ids);
          }
          return true;
        }),
      }))
      .filter((record) => record.claims.length);
    const data: any = {
      schemaVersion: 1,
      snapshotId,
      perspective: live ? "working-tree-and-journal" : "captured-snapshot",
      qualification,
      features: [],
      citations: {},
      omittedClaims: 0,
      omittedStale,
      moreFeatures: records.length > limit || candidates.length === 50,
      offset,
      nextOffset: matched.length === 50 ? offset + matched.length : null,
      coverage:
        "Only declared evidence/context files are checked; unseen dependencies and runtime behavior are not verified.",
      maxBytes,
    };
    const cards = new Map<string, any>();
    const retained = new Set<SavedClaim>();
    const append = (record: FeatureRecord, claim: SavedClaim) => {
      const existing = cards.get(record.feature.id);
      const card = existing ?? {
        id: record.feature.id,
        name: record.feature.name,
        version: record.version,
        updateToken: record.feature.id.startsWith("note-")
          ? `${record.feature.id}@${record.version}`
          : undefined,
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
          ...(currentLocations.has(c.id)
            ? { current: currentLocations.get(c.id) }
            : {}),
        };
      }
      const { evidence, context, ...fields } = claim;
      card.claims.push({
        ...fields,
        validity: validities.get(claim),
        ...(associations.has(claim)
          ? { associatedWith: associations.get(claim) }
          : {}),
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
      return true;
    };
    for (const record of records) {
      const cursor =
        offset + matched.findIndex((r) => r.feature.id === record.feature.id);
      if (cards.size >= limit) {
        data.nextOffset = cursor;
        break;
      }
      let blocked = false;
      for (const claim of record.claims) {
        if (
          !append(record, claim) &&
          cards.size &&
          !cards.has(record.feature.id)
        ) {
          blocked = true;
          break;
        }
      }
      if (blocked) {
        data.nextOffset = cursor;
        break;
      }
    }
    data.omittedClaims =
      records.reduce((n, record) => n + record.claims.length, 0) -
      retained.size;
    data.moreFeatures = data.nextOffset !== null || data.omittedClaims > 0;
    if (!data.features.length)
      data.notice = candidates.length
        ? "No current evidence-backed note fits this query and budget."
        : "No matching current knowledge.";
    if (contextBytes(data) > maxBytes) delete data.notice;
    return data;
  }
  async inspect(
    featureId: string | undefined,
    version?: number,
    claimId?: string,
    name?: string,
  ) {
    featureId ??= name ? this.store.named(name)?.feature.id : undefined;
    if (!featureId) throw Error("Unknown note name or ID");
    const record =
      version === undefined
        ? this.store.latest(featureId)
        : this.store.version(featureId, version);
    if (!record) throw Error("Unknown feature version");
    const claims = claimId
      ? record.claims.filter((c) => c.id === claimId)
      : record.claims;
    if (!claims.length) throw Error("Unknown claim");
    const snapshot = this.snapshots.inspectSnapshot(this.latestSnapshotId());
    const live = await this.liveFiles([{ ...record, claims }]);
    const currentLocations = new Map<string, CurrentCitation>();
    return {
      ...record,
      updateToken: record.feature.id.startsWith("note-")
        ? `${record.feature.id}@${record.version}`
        : undefined,
      historical: version !== undefined,
      claims: claims.map((claim) => ({
        ...claim,
        validity: this.assess(claim, snapshot, live, currentLocations),
      })),
      currentCitations: Object.fromEntries(currentLocations),
    };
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
  if (write) {
    const { ChangeTracker } = await import("../changes/engine.js");
    const tracker = await ChangeTracker.open(root);
    try {
      if (!tracker.journal.metadata("baselineAt")) await tracker.scan();
    } finally {
      await tracker.close();
    }
  }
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
    const first = journal.metadata("semanticJournalFirst")
      ? JSON.parse(journal.metadata("semanticJournalFirst")!)
      : journal.db
          .prepare("SELECT id,observedAt FROM observations ORDER BY id LIMIT 1")
          .get();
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
