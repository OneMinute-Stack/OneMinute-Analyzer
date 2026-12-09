import path from "node:path";
import { minimatch } from "minimatch";
import { parse } from "yaml";
import type { ProjectPackage, DependencySection } from "./types.js";

export interface Manifest {
  path: string;
  data: Record<string, unknown>;
}
export interface WorkspaceDeclaration {
  directory: string;
  patterns: string[];
}
const sections: DependencySection[] = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "devDependencies",
];
const frameworkNames = new Set([
  "next",
  "react",
  "express",
  "mongoose",
  "mongodb",
  "@nestjs/core",
]);
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
function patterns(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string"))
    throw new Error("Expected an array of workspace patterns");
  return value;
}
export function readWorkspacePatterns(text: string): string[] | undefined {
  const data = record(parse(text));
  return data.packages === undefined ? undefined : patterns(data.packages);
}
function framework(deps: Set<string>): string {
  if (deps.has("next")) return "Next.js";
  if (deps.has("@nestjs/core")) return "NestJS";
  if (
    deps.has("react") &&
    deps.has("express") &&
    (deps.has("mongoose") || deps.has("mongodb"))
  )
    return "MERN";
  if (deps.has("react") && deps.has("express")) return "React + Express";
  if (deps.has("react")) return "React";
  if (deps.has("express")) return "Express";
  return "Unknown";
}
/** Discover boundaries only; dependency declarations never become import edges. */
export function discoverPackages(
  manifests: Manifest[],
  declarations: WorkspaceDeclaration[],
  warnings: string[],
): ProjectPackage[] {
  const workspaces = [...declarations];
  for (const m of manifests)
    if (m.data.workspaces !== undefined) {
      try {
        workspaces.push({
          directory: path.posix.dirname(m.path),
          patterns: patterns(
            Array.isArray(m.data.workspaces)
              ? m.data.workspaces
              : record(m.data.workspaces).packages,
          ),
        });
      } catch {
        warnings.push(`Invalid workspace declaration: ${m.path}`);
      }
    }
  const selected = new Map<string, ProjectPackage["discovery"]>();
  const byDirectory = new Map(
    manifests.map((m) => [path.posix.dirname(m.path), m]),
  );
  for (const m of manifests) {
    const directory = path.posix.dirname(m.path);
    if (directory === ".") {
      selected.set(directory, "root");
      continue;
    }
    const enclosing = workspaces
      .filter(
        (w) =>
          w.directory === "." ||
          directory === w.directory ||
          directory.startsWith(w.directory + "/"),
      )
      .sort((a, b) => b.directory.length - a.directory.length)[0];
    if (!enclosing) {
      selected.set(directory, "nested");
      continue;
    }
    const relative = path.posix.relative(enclosing.directory, directory);
    const normalize = (p: string) => p.replace(/^\.\//, "").replace(/\/$/, "");
    const included = enclosing.patterns
      .filter((p) => !p.startsWith("!"))
      .some((p) => minimatch(relative, normalize(p)));
    const excluded = enclosing.patterns
      .filter((p) => p.startsWith("!"))
      .some((p) => minimatch(relative, normalize(p.slice(1))));
    if (directory === enclosing.directory || (included && !excluded))
      selected.set(directory, "workspace");
  }
  // Follow declared file: package directories within the scanned repository, even
  // when they are outside workspace globs. Never read outside the scan boundary.
  for (const [directory] of selected) {
    const m = byDirectory.get(directory)!;
    for (const section of sections)
      for (const [name, value] of Object.entries(record(m.data[section]))) {
        if (typeof value !== "string" || !value.startsWith("file:")) continue;
        const target = path.posix.normalize(
          path.posix.join(directory, value.slice(5)),
        );
        if (
          !value.slice(5) ||
          path.posix.isAbsolute(value.slice(5)) ||
          target === ".." ||
          target.startsWith("../") ||
          !byDirectory.has(target)
        ) {
          warnings.push(
            `Local package dependency not discovered: ${m.path} ${name} (${value})`,
          );
          continue;
        }
        if (!selected.has(target)) selected.set(target, "local-dependency");
      }
  }
  const packages: ProjectPackage[] = [...selected]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([directory, discovery]) => {
      const m = byDirectory.get(directory)!;
      const frameworkEvidence = sections.flatMap((section) =>
        Object.keys(record(m.data[section]))
          .filter((name) => frameworkNames.has(name))
          .map((dependency) => ({ dependency, section, manifest: m.path })),
      );
      // A dev/peer dependency is evidence of tooling or compatibility, not an app framework.
      const runtime = new Set(
        frameworkEvidence
          .filter(
            (e) =>
              e.section === "dependencies" ||
              e.section === "optionalDependencies",
          )
          .map((e) => e.dependency),
      );
      return {
        id: directory,
        name:
          typeof m.data.name === "string"
            ? m.data.name
            : directory === "."
              ? "root"
              : path.posix.basename(directory),
        directory,
        manifest: m.path,
        discovery,
        framework: framework(runtime),
        frameworkEvidence,
        files: [],
        modules: [],
        localDependencies: [],
      };
    });
  const byId = new Map(packages.map((p) => [p.id, p]));
  for (const pkg of packages) {
    const m = byDirectory.get(pkg.directory)!;
    for (const section of sections)
      for (const [name, specifier] of Object.entries(record(m.data[section]))) {
        if (typeof specifier !== "string") continue;
        let target: string | undefined;
        if (
          specifier.startsWith("file:") &&
          !path.posix.isAbsolute(specifier.slice(5))
        ) {
          const id = path.posix.normalize(
            path.posix.join(pkg.directory, specifier.slice(5)),
          );
          if (byId.has(id)) target = id;
        } else {
          const matches = packages.filter((p) => p.name === name);
          if (
            matches.length === 1 &&
            (specifier.startsWith("workspace:") ||
              matches[0].discovery === "workspace")
          )
            target = matches[0].id;
        }
        if (target)
          pkg.localDependencies.push({ name, specifier, section, target });
      }
  }
  return packages;
}
export function findPackageOwner(
  file: string,
  packages: ProjectPackage[],
): string | null {
  return (
    packages
      .filter((p) => p.directory === "." || file.startsWith(p.directory + "/"))
      .sort((a, b) => b.directory.length - a.directory.length)[0]?.id ?? null
  );
}
