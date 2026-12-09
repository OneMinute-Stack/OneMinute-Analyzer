export type Layer = "Frontend" | "Backend" | "Shared";
export interface ImportRef {
  specifier: string;
  line: number;
  target?: string;
  kind: "local" | "external" | "unresolved";
}
export interface SourceFile {
  id: string;
  moduleId: string;
  packageId: string | null;
  layer: Layer;
  role: string;
  exports: string[];
  imports: ImportRef[];
}
export interface Module {
  packageId: string | null;
  id: string;
  name: string;
  directory: string;
  layer: Layer;
  role: string;
  files: string[];
}
export interface Connection {
  source: string;
  target: string;
  count: number;
  files: { source: string; target: string; line: number }[];
}
export interface Analysis {
  name: string;
  framework: string;
  frameworkEvidence: string[];
  analyzedAt: string;
  packages: ProjectPackage[];
  repositoryFiles: string[];
  files: SourceFile[];
  modules: Module[];
  connections: Connection[];
  warnings: string[];
  stats: {
    imports: number;
    resolved: number;
    external: number;
    unresolved: number;
  };
}

export type DependencySection =
  | "dependencies"
  | "devDependencies"
  | "peerDependencies"
  | "optionalDependencies";
export interface ProjectPackage {
  /** Stable repository-relative directory, with '.' for the root package. */
  id: string;
  name: string;
  directory: string;
  manifest: string;
  discovery: "root" | "workspace" | "nested" | "local-dependency";
  framework: string;
  frameworkEvidence: {
    dependency: string;
    section: DependencySection;
    manifest: string;
  }[];
  files: string[];
  modules: string[];
  /** Manifest declarations, not source import connections. */
  localDependencies: {
    name: string;
    specifier: string;
    section: DependencySection;
    target: string;
  }[];
}
