# Language-independent extraction

OMA's native graph now consumes language providers. The TypeScript provider wraps
its existing compiler-based navigator unchanged, retaining resolved calls,
imports, NestJS relationships, documentation and evidence. The Tree-sitter
provider adds syntax facts for other languages. The graph engine, journal, graph
file format, retrieval budgets and atomic publication remain shared.

## Coverage and extension

The default structural packs cover Rust, Python, Go, Java, C, C++, C#, Ruby, PHP,
and Bash. Packs describe file extensions, a version, a local WASM location, a
checksum and Tree-sitter capture queries. `registerLanguagePack` accepts additional
installed packs without edits to graph code. Project files cannot load executable
configuration or replace TypeScript's provider. Extension collisions are rejected.
`.h` currently means C; C++ headers should use `.hpp`, `.hh` or `.hxx`. Languages
without an installed pack retain ordinary source capture and lexical retrieval.

Only pack metadata loads at startup. The WASM runtime and a grammar load on first
use, then are reused in process. Freshness checks, unchanged refreshes and loading
persisted facts do not require parsing. A pure TypeScript project loads no grammar.
The initial distribution uses one pinned runtime/grammar dependency rather than
native addons or a parser package per language. Lazy loading saves runtime work;
it does not reduce the bytes installed by that dependency.

Queries record named declarations, their nesting, imports and call occurrences.
They are a structural baseline, not complete language semantics: macro expansion,
conditional compilation, overload resolution, inheritance, dispatch and cross-file
imports need deeper providers. Syntax-only calls remain explicitly unresolved;
matching names never become call edges. Malformed files report partial coverage.
Source size, parse time, query time and match-count bounds fail closed. Trees are
freed after extraction; neither trees nor grammar bytes enter project storage.
Historical revision comparisons retain their previous language coverage.

## Optional deeper semantics

`ExtractionOptions.semanticResolvers` is an in-process extension point on both
`buildNativeProjectEngine` and `NativeProjectIndex` (fourth constructor argument).
Resolvers receive captured files and evidence, and return qualified links with
all source dependency hashes. Additional configuration dependencies can be declared
in `inputs`; these use the same bounded capture and freshness checks. Each resolver's version must identify its rules
**and its immutable input index**, so changes invalidate persisted relationships.
A resolver may enrich unresolved occurrences; conflicting bindings are rejected.

`capturedSemanticIndex(id, links)` provides a small adapter for an already produced
compiler or semantic index. It copies the input, hashes its content for the
version, matches occurrence/declaration ranges and omits stale entries. An adapter
for SCIP, rust-analyzer or another compiler must normalize offsets to UTF-16 and
supply every dependency used in resolution. OMA does not start those tools,
download them, connect to a service or implement a complete SCIP reader here.
There is no extra model call. All deeper resolution is optional.

## Cross-language contracts

Framework adapters join evidence from different providers. The first adapter
recognizes a conservative subset of Tauri v2:

- Named `invoke` imports from `@tauri-apps/api/core`, including aliases, with
  compiler binding checks to reject shadowing.
- Literal command arguments, including one local forwarding function. Wrapper
  bodies are retained as evidence; dynamic command expressions stay unresolved.
- Rust `#[tauri::command]` functions reachable through explicit module declarations
  and a `tauri::generate_handler!` list attached to a Tauri builder's
  `invoke_handler`. Direct handlers and a narrowly recognized forwarding closure
  are supported; closure guard evidence remains attached.
- Matching captured Cargo and Tauri configuration, isolated by app scope.

Each `ipc-invokes` edge has a relationship proof covering frontend binding and call,
backend attribute/signature, module path, handler registration/forwarding/guards,
and app configuration. Ambiguous registrations, unregistered commands, module
aliases/custom paths, unsupported wrappers and conditional command declarations
are omitted. These are qualified static links, not proof of runtime success,
argument schemas, permissions or event/channel delivery.

`oma_neighbors` returns the proof's hashed locations. Task context validates each
part against source and includes the whole proof within the existing response
budget, or omits the relationship. It never widens an explicit path scope to fill
in a missing proof. Reverse impact traversal includes IPC and optional semantic
links. Retrieval remains optional.

## Incremental indexing, evidence and storage

Per-file facts use the content hash plus provider, grammar, query and applicable
framework-rule revision. A Rust edit does not invalidate TypeScript or Python
facts. Relationships reconcile globally from the compact facts, so edits to a
handler, module declaration or configuration invalidate dependent links even
when their endpoints have not changed. External semantic-index versions also
participate in the project fingerprint.

Captured ranges use existing zero-based UTF-16 offsets and one-based line numbers,
with file and range SHA-256 hashes. Before/after inventory checks, captured-hash
checks, generation checks and atomic manifest publication remain in force.
Relationship ranges are checked before publication. Source text uses the existing
deduplicated journal blobs; facts store compact values and ranges, not syntax trees.
The existing compressed checkpoint/fact objects and garbage collection remain in
use. This adds current-project coverage, not per-request graph snapshots or a new
history store.

## Validation and measurements

Run `node --import tsx --test tests/multilingual.test.ts` for grammar, TypeScript
parity, Tauri binding/negative cases, multi-file evidence, retrieval bounds,
provider-version invalidation, disk restoration and optional resolver checks.

The reproducible read-only comparison is:

```
node --expose-gc --import tsx scripts/benchmark-extraction.ts /path/to/project artifacts/multilingual/benchmark.json
```

It compares the unchanged TypeScript extraction/graph path with the new pipeline
in three fresh processes each, taking a cold pass and two cached passes per process.
Storage comparisons encode both results using the same graph codec and deduplicate
source text. Persistent refresh/edit trials operate on a disposable source copy;
the original project's OMA installation and data are not accessed or modified.
Measurements are local observations, not a general accuracy or performance claim.

### Build acceptance result (12 December 2026)

On the inspected Build source tree, all **2,933 existing nodes, 4,657 edges and
51,660 TypeScript evidence records** were preserved exactly (228 files, 2,656
symbols, 8,597 calls and 40,179 references). The new graph contains 3,365 nodes and
5,114 edges. It adds 30 Rust files, 400 Rust declarations, 5,022 unresolved Rust
call occurrences and two framework configuration files.

An independent Build-specific acceptance script enumerated the reviewed literal
`invoke` sites plus its local `run` and `command` forwarding helpers. **57 of 57
expected IPC sites matched**, with no extra links in that audited set. This
includes all four agent lifecycle commands and both browser commands. Three
nonliteral invoke sites remain unresolved at their own locations; two are
forwarding helpers whose literal callers are linked. This measures the audited
static contract subset, not arbitrary Rust semantics or runtime execution.

```
node --import tsx scripts/validate-build-ipc.ts /path/to/Build artifacts/multilingual/baseline-graph.json
```

The baseline-checkpoint argument is optional. The ten-pack fixtures also exercise
exact names/ranges, Unicode/CRLF, malformed syntax and grammar checksum failures.
Negative Tauri fixtures cover shadowing, dynamic names, missing module paths,
unused macros, ambiguous registrations, conditional commands, fake builder
receivers and closure reassignment. MCP search, neighbors, reverse impact and
stale/refresh behavior are exercised end to end through the query handler.

Local benchmark results on Node 26.12.1, macOS arm64 (median of three fresh
processes; six cached samples):

| Measurement | Previous TypeScript path | Multilingual path |
| --- | ---: | ---: |
| Cold extraction and graph assembly | 1,243 ms | 1,662 ms |
| Cached extraction and graph assembly | 979 ms | 1,094 ms |
| Peak process RSS during extraction **and storage-encoding benchmark** | 594.87 MB | 701.92 MB |
| Comparable compressed checkpoint payload | 3.440 MB | 3.964 MB |
| Compressed per-file extraction facts | 0.842 MB | 1.434 MB |
| Unique captured source text, before journal compression | 0.860 MB | 1.160 MB |

Cold extraction increased 34%; cached extraction increased 12%. Only the Rust
grammar loaded for Build. Peak RSS includes benchmark encoding allocations and
repeated passes; it is not idle server memory. The synthetic legacy comparison
runs the unchanged TypeScript provider plus the existing graph constructor; the
full checkpoint equality comparison above uses the captured pre-change output.

On a disposable copy, initial persistent publication took 4.33 s. An unchanged
refresh took 303 ms with **zero parsing and zero graph/fact writes**. Editing one
Rust file took 1.57 s, extracted only that file and wrote one 1,486-byte fact object
plus the replacement checkpoint and manifest. Reconciliation still scans compact
facts globally; this is file-incremental extraction, not incremental graph joins.
The resulting graph directory occupied 5,496,469 bytes and its dedicated,
checkpointed test journal occupied 700,416 bytes. Those figures describe the
isolated benchmark, not Build's existing history/knowledge store.

Package measurements (`npm pack --ignore-scripts`): OMA's tarball grew from
0.948 MB to approximately 1.053 MB; unpacked package contents grew from 3.117 MB
to approximately 3.831 MB. The one added dependency installs **22.082 MB**
(approximately **2.053 MB compressed**), including unused grammars in Microsoft's
distribution. There are no transitive runtime dependencies in that package. This
is a deliberate installation-size tradeoff for a pinned, compatible, maintained
WASM distribution; lazy loading does not eliminate it. The C grammar accounts
for about 0.626 MB unpacked in OMA's package. A tarball smoke test loaded both the
vendored C grammar and dependency-provided Rust grammar through `dist/index.js`.

Raw local reports are in `artifacts/multilingual/{accuracy,benchmark,package-smoke}.json`
(ignored generated artifacts); the scripts above reproduce the source checks and
benchmark. The active Build installation, graph, journal and knowledge store were
not modified.
