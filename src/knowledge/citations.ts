import { createHash } from "node:crypto";
import type { ChangeJournal } from "../changes/store.js";
import type { CitationRecord } from "./types.js";
import type { RevisionLocation } from "../structural/types.js";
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
