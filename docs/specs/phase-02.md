# Phase 2 — Turn source into a relationship graph

**Goal.** Find a function, follow its supported connections across files, and inspect the exact source behind a relationship. This works locally without AI.

The project inventory and package discovery already exist. Build on them rather than walking the project again independently.

## Build

- **AST extraction.** Use the TypeScript compiler API to parse captured JS/TS text. Record declarations, classes and supported members, references, call expressions, and constructor calls. Include nested and anonymous functions.
- **Source identities.** Every record carries a file, line range, UTF-16 offsets, file hash, and excerpt hash. Symbols also carry their name, kind, signature, parent, and whether an implementation body exists. Calls carry their caller/container and callee expression.
- **Cross-file resolution.** Resolve local imports, exports, supported literal CommonJS patterns, package boundaries, and TypeScript/JavaScript configuration aliases. Construct a TypeScript program and checker from captured inputs to follow aliases to a unique indexed implementation.
- **An in-memory source snapshot.** The same analysis can consume a supplied map of paths to source text. Source inspection returns the captured text even if the working tree has changed.
- **The directed graph.** Files and symbols become nodes. Containment, imports, resolved calls, and construction become evidence-qualified edges. Include narrowly supported framework registrations, dependency injection, and method references only where their static evidence supports them.
- **Navigation.** Support literal discovery, exact identity resolution, neighbors, source inspection, directed shortest paths, and reverse dependency impact. Bind queries to a graph snapshot and apply depth, node, edge, and output limits.
- **Structural communities.** Use native weighted Leiden by default, with selectable Louvain. Preserve deterministic input ordering, confidence weighting, optional hub exclusion and reattachment, large/sparse-group refinement, and cohesion/modularity metrics. Use `networkanalysis-ts` and `java-random`; preserve notices for adapted algorithm code.
- **A bounded project brief.** Collect manifest, configuration, documentation, and source evidence. Keep documentation claims distinct from implementation evidence and plan context within an explicit budget.

## Constraints

- **A call is not automatically an edge.** Keep unresolved calls with a reason. Optional calls, computed targets, dynamic receivers, external implementations, and ambiguous declarations must not turn into invented dependencies.
- AST parsing and symbol resolution are different steps. Matching two function names is not sufficient resolution.
- Do not load arbitrary external implementations into the compiler host or execute source to discover targets.
- Graph IDs belong to a snapshot. Include source identity in that snapshot even when an edit leaves topology unchanged.
- **Static relationships are not runtime proof.** Communities are structural groups, not verified business features. Framework support is narrow; do not imply complete Next.js routing or dynamic dispatch coverage.
- Reverse impact follows dependency relationships by default, not every containment edge. Exhausting a traversal budget is different from finding no path.

## Acceptance check

1. In the fixture, follow the facade call into the imported refund implementation. Inspect the call-site evidence attached to its edge.
2. Inspect a built-in or dynamic call. It remains an unresolved record, with no fabricated local call edge.
3. Give two functions the same name. Name resolution reports ambiguity; exact identities still work.
4. Exercise JS, TS, JSX, CommonJS, nested declarations, Unicode, CRLF, and syntax errors. Locations and limitations stay accurate.
5. Edit source without changing connections. The snapshot changes, and stale query identities are rejected.
6. Traverse a cycle and exceed a traversal budget. Both terminate with truthful results.
7. Group a graph containing isolates, hubs, and disconnected components. Every node remains represented and the result is deterministic.

## Not in this phase

Persistent history, incremental indexing, semantic feature claims, agent hooks, or generated explanations.
