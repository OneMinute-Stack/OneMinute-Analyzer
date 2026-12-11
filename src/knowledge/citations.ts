import { createHash } from "node:crypto";
import type { ChangeJournal } from "../changes/store.js";
import type { CitationRecord } from "./types.js";
import type { RevisionLocation } from "../structural/types.js";
import { SourceSnapshot } from "../source-snapshot.js";
import { exactDiff } from "../changes/diff.js";
import {
  textClassification,
  hasSyntaxDirective,
} from "../structural/syntax.js";
import { typescriptExtension } from "../extraction/registry.js";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export function citationId(l: RevisionLocation) {
  return (
    "c" +
    hash(
      JSON.stringify([
        l.file,
        l.revisionId,
        l.startOffset,
        l.endOffset,
        l.fileHash,
        l.contentHash,
      ]),
    ).slice(0, 20)
  );
}
/** Shared by change assessments and semantic contributions. Offsets are UTF-16 code units. */
export function resolveCitation(
  journal: ChangeJournal,
  citation: CitationRecord,
) {
  const l = citation.location,
    r = journal.revision(l.revisionId);
  if (
    citation.id !== citationId(l) ||
    r.path !== l.file ||
    r.hash !== l.fileHash ||
    !Number.isSafeInteger(l.startOffset) ||
    !Number.isSafeInteger(l.endOffset) ||
    l.startOffset < 0 ||
    l.endOffset < l.startOffset
  )
    throw Error("Citation identity mismatch");
  const text = journal.content(l.revisionId).toString("utf8");
  const excerpt = text.slice(l.startOffset, l.endOffset);
  if (l.endOffset > text.length || hash(excerpt) !== l.contentHash)
    throw Error("Citation content mismatch");
  return excerpt;
}

export type CurrentCitation = Omit<RevisionLocation, "id" | "revisionId"> & {
  revisionId: number | null;
};
export type CitationSource = {
  hash?: string;
  state: string;
  text?: string;
  revisionId?: number;
  comparisons?: Map<string, ReturnType<typeof exactDiff>>;
};

/** Reuse the existing structural classifier and bounded exact diff. A matching
 * quote alone is insufficient: the whole file's significant syntax must agree.
 * Unsupported languages and substantive/ambiguous edits still require review. */
function reassociate(
  journal: ChangeJournal,
  l: RevisionLocation,
  next: CitationSource,
): CurrentCitation | undefined {
  if (!next.text || !next.hash || !typescriptExtension(l.file)) return;
  const before = journal.content(l.revisionId).toString("utf8");
  if (before.length + next.text.length > 512_000) return;
  // Never use a lossy UTF-8 decoding as structural evidence for captured bytes.
  if (hash(before) !== l.fileHash || hash(next.text) !== next.hash) return;
  if (before.slice(0, l.startOffset).split("\n").length !== l.startLine) return;
  const column =
    l.startOffset -
    (l.startOffset === 0 ? 0 : before.lastIndexOf("\n", l.startOffset - 1) + 1);
  next.comparisons ??= new Map();
  if (!next.comparisons.has(l.fileHash)) {
    let diff: ReturnType<typeof exactDiff> = null;
    try {
      if (!hasSyntaxDirective(before) && !hasSyntaxDirective(next.text)) {
        const a = new SourceSnapshot(new Map([[l.file, before]])),
          b = new SourceSnapshot(new Map([[l.file, next.text]]));
        const classification = textClassification(
          before,
          next.text,
          a.parse(l.file, before),
          b.parse(l.file, next.text),
        );
        if (["comment-only", "formatting-only"].includes(classification))
          diff = exactDiff(before, next.text);
      }
    } catch {
      /* Unproven or over-budget syntax cannot retain a claim. */
    }
    next.comparisons.set(l.fileHash, diff);
  }
  const diff = next.comparisons.get(l.fileHash);
  if (!diff) return;
  const endLine = before
    .slice(0, Math.max(l.startOffset, l.endOffset - 1))
    .split("\n").length;
  let shift = 0;
  for (const h of diff.hunks) {
    if (h.oldStart + h.oldLines <= l.startLine)
      shift += h.newLines - h.oldLines;
    else if (h.oldStart <= endLine) return;
  }
  const startLine = l.startLine + shift;
  const lines = next.text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  if (startLine < 1 || startLine > lines.length) return;
  const startOffset = lines
      .slice(0, startLine - 1)
      .reduce((n, s) => n + s.length, column),
    endOffset = startOffset + l.endOffset - l.startOffset;
  if (
    endOffset > next.text.length ||
    hash(next.text.slice(startOffset, endOffset)) !== l.contentHash
  )
    return;
  return {
    file: l.file,
    fileHash: next.hash,
    contentHash: l.contentHash,
    startOffset,
    endOffset,
    startLine,
    endLine: l.endLine + shift,
    revisionId: next.revisionId ?? null,
  };
}

/** Shared current-evidence check for note retrieval and detail reads. Saved
 * citations remain immutable; separately qualified locations describe retained
 * evidence in a changed file, including unjournaled working-tree versions. */
export function citationValidity(
  journal: ChangeJournal,
  citations: CitationRecord[],
  snapshot: import("../changes/snapshots.js").HistoricalSnapshot,
  live?: Map<string, CitationSource>,
  currentLocations?: Map<string, CurrentCitation>,
): { status: "current" | "review" | "unknown"; reasons: string[] } {
  const reasons = new Set<string>();
  let review = false,
    unknown = false;
  for (const citation of citations) {
    const l = citation.location;
    try {
      resolveCitation(journal, citation);
    } catch {
      unknown = true;
      reasons.add("Saved evidence unavailable or inconsistent: " + l.file);
      continue;
    }
    // Live evidence is authoritative for a current query even if the watcher has
    // not captured a change (or a reversion) yet. Historical reads use only snapshots.
    if (live) {
      const actual = live.get(l.file);
      if (!actual || actual.state.startsWith("unknown")) {
        unknown = true;
        reasons.add(
          "Source unavailable within validation budget/scope: " + l.file,
        );
      } else if (actual.state !== "present" || actual.hash !== l.fileHash) {
        const retained =
          actual.state === "present"
            ? reassociate(journal, l, actual)
            : undefined;
        if (retained) {
          currentLocations?.set(citation.id, retained);
          reasons.add(
            "Exact cited range retained; surrounding syntax unchanged: " +
              l.file,
          );
        } else {
          review = true;
          reasons.add(
            "Supporting source or dependency changed or cannot be revalidated: " +
              l.file,
          );
        }
      }
      continue;
    }
    const next = snapshot.files.find((e) => e.path === l.file);
    if (
      !snapshot.full ||
      !next ||
      ["excluded", "unavailable"].includes(next.status) ||
      snapshot.coverage.unavailable.some(
        (p) => !p || l.file === p || l.file.startsWith(p + "/"),
      )
    ) {
      unknown = true;
      reasons.add("Snapshot coverage insufficient: " + l.file);
    } else if (
      next.status !== "present" ||
      !next.revisionId ||
      journal.revision(next.revisionId).hash !== l.fileHash
    ) {
      const retained =
        next.status === "present" && next.revisionId
          ? reassociate(journal, l, {
              state: "present",
              revisionId: next.revisionId,
              hash: journal.revision(next.revisionId).hash,
              text: journal.content(next.revisionId).toString("utf8"),
            })
          : undefined;
      if (retained) {
        currentLocations?.set(citation.id, retained);
        reasons.add(
          "Exact cited range retained; surrounding syntax unchanged: " + l.file,
        );
      } else {
        review = true;
        reasons.add(
          "Supporting source or dependency changed or cannot be revalidated: " +
            l.file,
        );
      }
    }
  }
  return {
    status: unknown ? "unknown" : review ? "review" : "current",
    reasons: [...reasons],
  };
}
