# Phase 1 — Know what belongs to the project

**Goal.** Point OneMinute Analyzer at a project and get a reliable inventory of its source files, packages, and configuration. Nothing in the target project is executed.

Start from an empty project. Build the phases in order. Each phase must work on its own before adding the next one.

## Build

- **The local tool.** Use TypeScript and Node ESM, targeting Node 20.19 or newer. The npm package is `oneminute-analyzer`; its executable is `oneminute`. Set up typechecking, Node tests through `tsx`, and Node bundling through `tsup`. Initially build only the CLI and library entry.
- **A project inventory.** Resolve the project root to its canonical path. Return sorted project-relative paths, excluded paths, unavailable paths, warnings, and whether a limit was reached. Keep path separators consistent across platforms.
- **Shared traversal with three scope profiles.** Analysis, documentation/context collection, and change tracking use the same walker but have their own exclusion rules. Respect nested ignore files and ancestor rules during a targeted scan. Preserve exclusion when any applicable matcher excludes a path.
- **Package discovery.** Read package manifests, npm/Yarn workspaces, and pnpm workspace YAML. Assign a source file to its most specific package. Keep production, development, peer, and optional dependencies separate.
- **Project metadata.** Identify JS/TS source variants, including JSX, TSX, and module extensions. Derive framework, layer, and file-role hints from manifests, paths, and source. Report malformed configuration without discarding everything else.
- **An entry point.** `oneminute init [directory]` and `oneminute analyze init [directory]` run the inventory and print its result. Export the analysis function for other local consumers. At this stage the command can exit after reporting.
- **A small test project.** Create a Parcel Desk fixture with a package manifest, refund/return types, a refund-list implementation, and an application facade importing it. Include customer IDs, order IDs, return IDs, integer-cent amounts, and return approval status. Keep it small enough to inspect in a test failure.

## Constraints

- **An unreadable directory is not an empty directory.** Preserve unavailable coverage rather than claiming there are no files.
- Skip symlinks, hidden entries, dependencies, generated output, caches, and coverage. Context/tracking profiles also exclude environment files, credentials, keys, lockfiles, media, and archives.
- Bound file counts and ignore-file reads. A limit produces an explicit partial result.
- **Do not execute project code or configuration.** Reading a manifest does not authorize running its scripts.
- Framework and role labels are heuristics. They do not establish application behavior.
- The analyzer is a Node tool. A Next.js project is an input, not a reason to build the tool itself with Next.js.
- Add build entries and imports only when their implementations exist. Keep generated output, dependencies, and local `.oneminute/` data out of version control.

## Acceptance check

1. Scan a normal package and a workspace project. Files belong to the correct package; similarly named sibling directories do not overlap.
2. Add nested ignore rules, a symlink, generated files, and a secret file. Each profile includes and excludes the expected paths.
3. Introduce a malformed manifest and an unreadable scope. The useful inventory remains available, with explicit diagnostics.
4. Reach the inventory limit. The result says it is limited instead of claiming complete coverage.
5. Scan a module containing an observable side effect. The side effect never runs.
6. Repeat an unchanged scan. Ordered identities remain the same. CLI help, invalid-root handling, typechecking, and focused tests work.

## Not in this phase

Symbol relationships, databases, watching files, agent integration, a dashboard, or AI calls.
