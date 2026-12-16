# Source pipeline policy and historical measurements

This change reuses the inventory walker, capture primitive, deterministic extractor,
relationship graph, source context composer, journal and chat-retention lifecycle.
There are no new services, model calls, MCP tools or databases.

## Policy

`src/file-policy.ts` defines one deterministic eligibility policy. All inventory
profiles share it and the same nested `.gitignore` rules. Deeper file rules can
negate ancestor rules; an excluded parent directory is never traversed. Existing
explicit inventory exclusions still apply. Symlinks and unreadable ignore scopes
fail closed. Ignore diagnostics propagate to analysis; an incomplete freshness
inventory cannot publish a new graph.

- Maintain source, configuration and documentation normally. Generated interfaces
  remain eligible for structural extraction; generated schemas remain configuration.
- Lockfiles and application JSON/CSV/TSV above 64 KiB are references. Recognized
  configuration and schema names do not receive that bulk-data cutoff. This is not
  a blanket JSON or generated-file exclusion.
- Skip dependency/build directories, native assets, and `src-tauri/binaries`.
  Unknown file extensions still receive bounded binary-header checks. Captured
  content must be UTF-8 text; NUL bytes and invalid UTF-8 are excluded.
- File capture checks path eligibility and binary headers before its size limit.
  Freshness hashes only structural/configuration/documentation inputs and ignore
  rules. Excluded binary contents do not consume its content budget.
- OMA's explicit configuration reads retain an internal capture mode: those hidden
  files are configuration inputs for OMA, never project-source inventory entries.

Discovery, reference eligibility, capture and structural extraction are distinct.
Unsupported languages can provide captured evidence without acquiring invented
structural edges. Binary detection uses known paths/extensions, header sampling and
validation of bounded content; it is not a general file-format parser. Hidden paths
remain excluded under the existing policy. Global Git ignore files and `.ignore`
are not newly supported.

## Relationship graph and dashboard source context

Version 0.1.7 removes semantic contributions, note storage and agent task-context
retrieval. Agents use the [relationship graph](project-relationships.md) and their
own source inspection. Dashboard chat retains its bounded source and dependency
lookup, including historical snapshots, without consulting a semantic database.

Project setup, tracking and graph access delete legacy `knowledge.sqlite` files
and their SQLite sidecars. The npm install hook performs the same cleanup for the
installation's originating project. Other `.oneminute` data remains intact.

## Token usage storage

`agent_task_usage` holds one compact snapshot per task in `changes.sqlite`. Native
observation IDs remain in `project_usage_receipts`; corrected deltas update existing
daily totals transactionally. Task rows omit duplicate native observation arrays.
Both native log observation and transcript capture write SQLite, never new usage JSON.

Collector startup, usage reads and retention migrate legacy `agent-token-usage`
findings. `oneminute agents usage-migrate --project ROOT` runs the same migration
explicitly. Each content-addressed finding is validated, committed, then unlinked;
replay after interruption is safe. Unrelated/corrupt findings stay in place. Legacy
aggregates without native message identities stay task-only and are never added to
lifetime totals. Task retention removes task snapshots while
preserving lifetime receipts/totals. No new database or dependency is required.

Native acceptance: `node tests/provider-runtime.mjs codex|claude routine|graph|invalid [watch]`
after `npm run build`. This uses scripted loopback responses in isolated projects.
`tests/graph-only-upgrade.test.ts` checks independent MCP clients, upgrade cleanup,
workspace guards, graph navigation and current/historical dashboard source lookup.

The following migration rehearsal and measurements predate 0.1.7:

A migration rehearsal on a copy of Build's active data moved 1,275 JSON files into
130 task rows (about 50 KB of task payload). Lifetime totals were identical before
and after; a second migration moved zero files. Build's active installation/data
were not changed by this rehearsal.

## Retention and upgrade behavior

Opening a writer migrates repeated inline observation coverage into a content-addressed
`observation_coverage` table in the existing journal. Readers accept both encodings.
The extraction revision is bumped to `oma-native-3-v2`, forcing graph reconstruction
under the new policy. Tracking records the file-policy version; normal reconciliation
updates eligibility without manufacturing source creations/deletions.

The existing chat-retention pass now retains:

- The newest 256 observations and 256 changes.
- Retained task events, task change ranges and associated changes.
- Snapshot/revision/content references from retained explanation artifacts.
- Current file state and current graph source blobs.

Surviving snapshots are rebased across deleted gaps before old deltas are removed.
Unreferenced revisions/blobs and coverage payloads are collected. Retained change
endpoints remain available for exact diffs. Stable journal identity survives pruning.
Corrupt/unreadable reference storage aborts collection and records
`historyRetentionError`; it never guesses which evidence to delete.

This is reference-aware retention, not a hard disk quota: pinned source history can outlive the recent window. Old snapshot IDs outside retention
return an explicit unknown-snapshot error. Collection runs with existing chat
maintenance, not on read-only retrieval or an idle polling loop. Incremental databases
reclaim up to 256 free pages during maintenance once more than 256 pages are free;
legacy databases can reuse free pages and retain their existing explicit reclamation
operation. Existing WAL thresholds remain in effect. Downgrading to an older OMA
reader after migration is not supported.

## Historical OneMinute Build comparison (before 0.1.7)

Measured against `/Users/shahriarsajeeb/Desktop/oneminute-build`, comparing the
unchanged pre-edit 0.1.4 source with the modified implementation. Each clean run used
its own temporary SQLite journal and graph directory. Existing Build data was not
modified. Values below are logical bytes unless labeled total file bytes.

| Measurement | Before | After |
|---|---:|---:|
| Freshness input bytes | 2,695,868 | 434,761 |
| Freshness entries, including missing ignore files | 239 | 156 |
| Captured project files | 177 | 171 |
| Compressed source payload | 396,929 | 233,494 |
| Clean index total file bytes, after closing SQLite | 2,561,431 | 2,397,268 |
| Structural nodes / edges | 1,303 / 1,707 | 1,303 / 1,707 |
| Emoji query response bytes | 10,699 | 5,966 |
| Picker function range | lines 5–34, incomplete | lines 5–47, complete |

Query: `How does the emoji picker display country flags?`

The new response returns the picker implementation and a qualified reference to
`src/data/emoji.json`. It omits the unrelated breadcrumb picker, canvas emoji helper
and canvas component returned previously. Missing scopes and the unrelated
`quantum banana satellite teleportation` query return no source snippets. The
regression fixture contains the actual Build picker source.

Freshness input bytes fell 83.9%, source payload 41.2%, and emoji packet size 44.2%.
Total clean-index storage fell only 6.4%: the useful structural graph still accounts
for about 1.80 MB. Cold graph construction remained roughly 1.8 seconds in these
single runs; no reliable build-time speedup is claimed.

A second test used a disposable copy of the previously captured Build history:

| History measurement | Before | After migration + retention |
|---|---:|---:|
| Coverage metadata | 1,685,704 | 28,499 |
| Observations | 871 | 280 |
| Revisions | 868 | 423 |
| Changes | 846 | 256 |
| Source blobs | 891 | 444 |
| Compressed source payload | 5,470,862 | 4,656,211 |

Migration alone reduced coverage metadata to 92,667 bytes without removing any
observations. Retention removed 591 observations and 447 blobs; foreign-key checks
remained clean. Rebased snapshot entries increased from 1,974 to 2,528 to preserve
surviving history. Database pages after bounded reclamation fell from 2,393 to
2,196, with 669 free pages available for reuse. Logical-byte savings therefore do
not equal immediate SQLite/WAL file shrinkage. Some older binary/source content
remains because retained history references it; it is not safe to call all of it
obsolete.

Validation: TypeScript checking, production build and all 337 tests passed. Tests
cover the real picker query, strict task/orientation scopes, generated contracts,
lockfile/data references, nested ignore negation, binary capture, ignored-file graph
removal, irrelevant retrieval, coverage migration, reference-aware retention,
semantic identity, exact diffs and dashboard dependency retrieval.

Changes are source/build artifacts in the Analyzer repository. They do not replace
an already-running npm-installed OMA process or migrate Build's live data. A release
or local installation of the updated build and process restart is needed to activate
these behaviors there.
