# Phase 11 — Account for usage and retain the right history

> Historical specification: 0.1.7 removes semantic knowledge storage and retrieval.
> Graph navigation, source history and dashboard behavior remain supported.

**Goal.** Show what the project and OMA consumed without double counting, and let old conversations expire without deleting shared source evidence or lifetime totals.

Request capture, model receipts, chat, and Settings already exist. Finish their accounting and retention behavior together.

## Build

- **Native usage ingestion.** Read available Codex and Claude telemetry associated with captured project requests. Codex cumulative counters become per-observation deltas across model/day changes. Claude streaming records deduplicate by native observation identity; exclude sidechains. Preserve partial and missing fields.
- **Per-request usage.** Show coding-agent usage separately from OMA explanation/code-question requests. Link OMA plans and completions through task and reservation identity, retaining model, provider, estimates, reported counts, status, and available latency/cost basis.
- **Project lifetime totals.** Store compact numeric receipts and daily aggregates in the journal. Make repeated ingestion idempotent and apply corrected observations as transactional deltas. Hash receipt identities; do not retain prompts or source in usage records.
- **OMA categories.** Keep coding-agent totals separate from OMA, and split OMA into code explanations, chatbot, and other recorded activity. Deduplicate repeated completion receipts by attempt identity. Late telemetry can improve known usage without reducing a previously established observation.
- **Usage presentation.** Add per-request Token Usage and Settings → Token Consumption. Provide agent/model/category breakdowns, activity views, daily/weekly/cumulative totals, and cache information with coverage explanations. Use UTC accounting days consistently.
- **Retention.** Default to keeping fifteen recent request conversations, with a validated configurable limit from one to one thousand. Preserve active tasks. Before pruning, ingest available final native usage and synchronize lifetime aggregates. Delete retired conversation/request associations and exclusively linked explanation artifacts; retain shared source, snapshots, semantic knowledge, and artifacts still referenced by surviving requests.
- **Recoverable cleanup.** Serialize retention with capture and artifact mutations, defer while explanation jobs are active, and persist pending cleanup so interruption can resume. Prevent old native events from recreating pruned history. Clear retired retained conversation text from completed log cursor state.
- **Settings visibility.** Finish read-only journal/session diagnostics, bounded table inspection, storage sizes, account status, retention controls, integration controls, input limits, and automatic-explanation preference. Protect sensitive values in table rows and connection metadata.

## Constraints

- **Missing is not zero.** Unknown input, cache, reasoning, model, or cost must remain visibly unreported rather than being estimated into totals.
- Cached reads and cache writes are parts of input; reasoning is part of output. Do not add them a second time to total tokens.
- Cache hit rate is not a monetary savings percentage. Native subscription usage does not establish a dollar charge.
- **Receipts survive conversation pruning.** Lifetime totals remain stable and replay cannot double them after old request context is gone.
- Never promote old task-level usage into globally deduplicable lifetime totals if it lacks a trustworthy observation identity.
- Retention is not source-history deletion. Shared evidence and semantic knowledge must remain usable. Do not run a blocking full vacuum on the live database.
- Diagnostic views are read-only, paginated, and bounded. Do not expose raw credentials or treat settings access as arbitrary database access.

## Acceptance check

1. Replay the same native usage and OMA completion records repeatedly. Totals do not increase.
2. Cross a UTC day and model boundary in Codex counters. Each delta reaches the correct group once.
3. Feed duplicate Claude streaming records and sidechains. Main-session usage counts once and sidechains stay excluded.
4. Supply absent/partial telemetry, then a late improved record. Unknown fields stay unknown until reported; known totals never downgrade because an older partial record arrived.
5. Verify input/output/cache/reasoning math in per-request and lifetime views. Estimates are labeled separately from reported counts.
6. Prune beyond the retention limit while an active request exists. Active work survives, retired private payloads disappear, and shared source/knowledge remain readable.
7. Restart during cleanup, finish it, then replay old records. Lifetime totals and deduplication remain correct; retired requests are not recreated.
8. Reject invalid retention/input limits and cross-origin mutations. Diagnostic rows remain bounded and sensitive values are protected.

## Not in this phase

Billing estimates from guessed prices, telemetry for unobserved/deleted history, global account analytics, or deletion of shared revision history.
