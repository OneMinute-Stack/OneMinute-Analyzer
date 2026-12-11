import { createHash } from "node:crypto";
import type { EvidenceIndex, EvidenceLocation } from "../evidence-types.js";
export const hash = (text: string | Buffer) =>
  createHash("sha256").update(text).digest("hex");
let lastText: string | undefined,
  lastHash = "",
  lineStarts: number[] = [];
function sourceInfo(text: string) {
  if (text !== lastText) {
    lastText = text;
    lastHash = hash(text);
    lineStarts = [0];
    for (let i = 0; i < text.length; i++)
      if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const line = (offset: number) => {
    let low = 0,
      high = lineStarts.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (lineStarts[mid] <= offset) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  return { fileHash: lastHash, line };
}
export function location(
  file: string,
  text: string,
  start: number,
  end: number,
  kind = "source",
): EvidenceLocation {
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    end > text.length
  )
    throw Error("Invalid captured range");
  const { fileHash, line } = sourceInfo(text),
    contentHash = hash(text.slice(start, end));
  return {
    id: "evidence:" + hash(JSON.stringify([file, fileHash, start, end, kind])),
    file,
    fileHash,
    contentHash,
    startOffset: start,
    endOffset: end,
    startLine: line(start),
    endLine: line(end),
  };
}
export function evidenceLocations(
  index: EvidenceIndex,
  id: string,
): EvidenceLocation[] {
  const relation = index.relations?.find((r) => r.id === id);
  if (relation) return relation.parts;
  const item = [
    ...index.files,
    ...index.symbols,
    ...index.calls,
    ...index.references,
  ].find((e) => e.id === id);
  return item ? [item] : [];
}
export function verifiedExcerpt(part: EvidenceLocation, text: string) {
  if (
    hash(text) !== part.fileHash ||
    part.startOffset < 0 ||
    part.endOffset > text.length ||
    hash(text.slice(part.startOffset, part.endOffset)) !== part.contentHash
  )
    throw Error("Captured relationship evidence mismatch");
  return text.slice(part.startOffset, part.endOffset);
}
