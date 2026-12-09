# Phase 10 — Ask about a request or selected code

**Goal.** Someone can select code or explanation steps, ask a question, and receive a streamed answer grounded in the right source without leaving the dashboard.

The account harness, explanation evidence, code viewer, and request-specific navigation already exist. Reuse them rather than creating a second agent or session system.

## Build

- **Ask Analyzer.** Add a persistent request-specific chat panel with streamed text, Stop, loading/error states, explanation-step selection, and a clear display of attached context. Keep drafts and attachments associated with their request during navigation.
- **Code selection.** Select full or partial lines from before/after formatted code. Resolve selections on the server against the captured revision pair and formatting map. Attach file, ranges, and revision identities, not browser-supplied source claimed to be authoritative. Support the existing direct code-question route as well as chat attachments.
- **Server-owned context.** Validate selected node IDs against the current saved explanation. Gather cited captured source, relevant changed hunks, related implementation/dependency evidence, and useful context from the existing project retrieval service. Explicit code attachments take priority.
- **Bounded conversation.** Persist up to ten messages per conversation. Include only relevant previous exchanges, handling follow-ups such as “explain that more simply.” Bound the prepared chat context to 6,000 estimated tokens; merge exact overlapping same-revision excerpts, narrow around relevant source, and report omissions.
- **Historical perspective.** Use the recorded before snapshot when the question asks about original behavior. Keep any current retrieved context labeled separately. Missing historical coverage is not permission to substitute the present file.
- **Safe send semantics.** Validate a client request ID and conversation version, reserve a durable pending marker before dispatch, and allow one response per request conversation. Prevent duplicate sends across tabs and service instances. Recover abandoned pending state after a process exits.
- **Streaming transport.** Stream normalized text, completion, and error events over the same-origin chat endpoint. Use the server's selected account, not a client-supplied provider override. Abort on Stop or client disconnect, preserve successful history, and record usage identity for each attempt.
- **Readable responses.** Render assistant text safely, with useful message formatting and context labels. Retain the ordinary captured-code inspection path when the account is unavailable.

## Constraints

- **Selected code means selected code.** Preserve exact selected characters and before/after identity; do not silently expand an attachment into the whole repository.
- Reject stale revision pairs, unknown nodes, and changed explanation IDs before inference. A browser payload cannot choose arbitrary local files.
- Saved explanation text is an interpretation to check against source. Source retrieval complements it; a matching card is not sufficient grounding by itself.
- Ask Analyzer cannot edit files, run tests, browse, or call tools. Use the existing isolated native harness, with no additional model calls for context selection.
- Limit questions to 4,000 characters and selected explanation nodes to twelve. Reduce optional context and old history within the budget; if the question itself cannot fit, reject it before transmission.
- Failure/cancellation releases pending state without creating a successful answer or silently retrying. A stale tab must reload its conversation version.
- Conversation state belongs to the request. Switching requests cannot attach another request's source, answer, or draft accidentally.

## Acceptance check

1. Select a CSV export condition and ask what it excludes. Inspect the outgoing context: it contains the selected revision/range and relevant evidence, not every project file.
2. Select part of a formatted line on each side. The server resolves exactly the intended characters and perspective.
3. Ask a follow-up and an unrelated question. Useful continuity is retained without attaching irrelevant old exchanges.
4. Ask about previous behavior after editing the working tree. Historical source remains historical; current context is not presented as the old implementation.
5. Send twice, use a stale tab, and race two service instances. At most one inference occurs for the attempt.
6. Cancel or fail a streamed response. Existing history remains valid, pending state clears, and no retry happens.
7. Restart and reopen a conversation. It retains the bounded history and correct request context.
8. Attach stale/unknown nodes or revisions and send a cross-origin request. Each fails before dispatch.

## Not in this phase

A coding agent inside the dashboard, unrestricted repository chat, background summaries, or a second authentication/session system.
