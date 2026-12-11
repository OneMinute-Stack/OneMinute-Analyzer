export { analyzeProject } from "./analyzer.js";
export { NativeProjectGraph } from "./project-engine/graph.js";
export { buildNativeProjectEngine } from "./project-engine/build.js";
export { NativeProjectIndex } from "./project-engine/store.js";
export { detectCommunities } from "./project-engine/communities.js";
export type { CommunityEdge, CommunityOptions } from "./project-engine/communities.js";
export type { GraphNode, GraphEdge, GraphInput, TraversalOptions } from "./project-engine/graph.js";
export { ExperimentalExecutor as ExplanationExecutor } from "./explanation/providers/executor.js";
export { Store as ExplanationStore } from "./explanation/providers/store.js";
export type {
  ExplainProjectOptions,
  ProjectExplanation,
  ModuleNode,
  ModuleEdge,
  GraphCitation,
  GraphSourceRelationship,
  ExplanationProvider,
  ExplanationModelSelection,
} from "./explanation/types.js";
export { startServer } from "./server.js";
export type {
  Analysis,
  ProjectPackage,
  DependencySection,
  SourceFile,
  Module,
  Connection,
  Layer,
  ImportRef,
} from "./types.js";
export { buildEvidenceIndex } from "./evidence.js";
export type {
  EvidenceIndex,
  EvidenceResult,
  EvidenceItem,
  EvidenceLocation,
  FileEvidence,
  SymbolEvidence,
  SymbolKind,
  ReferenceEvidence,
  CallEvidence,
  Resolution,
} from "./evidence-types.js";
export { InferenceError } from "./inference/types.js";
export type {
  LocalInferenceProvider,
  LocalModel,
  InferenceMessage,
  InferenceControl,
  StructuredRequest,
  StructuredResult,
  InferenceErrorCode,
} from "./inference/types.js";
export { buildProjectBrief, planProjectBrief } from "./project-brief.js";
export type {
  ProjectBrief,
  ProjectBriefResult,
  ProjectBriefOptions,
  BriefEvidence,
  BriefEvidenceKind,
  BriefBoundary,
  BriefPlanBudget,
  ProjectBriefPlan,
} from "./project-brief.js";
export { buildNavigator } from "./experimental/navigator.js";
export type {
  Navigator,
  NavigationNode,
  NavigationEdge,
  Inspection,
} from "./experimental/navigator.js";

export { ChangeTracker } from "./changes/engine.js";
export { ChangeJournal } from "./changes/store.js";
export { ChokidarAdapter } from "./changes/watcher.js";
export type {
  Change,
  ChangeType,
  Revision,
  ChangeDiff,
  DiffHunk,
  ScanResult,
  TrackingOptions,
  EventAdapter,
  ObservationReason,
} from "./changes/types.js";

export type {
  AgentEvent,
  AgentTask,
  TaskChangeAssociation,
  Capabilities,
} from "./agents/types.js";
export { AgentCollector } from "./agents/collector.js";
export { AgentStore } from "./agents/store.js";

export { SourceSnapshot } from "./source-snapshot.js";
export { analyzeSnapshot } from "./analyzer.js";
export { buildSnapshotEvidence } from "./evidence.js";
export { SnapshotReader } from "./changes/snapshots.js";
export type { HistoricalSnapshot, SnapshotEntry } from "./changes/snapshots.js";
export { StructuralIntelligence } from "./structural/service.js";
export type { RevisionComparison } from "./structural/service.js";
export type {
  StructuralResult,
  TaskStructuralResult,
  StructuralNode,
  StructuralEdge,
  StructuralMatch,
  RevisionLocation,
  AnalysisOptions,
} from "./structural/types.js";
export { structuralResultSchema } from "./structural/schema.js";

export { ChangeKnowledge } from "./knowledge/context.js";
export { KnowledgeStore } from "./knowledge/store.js";
export { assessKnowledge } from "./knowledge/validity.js";
export type { EvidenceValidity, KnowledgeAssessment, CitationRecord, ContextBudget, CompactContext, PreparedKnowledge } from "./knowledge/types.js";

export type { ExplanationRecord, BehaviorExplanation } from "./change-explanation/types.js";

export { createOpenAIProvider } from "./explanation/providers/openai.js";

export { RequestHistory } from './agents/requests.js';

export { FeatureKnowledge, withFeatureKnowledge } from "./knowledge/feature-service.js";
export { FeatureStore } from "./knowledge/feature-store.js";
export type { NoteContribution, FeatureContribution, FeatureRecord, FeatureClaim as SemanticFeatureClaim } from "./knowledge/features.js";

export {registerLanguagePack,languagePacks} from './extraction/registry.js';
export type {LanguagePack} from './extraction/registry.js';
export type {SemanticResolver,SemanticLink} from './extraction/types.js';
export type {ExtractionOptions} from './extraction/pipeline.js';
export type {RelationEvidence} from './evidence-types.js';
export {capturedSemanticIndex} from './extraction/semantic-index.js';
export type {IndexedSemanticLink} from './extraction/semantic-index.js';
