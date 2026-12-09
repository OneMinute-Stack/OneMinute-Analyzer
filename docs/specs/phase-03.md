# Phase 3 — Preserve what changed

**Goal.** Record exact observed file revisions and reproduce their diffs after files change again, disappear, or the tool restarts.

The scoped inventory and source snapshot abstraction already exist. This phase adds history, without assigning edits to an agent.

## Build

- **A local journal.** Use `better-sqlite3` at `.oneminute/changes.sqlite`. Bind it to the canonical project root. Store observations, file state, changes, revisions, source blobs, snapshot membership, and coverage.
- **Immutable content.** Compress source blobs and address them by SHA-256. A revision records its path, content hash, previous revision, and observation time. Repeated occurrences of identical content can share a blob but retain distinct revision history.
- **Safe capture.** Read bounded bytes from regular files. Check path containment, symlinks, identity, size, and timestamps around the read. Retry unstable reads within a small bound, then report unavailability.
- **Exact diffs.** Use `diff` with line tokens that retain original terminators. Return before/after source, one-based hunk coordinates, added/removed tokens and counts, and an `exact`, `binary`, or `limited` status.
- **Snapshots.** Record full or partial project states with present, excluded, and unavailable entries plus a committed change cursor. Read historical source exclusively through recorded revisions.
- **Tracking.** Treat Chokidar notifications as hints. Capture after settling, serialize writes, support targeted paths, reconcile on startup and watcher recovery, and drain pending work during shutdown. Allow an optional full reconciliation interval, disabled by default.
- **History commands.** Add local watching, listing, inspection, and diff operations under `oneminute changes`. Keep machine-readable output separate from diagnostics.
- **A repeatable change scenario.** In a disposable fixture copy, add a customer CSV export, connect it to the facade, add tests, and document usage. Edit one test twice. Capture a baseline and final snapshot around these deterministic file edits.

## Constraints

- **The baseline is not a user change.** Recording existing files must not create a fake initial batch of edits.
- Failed reads and excluded paths are not deletions. A partial snapshot cannot claim complete coverage.
- Record created, modified, deleted, and renamed changes. Call something a rename only when the same file identity and content support it; otherwise retain separate create/delete observations.
- **Revision identity is not content identity.** A revert can have no net byte difference and still contain meaningful intermediate transitions.
- Preserve CRLF, Unicode, and final-newline differences. An absent file is different from an empty file. Presentation formatting must never rewrite stored content.
- Use transactional publication, foreign keys, WAL, bounded busy handling, and integrity checks on decompression. Reader APIs default to read-only connections.
- No Git repository is required. Notifications do not establish authorship, and every filesystem change starts with unknown attribution.

## Acceptance check

1. Establish a baseline, then create, edit, delete, and revert files. Inspect the correct revision chain and exact content at every point.
2. Repeat unchanged filesystem hints. No extra revisions appear.
3. Exercise empty files, binary files, oversized files, CRLF, and missing final newlines. Statuses and diffs remain explicit and accurate.
4. Make changes while the watcher is stopped, then restart. Reconciliation records the observed difference without rewriting old history.
5. Simulate an unreadable path and a watcher error. Known files are not silently deleted, and recovery restores tracking.
6. Perform a targeted capture. Unrelated files keep their state.
7. Read an old snapshot after editing the working tree. Its bytes are unchanged. Corrupt stored content is rejected.
8. Shut down with pending work. Capture finishes without leaving half-committed observations.

## Not in this phase

Agent request boundaries, confirmed authorship, persistent graph generations, or behavioral interpretation.
