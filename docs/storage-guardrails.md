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
hooks do not run retention. Merely querying the MCP graph does not prune task history.

Additional bounds:

| Data | Policy |
| --- | --- |
| Native token usage | One SQLite summary per retained task; no token-usage JSON file per update |
| Usage correction/deduplication receipts | 90 UTC days; at most 200,000 receipts or 64 MiB of receipt payload, with a 4 KiB per-entry limit |
| Usage totals | Daily provider/model/category aggregates survive receipt removal |

Usage maintenance first ingests available records, then advances a monotonic
`sealedBefore` watermark. Replayed records retaining their original event day
cannot inflate sealed totals. Corrections and backfills older than the watermark
are intentionally excluded and reported in usage coverage. Within the window,
corrections apply exact deltas. Exhausting the receipt quota rejects additional
telemetry transactionally rather than silently corrupting lifetime totals.

These are payload and retention limits, not a fixed cap on the entire project
directory. SQLite indexes, retained source evidence, daily aggregates, configured
chat history, native-log cursors and active work also consume space. Pinned evidence
is preserved even when old.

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

Dashboard source context packs relationships with complete, hash-verified proof
before incidental excerpts. Repeated exact ranges appear once. Relationships whose
complete proof does not fit, is stale, or crosses a strict scope are omitted with a
qualified reason. This source lookup is internal to the dashboard.

Version 0.1.7 removes the semantic knowledge database and its SQLite sidecars during
installation in a project and on subsequent project startup. The rest of `.oneminute`
is preserved. See [upgrade behavior](../SETUP.md#upgrading-to-017).
