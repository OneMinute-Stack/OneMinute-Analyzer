# Phase 6 — Capture real coding requests

**Goal.** A coding request has a native identity, a qualified start and end, and captured changes associated with it. Tracking still works when an integration is unavailable.

The journal, graph, and MCP server already work. Add agent integration without making filesystem capture depend on it.

## Build

- **Native hook adapters.** Normalize session, task, and tool lifecycle events from Codex and Claude Code. Retain supplied session/turn/tool IDs, event kind, timing, capability profile, selected file paths, and supported expected content hashes.
- **Version-aware setup.** Preserve the existing profiles: Claude 1.0.51 is legacy tool observation; Claude 2.1.332 and Codex 0.164.0 have runtime-qualified profiles; Codex 0.172.0 and 0.171.0-alpha.13 have documented native profiles. Unsupported versions retain independent file tracking and explicit diagnostics.
- **Durable delivery.** Use protected project-local installation receipts, signed event envelopes, atomic queue writes, acknowledgments, and durable deduplication. Keep hook execution bounded. If a boundary is queued with no collector, attempt bounded one-shot capture and qualify delays.
- **A collector and request store.** Serialize boundary scans with tracker writes. Persist native events, change cursors, snapshot links, task state, association history, and operation evidence. Enforce single collector ownership and recover queued events after restart.
- **Request history.** List and inspect requests with titles, state, boundary quality, transitions, association watermark, and a separately computed net snapshot diff. Support completed, failed, interrupted, active, and incomplete states. Add `agents` and `tasks` CLI operations and task-level structural comparison.
- **A generic artifact store.** Add canonical content-addressed JSON records, atomic persistence, integrity checks, and an exclusive mutation lock under `.oneminute/change-explanations/`. This store has no inference behavior. Introduce shared token-count types for observed telemetry, keeping absent fields optional.
- **Codex session observation.** Read bounded native log lines by project/session/turn, persist byte offsets, handle partial lines, and discover new sessions. Deduplicate native hook/log observations of the same turn. Record available token observations. When retention is enabled, save at most 12,000 characters each of request and final reply as conversation context keyed by session/turn.
- **Project integration.** Configure Codex MCP TOML and hooks, Claude MCP and local hook settings, a packaged project-intelligence skill, and managed `AGENTS.md`/`CLAUDE.md` sections. Make init idempotent. Add master/per-agent MCP controls, and exact managed-entry disconnect. Extend init to wait for graph readiness and run tracker/collector together; add the hook build entry.

## Constraints

- **Membership is not authorship.** An edit observed during a request can be manual or concurrent. Only supporting operation/path/content evidence can establish confirmed-operation attribution; preserve unknown, ambiguous, and conflicting states.
- Do not invent native IDs or group timestamps into fake requests. Synchronized, observed, late, missing, and conflicting boundaries remain distinct.
- Net diffs require complete usable boundary snapshots. A mid-request join or partial scan cannot claim the entire request. A net revert can contain real intermediate transitions.
- Hook storage never retains full prompts, transcripts, command output, or patch bodies. Optional titles use the first six prompt words, capped at eighty characters. Parse patch headers only.
- Full request/reply capture is the Codex log path, not a promise of equivalent Claude capture. Its retention condition reads the automatic-explanation preference, defaulting enabled when absent. Never store reasoning or tool output there.
- Hooks must fail without blocking coding. Use `OMA_INTERNAL_CHAT` to ignore OMA's own internal sessions.
- Preserve custom settings and title opt-outs; reject symlink targets. Never bypass native trust prompts. Account login is separate from hook/MCP trust.
- Check MCP access settings on every request, including long-lived clients. Unknown clients fail closed when either agent is disabled. Disabling project intelligence does not stop tracking.

## Acceptance check

1. Feed two native request fixtures and make edits inside each. They produce separate identities, boundaries, transitions, and net diffs.
2. Run the CSV change scenario with a repeated test edit and a manual edit. Revisions remain distinct; timing alone does not confirm authorship.
3. Exercise duplicate delivery, offline queues, restart, missing stop, late events, failed tools, and concurrent tasks. No lost qualification or fabricated certainty appears.
4. Observe one Codex turn through both hooks and logs. It appears once. Old log history does not replay as new work.
5. Join an active turn halfway through. It cannot produce an apparently complete request diff.
6. Inspect persisted payloads. Raw hook prompts, commands, secrets, and reasoning are absent; conversation retention follows its setting and caps.
7. Run setup twice, then disconnect one integration. Custom content survives. Changing MCP access takes effect without stopping capture.

## Not in this phase

Account login, inference, complete token accounting, or automatic explanations. Use deterministic protocol fixtures; real agent trust remains a manual setup step.
