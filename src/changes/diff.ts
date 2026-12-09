import { diffArrays } from "diff";
import type { DiffHunk } from "./types.js";

export function decodeText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  const text = bytes.toString("utf8");
  // Round trip rejects invalid UTF-8 without dropping the BOM or legitimate U+FFFD.
  return Buffer.from(text, "utf8").equals(bytes) ? text : null;
}
export function exactDiff(before: string, after: string) {
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  // Bound pathological quadratic work; never claim a partial result is exact.
  const oldLines = lines(before),
    newLines = lines(after);
  if (oldLines.length + newLines.length > 200_000) return null;
  const changes = diffArrays(oldLines, newLines, { maxEditLength: 4_096 });
  if (!changes) return null;
  const hunks: DiffHunk[] = [];
  let oldLine = 1,
    newLine = 1,
    addedLines = 0,
    removedLines = 0;
  let hunk: DiffHunk | undefined;
  for (const part of changes) {
    if (!part.added && !part.removed) {
      hunk = undefined;
      oldLine += part.value.length;
      newLine += part.value.length;
      continue;
    }
    if (!hunk) {
      hunk = {
        oldStart: oldLine,
        newStart: newLine,
        oldLines: 0,
        newLines: 0,
        removed: [],
        added: [],
      };
      hunks.push(hunk);
    }
    if (part.removed) {
      hunk.removed.push(...part.value);
      hunk.oldLines += part.value.length;
      oldLine += part.value.length;
      removedLines += part.value.length;
    } else {
      hunk.added.push(...part.value);
      hunk.newLines += part.value.length;
      newLine += part.value.length;
      addedLines += part.value.length;
    }
  }
  return { hunks, addedLines, removedLines };
}
