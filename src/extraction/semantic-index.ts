import type { SemanticResolver } from "./types.js";
import { hash } from "./locations.js";
export interface IndexedSemanticLink {
  occurrence: { file: string; startOffset: number; endOffset: number };
  target: { file: string; startOffset: number; endOffset: number };
  /** Include every input on which binding depends, not only the two endpoints. */
  dependencies: { file: string; fileHash: string }[];
  qualification: string;
}
/** Adapter boundary for an already produced compiler/SCIP index. Never runs an indexer.
 * Source ranges are normalized to UTF-16 by the caller. The payload is immutable
 * and its content hash participates in persistent graph freshness. */
export function capturedSemanticIndex(
  id: string,
  links: readonly IndexedSemanticLink[],
): SemanticResolver {
  if (!id || links.length > 100000) throw Error("Invalid semantic index");
  const serialized = JSON.stringify(links),
    snapshot: IndexedSemanticLink[] = JSON.parse(serialized);
  return {
    id,
    inputs: [
      ...new Set(
        snapshot.flatMap((link) => link.dependencies.map((d) => d.file)),
      ),
    ],
    version: "captured-1:" + hash(serialized),
    async resolve({ index, files }) {
      const key = (e: {
        file: string;
        startOffset: number;
        endOffset: number;
      }) => JSON.stringify([e.file, e.startOffset, e.endOffset]);
      const group = (
        items: {
          id: string;
          file: string;
          startOffset: number;
          endOffset: number;
        }[],
      ) => {
        const map = new Map<string, string[]>();
        for (const item of items) {
          const k = key(item);
          map.set(k, [...(map.get(k) ?? []), item.id]);
        }
        return map;
      };
      const occurrencesByRange = group([...index.calls, ...index.references]),
        targetsByRange = group(index.symbols),
        hashes = new Map([...files].map(([file, text]) => [file, hash(text)]));
      return snapshot.flatMap((link) => {
        if (link.dependencies.some((d) => hashes.get(d.file) !== d.fileHash))
          return [];
        const occurrences = occurrencesByRange.get(key(link.occurrence)) ?? [],
          targets = targetsByRange.get(key(link.target)) ?? [];
        if (occurrences.length !== 1 || targets.length !== 1) return [];
        return [
          {
            occurrenceId: occurrences[0],
            targetId: targets[0],
            dependencies: link.dependencies.map((d) => ({ ...d })),
            qualification: link.qualification,
          },
        ];
      });
    },
  };
}
