/** Locations use one-based inclusive lines and zero-based, end-exclusive UTF-16 offsets. */
export interface EvidenceLocation {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
  /** SHA-256 of the exact source range. */
  contentHash: string;
  /** SHA-256 of the containing file snapshot. */
  fileHash: string;
}
export interface FileEvidence extends EvidenceLocation {
  kind: "file";
}
export type SymbolKind =
  | "function"
  | "class"
  | "method"
  | "constructor"
  | "getter"
  | "setter"
  | "interface"
  | "type-alias"
  | "variable"
  | "property"
  | "struct"
  | "enum"
  | "module";
export interface SymbolEvidence extends EvidenceLocation {
  kind: SymbolKind;
  name: string;
  parentId: string;
  /** Source-written declaration header, without the implementation body. */
  signature: string;
  hasBody: boolean;
}
export type Resolution = "resolved" | "unresolved";
export interface ReferenceEvidence extends EvidenceLocation {
  kind: "reference";
  name: string;
  containerId: string;
  resolution: Resolution;
  targetId?: string;
  reason?: string;
}
export interface CallEvidence extends EvidenceLocation {
  kind: "call" | "construct";
  callee: string;
  containerId: string;
  /** Null for calls outside a function/method, including top-level initializers. */
  callerId: string | null;
  resolution: Resolution;
  targetId?: string;
  /** A static declaration link, not proof of runtime dispatch or execution. */
  relationship: "static-call" | "static-construction";
  reason?: string;
}
export type EvidenceItem =
  FileEvidence | SymbolEvidence | ReferenceEvidence | CallEvidence;
export interface RelationEvidence {
  id: string;
  producer: string;
  parts: EvidenceLocation[];
  qualification: string;
}
export interface EvidenceIndex {
  version: 1;
  files: FileEvidence[];
  symbols: SymbolEvidence[];
  references: ReferenceEvidence[];
  calls: CallEvidence[];
  warnings: string[];
  relations?: RelationEvidence[];
}
export interface EvidenceResult {
  index: EvidenceIndex;
  /** Reads the captured local snapshot, never an arbitrary filesystem path. */
  getExcerpt(id: string): string;
}
