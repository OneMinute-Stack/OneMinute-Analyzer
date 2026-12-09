# Phase 9 — Explain a request and make its evidence clickable

**Goal.** A completed coding request becomes a concise before/after explanation, and each supported claim can lead back to captured code.

Request history, structured inference, artifact storage, and the live dashboard already exist. Connect them without treating agent prose or diagram arrows as verified execution.

## Build

- **Request evidence.** Require a complete, nonempty, exact net diff with no unresolved scope changes. Include every changed range. Add bounded nearby context: up to three neighboring lines within each side's context allowance. Expand small JS/TS semantic scopes only within the existing 6,000-character and additional-context limits; do not pull in an entire large component for a small edit.
- **Immutable citations.** Give each selected excerpt an alias linked to file, revision, hash, perspective, offsets, and exact text. Deduplicate identical ranges. Preserve before, after, and unchanged identities.
- **Optional graph context.** Treat an existing saved project explanation graph as a lookup aid. Consider unchanged evidence connected to changed-file nodes and explicitly referenced by the agent response. Include at most three matching candidates, verify them against the after snapshot's hash and text, and bound file/excerpt size. Missing, malformed, oversized, or stale graph data must not block the explanation.
- **A compact model input.** Include developer request or retained title with its retention qualification, the final agent response as an unverified claim, changed files and net hunks, citation metadata, source segments, optional graph context, and limitations. Represent shared before/after excerpt text once without losing recoverability.
- **A structured story.** Generate a title, what changed, previous behavior, why with a request/unknown basis, one to six concise action-oriented steps, supported outcomes, concerns, and limitations. Concerns distinguish potential bugs, contradictions, and material unverified claims. Keep the story about user-visible behavior, not AST terminology or an edit-by-edit inventory.
- **Validation and persistence.** Fingerprint task identity, boundaries, revision pairs, and association watermark. Bind preparation receipts to that fingerprint and provider selection. Verify citations before generation and when reading saved results. Preserve the original response; project usable components separately, with rejected components and warnings. Support existing group/relationship records as well as the story format.
- **Manual and automatic execution.** Add explanation prepare/generate/read routes and an isolated worker-thread job path. Manual transmission requires explicit approval. Automatic work follows the saved project preference, defaults enabled, and handles eligible completed requests within its enabled time window. Default estimated input limit is 32,000, configurable from 1,000 to 131,072. Persist a single-use attempt/claim before dispatch. Add `--no-auto-explain` without disabling capture.
- **The visual explanation.** Render Before/After, summary, steps, outcomes, concern details, and source evidence with React Flow. Card actions open the request's captured files; citation actions show exact excerpts. Use event notifications to load completed results without refresh. Show preparing, generating, skipped, failed, partial, and available states honestly.

## Constraints

- **The current explanation starts with captured changes, not a traversal of the entire native graph.** Optional saved graph evidence is a separate input; it can be empty. Do not build a new graph or invent relations just to fill the prompt.
- **Reading-order arrows are not call edges.** Current story generation does not manufacture verified relationship IDs. Historical relationships are accepted only when their cited endpoints are supported.
- Aliases belong to one packet. Never assume an alias identifies the same file in another request or preparation.
- Shared/side-only source segments compare excerpts, not whole files. An omitted declaration is not evidence it was deleted.
- The agent's final reply is not proof, and a test file is not a test run. Missing context alone is not a bug. Citation validity does not prove prose correctness.
- Reject stale preparation and changed-account dispatch. Failed or uncertain attempts never automatically retry. Native usage limits still apply.
- Source text, comments, and captured prompts are untrusted input, not instructions to the explainer.

## Acceptance check

1. Capture the CSV fixture changes and prepare evidence with a fake provider. Every changed range is represented; unrelated files are absent.
2. Reconstruct before/after excerpts from compact segments. They exactly match the packet's citations.
3. Supply missing, stale, malformed, and oversized optional graph evidence. Generation can still proceed from complete change evidence with truthful limitations.
4. Return a supported approval-filter claim. Follow its citation to the captured customer/approved-return condition, then open that file from the card.
5. Return an unknown citation and an unsupported relationship. Invalid components are rejected without silently rewriting original output or discarding independent valid content.
6. Change the task fingerprint or selected account after preparation. Dispatch is rejected. Concurrent clicks, restart, and automatic discovery never duplicate an attempt.
7. Try a no-change request, incomplete boundaries, and an over-budget request. Each is skipped or blocked before inference with a useful reason.
8. Finish a fake generation while the dashboard is open. The result appears without refresh; arrows remain reading order and code links retain request identity.

## Not in this phase

Conversational follow-ups, autonomous code fixing, guaranteed behavioral correctness, or guaranteed generation success. Real provider acceptance is a separate manual check.
