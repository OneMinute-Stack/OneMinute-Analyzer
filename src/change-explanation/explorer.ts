import { ChangeJournal } from '../changes/store.js';
import { Store } from '../explanation/providers/store.js';
import type { ExplanationRecord } from './types.js';
import { StructuralIntelligence } from '../structural/service.js';

/** Read-only dashboard projection; never loads an inference provider. */
export async function changeExplorerData(database: string, records: string, id?: number, after = 0) {
  const journal = new ChangeJournal(database);
  try {
    if (id === undefined) {
      const changes = journal.changes(after, 100);
      return { changes: changes.map(change => { const diff = journal.diff(change.id); return {...change, addedLines: diff.addedLines, removedLines: diff.removedLines}; }), next: changes.length === 100 ? changes.at(-1)!.id : null };
    }
    const diff = journal.diff(id);
    const explanations = [];
    let unavailableRecords = 0;
    const store = new Store(records);
    let saved: import("../explanation/providers/types.js").Stored<{type: string; record: ExplanationRecord}>[];
    try { saved = await store.list<{type: string; record: ExplanationRecord}>('finding'); }
    catch { saved = []; unavailableRecords++; }
    for (const item of saved) {
      const record = item.data.record;
      if (item.data.type !== 'change-explanation' || !record || record.status !== 'validated' ||
        (record.identity as any)?.changeId !== id) continue;
      for (const part of record.parts) {
        if (part.status !== 'validated' || !part.explanation || part.validationErrors.length) continue;
        const supplied = part.supplied as any;
        const inputs = supplied?.context?.inputs;
        if (inputs?.beforeRevisionId !== diff.previousRevisionId || inputs?.afterRevisionId !== diff.currentRevisionId) continue;
        // Bind saved evidence to this journal, not merely coincidentally equal revision IDs.
        const citations = supplied?.citations ?? {};
        try {
          if (!Object.keys(citations).length) continue;
          for (const c of Object.values(citations) as any[]) {
            const revision = journal.revision(c.revision);
            const bytes = journal.content(c.revision);
            if (revision.path !== c.file || typeof c.text !== 'string' ||
              !Number.isInteger(c.start) || !Number.isInteger(c.end) || c.start < 0 || c.end < c.start ||
              bytes.toString('utf8').slice(c.start, c.end) !== c.text) throw Error('Citation mismatch');
          }
          for (const node of (part.topology as any)?.nodes ?? []) {
            if (node.location?.revisionId && journal.revision(node.location.revisionId).hash !== node.location.fileHash)
              throw Error('Revision hash mismatch');
          }
          explanations.push({ id: item.id, model: record.model, explanation: part.explanation,
            citations, topology: part.topology, limitations: record.coverage.limitations,
            observedCoverage: supplied.context.coverage?.limitations ?? [] });
        } catch { unavailableRecords++; }
      }
    }
    // Reuse immutable revision analysis when no AI interpretation has been saved.
    // This is a separate deterministic result, never an explanation record.
    const structural = explanations.length ? null : await new StructuralIntelligence(journal).compareChange(id);
    const structuralCitations = Object.fromEntries((structural?.nodes ?? []).map(node => {
      const l = node.location;
      return [node.id, { file: l.file, revision: l.revisionId, start: l.startOffset,
        end: l.endOffset, text: journal.content(l.revisionId).toString('utf8').slice(l.startOffset, l.endOffset) }];
    }));
    return { diff, explanations, structural, structuralCitations, unavailableRecords };
  } finally { journal.close(); }
}
export type ChangeExplorerDetail = Awaited<ReturnType<typeof changeExplorerData>>;
