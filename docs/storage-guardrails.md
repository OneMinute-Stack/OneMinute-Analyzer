# Storage and runtime bounds

OMA's hot graph represents the current project, not the history of agent requests.
One atomically published checkpoint and one extraction-fact object per current
file/provider are retained. Superseded objects are collected after publication;
community caches retain at most eight variants. Current source and graph size
necessarily depend on project size.

The existing history maintenance preserves referenced evidence and the latest
256 unreferenced observations/changes. Chat retention defaults to 15 requests and
allows a configured limit up to 1,000; active requests are preserved. Maintenance
runs through the existing serialized retention path in the dashboard and, at most
once a minute after acknowledgements when history changes or the UTC day advances,
the headless collector. The dashboard is the sole retention owner when it hosts the collector. One-shot
hooks do not run retention. Merely reading MCP context does not prune task history.

Additional bounds:

| Data | Policy |
| --- | --- |
| Semantic knowledge | Latest eight versions per feature, plus transitive `learnedFrom` references; at most 4,096 features and 64 MiB of retained version JSON |
| Semantic replay receipts | Latest 2,048 receipts; older idempotency keys are outside the replay window, while optimistic version checks still prevent stale overwrites |
| Derived knowledge assessments | Latest 128, limited to 16 MiB including their unique referenced graphs and citations; each assessment plus supplied graph is at most 8 MiB |
| Derived graphs/citations | Kept only while referenced by retained assessments; semantic claims retain their own validated citation records |
| Native token usage | One SQLite summary per retained task; no token-usage JSON file per update |
| Usage correction/deduplication receipts | 90 UTC days; at most 200,000 receipts or 64 MiB of receipt payload, with a 4 KiB per-entry limit |
| Usage totals | Daily provider/model/category aggregates survive receipt removal |

Semantic compaction runs in the contribution transaction. If current knowledge or
its pinned lineage exceeds the quota, the transaction fails without deleting that
knowledge. The optional write returns an error; no lifecycle action or retry is
requested. Contributions cannot automatically replace or age out current
meaning simply to make room.

Usage maintenance first ingests available records, then advances a monotonic
`sealedBefore` watermark. Replayed records retaining their original event day
cannot inflate sealed totals. Corrections and backfills older than the watermark
are intentionally excluded and reported in usage coverage. Within the window,
corrections apply exact deltas. Exhausting the receipt quota rejects additional
telemetry transactionally rather than silently corrupting lifetime totals.

These are payload and retention limits, not a fixed cap on the entire project
directory. SQLite indexes, retained source evidence, daily aggregates, configured
chat history, native-log cursors and active work also consume space. Pinned evidence
is preserved even when old. Reaching a semantic quota requires explicit review or
archival; unlimited durable knowledge cannot fit in fixed storage.

Freed SQLite pages are reused. Normal maintenance uses nonblocking WAL checkpoints
and bounded incremental reclamation where supported; long-lived readers can delay
WAL truncation. Legacy databases are not vacuumed synchronously during tasks.
Physical file size can therefore exceed live payload size and retain a previous
high-water mark.

Each stdio MCP process owns its graph/navigation cache and SQLite connection. The
collector owns its incremental parser state. Processes share the persistent
checkpoint and facts, not JavaScript heaps. The token encoder is loaded only on an
actual token-estimation request, avoiding its former startup allocation in every
MCP, dashboard and hook process. No new daemon or runtime service is introduced.

Task context schema 3 packs relevant relationships with complete, hash-verified
proof before incidental source excerpts. `executionPaths[].supportingEvidence`
references the shared `relationshipEvidence` pool. Repeated exact ranges appear
once, and incidental excerpts do not repeat those lines. A relationship whose
complete proof does not fit, is stale, or crosses a strict scope is omitted with a
qualified reason; budgets remain 12,000 bytes by default, at most 24,000 bytes.
