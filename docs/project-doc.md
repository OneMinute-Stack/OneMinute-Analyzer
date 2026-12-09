# OneMinute Analyzer

The product decisions behind this build, with the reasoning attached. This document explains what OneMinute Analyzer is supposed to do, which tradeoffs are deliberate, and what must remain true as it develops.

Read the relevant section before making a product or engineering decision. Use the [phase specifications](specs/phase-01.md) for the order of implementation and each phase's acceptance checks. This document supplies the reasons behind those instructions.

## What it is

OneMinute Analyzer is a local tool that helps developers understand changes made during an AI coding request.

A developer asks Codex or Claude Code to build something. OMA records the request activity and the code revisions it can observe, then presents the change as a short visual explanation. The developer can follow that explanation into the captured code, compare before and after, and ask a follow-up question.

Underneath that experience is a programmatically built relationship graph. It records the source structure and connections OMA can establish, and gives coding agents a way to retrieve relevant project context. That graph supports understanding the project; the request explanation answers a more immediate question: what happened here, and why should I care?

OMA runs against a local project. It does not require a hosted workspace or a Git commit for every change. Model-backed explanations and chat use an available, authenticated native coding-agent account.

## The problem

An AI agent can change several files faster than a developer can build a mental model of those changes.

The final response describes what the agent believes it accomplished. A diff shows the text that changed. Neither, on its own, reliably connects the request, the implementation, and the surrounding code.

The result is a review problem. A developer sees plausible code and a confident summary, but has to reconstruct the relationships before deciding whether the change makes sense. That work gets harder when the project is unfamiliar, several requests overlap, or the files have changed again since the original request.

OMA should shorten that reconstruction. A useful explanation gives the developer a place to start, a small number of meaningful steps, and an immediate route to the evidence behind each step.

## Who it's for

Developers using Codex or Claude Code on local projects, especially when an agent works across files the developer does not know well.

The structural analysis is built around JavaScript and TypeScript, including JSX and TSX. Other eligible text files can still matter to a recorded change, but recording their contents does not mean OMA understands their language structure.

The developer remains responsible for reviewing, testing, and accepting the implementation. OMA helps them inspect it. A team can use the same project instructions and agent tools, but shared hosted accounts, organizations, and collaborative workspaces are outside this product.

## The product bet

The best time to explain a codebase is when someone has a concrete reason to understand part of it.

A whole-project map can be useful, but it is also another thing to navigate. Starting with a coding request supplies a question, a bounded set of changes, and a reason to follow a relationship into another file.

That is why the main experience is organized around requests and their code changes. Project intelligence remains available to agents without making every developer navigate a large graph before understanding a small change.

The explanation must earn its place beside the diff. Rephrasing filenames adds little. Explaining how an input reaches a handler, how a changed function affects its caller, or why two files changed together can save real review work—when the evidence supports it.

## The rule everything rests on

**An explanation must lead back to the code that was recorded for that request.**

Once a request is in history, opening its code must not silently show today's file. If a snapshot or boundary is missing, say so. An incomplete record is better than a complete-looking reconstruction made from unrelated revisions.

Keep three kinds of information distinct:

- **Source relationships.** Imports, declarations, containment, and calls extracted or resolved from code. These describe what static analysis can establish, with unresolved cases left visible.
- **Recorded knowledge.** Purpose, behavior, or constraint claims contributed with evidence and provenance. Matching evidence can show that a claim is still applicable; it cannot prove that the claim was correct in the first place.
- **Generated explanations.** A model's interpretation of a request and its evidence. These are useful reading aids, subject to validation and human review.

Call the structural model a relationship graph. Do not imply complete semantic understanding or runtime verification. Likewise, an arrow between explanation steps describes reading order. It is not automatically a call edge from the source graph.

## Scope

The complete product includes:

- A local CLI that discovers the project, starts the dashboard, and configures supported agent integrations.
- Scoped file discovery, AST extraction, relationship resolution, graph queries, and persistent incremental indexing.
- An immutable change journal with captured revisions, exact diffs, request boundaries, and explicit attribution quality.
- Agent-facing project context through MCP, including evidence-backed knowledge contributions and bounded retrieval.
- A dashboard for request history, explanations, captured code, follow-up chat, and settings.
- Native account selection and isolated model execution, with bounded inputs, execution records, and visible failures.
- Usage accounting, configurable request retention, and a distributable package that works outside the development checkout.

Each part has a separate responsibility. File capture must remain useful when no model is available. Project navigation must not require generating an explanation. A failed explanation must not erase the underlying request.

## Out of scope, and why

**An autonomous reviewer that approves changes.** A plausible explanation cannot establish correctness. OMA does not turn missing test evidence into a passing result or promise that a change is safe to merge.

**Complete runtime understanding.** Static resolution cannot establish every dynamic import, computed call, framework convention, or runtime dispatch. Preserve uncertainty instead of manufacturing edges to make the graph look complete.

**Sending the entire project to a model.** Local analysis and bounded evidence selection do the narrowing first. This keeps the explanation focused and makes its inputs inspectable.

**A hosted identity and collaboration platform.** The product operates on a local project and uses native coding-agent accounts. Adding organizations, cloud synchronization, or a second credential system would create a different product and security boundary.

**A general-purpose agent inside the dashboard.** Follow-up chat explains evidence. It does not edit files, run shell commands, browse the web, or secretly delegate work.

**An embedding database as a prerequisite.** Structural lookup and recorded knowledge use the existing local graph and search mechanisms. Do not introduce a new retrieval architecture simply because the product uses AI elsewhere.

## How it works

### Establish the project boundary

Start with the files that belong to the project. Respect ignore rules, package ownership, supported source extensions, and exclusions for generated output, dependencies, secrets, and unsuitable capture content.

That boundary is shared infrastructure. If the parser and the recorder disagree about what belongs to the project, later explanations become difficult to reason about. An unreadable file must not be treated as a deleted file.

### Extract structure before asking a model

Use the TypeScript compiler API to extract declarations, imports, source ranges, and call sites. Resolve targets where the available source and configuration support a defensible answer. Keep the reason when a target cannot be resolved.

Connect these records into a directed graph. Paths, neighbors, reverse impact, and communities help retrieve a useful part of the project. They are ways to organize evidence, not promises about what executes in production.

Persist the index and update it as source changes. Reuse unchanged facts, reconcile relationships affected by configuration or imports, and publish coherent generations. Readers must not receive half of one generation and half of another. Corrupt or stale state needs an explicit recovery path.

### Preserve changes independently of the agent

The filesystem recorder captures content and revisions. Agent integrations add activity, identity, and request-boundary information. Keeping these responsibilities separate allows OMA to preserve changes even when integration information arrives late or is incomplete.

A request can have intermediate transitions and a net before-and-after result. A change that is later reverted may have no net diff while still having meaningful history.

**Association is not authorship.** Manual edits and concurrent work can occur inside the same observed interval. Record the quality of the association instead of declaring that every nearby edit was made by the agent.

Conversation capture also has limits. Codex session observation can supply request and response text; Claude integration does not provide an equivalent full-conversation path. The rest of the system must work with the context actually captured, including a limited prompt prefix where that is all it has.

### Give agents bounded project context

Expose graph navigation and evidence retrieval through MCP. Let agents ask for context relevant to their task rather than repeatedly scanning the whole repository.

Knowledge contributions carry evidence, provenance, and revision information. Validate those references and preserve version history. Do not turn an arbitrary task summary into authoritative project knowledge automatically.

Current context and historical context have different evidence boundaries. A lookup that finds a newer file must not use it to fill a hole in an older request.

### Prepare a small explanation input

Build explanation evidence from the request's captured revisions and changed ranges, with bounded surrounding source. Include available conversation context and explicitly supported related evidence.

The current explanation flow does not traverse the entire native project graph for every request. It can use an optional saved graph artifact to select limited related evidence. Keep that distinction clear: having a rich project graph does not mean every generated sentence was derived from it.

Preserve the prepared input and its identity so the result can be associated with the right request state. If boundaries or revision associations change, an older explanation may be stale.

### Run inference through a controlled boundary

Use the selected native account in an isolated, tool-free execution. Do not resume the developer's working session or allow explanation generation to invoke project hooks, MCP tools, shell commands, or subagents.

Prepare and bound the input before execution. Record execution identity so retries, restarts, and duplicate events do not casually repeat paid work. A timeout or uncertain completion needs an honest state, not an invisible retry or a switch to a more expensive model.

Local storage does not mean local inference. Selected evidence is sent through the chosen provider's native CLI. Explain that boundary plainly, and keep credentials owned by the native account system.

### Validate and present the result

Validate the output shape and its evidence references. Remove invalid references or unusable portions with visible limitations where a partial result remains useful. Citation validation establishes that a reference exists; it does not establish that the model interpreted it correctly.

Present a short story about what changed, why the available request context supports it, and how the relevant pieces fit together. Let the developer open the cited captured code immediately.

Follow-up questions use the selected request and code as bounded context. Preserve the conversation and its failures accurately. Do not report an interrupted answer as completed.

### Keep history and usage honest

Separate coding-agent usage from OMA's explanation and chat usage. Deduplicate receipts and account for corrections without counting the same work twice. Missing usage or cost is unknown, not zero.

Request retention controls how much request history and associated private conversation data remain. Protect active work and account for usage before cleanup. Retention is not a promise to erase every underlying source revision, graph record, or knowledge claim; those stores have distinct responsibilities.

## The interface

The dashboard has three main destinations: Code Changes, Code Files, and Settings.

Code Changes starts with the request. Show its status, available context, explanation, and limitations together. The visual story should be readable before someone opens an individual file.

Code Files is the evidence view. Opening an explanation reference should select the corresponding request and captured file. Make before and after distinguishable, preserve exact source, and keep formatting a viewing choice rather than a modification to the recorded evidence.

Settings exposes account state, agent integration controls, automatic explanation settings, input limits, retention, and usage. Controls must have specific meanings. Disabling automatic explanations stops that inference workflow; it must not silently stop recording changes.

Use live updates to reflect work already happening. Preserve the selected request while new activity arrives. Empty history, missing context, stale explanations, disconnected accounts, partial results, and provider failures are ordinary states that need understandable presentation.

## Where this is likely to go wrong

**The story sounds more certain than the evidence.** Short explanations can hide qualifications. Keep unknown intent, unresolved relationships, and unverified behavior visible where they affect the conclusion.

**Historical views drift into current code.** A convenient filesystem fallback can make a citation look valid while showing a different revision. Treat snapshot identity as part of every historical reference.

**Nearby events get mistaken for a single request.** Hook delivery, session logs, filesystem events, and manual edits have different timing. Missing boundaries and conflicting observations must survive into the recorded status.

**A small excerpt is mistaken for a complete implementation.** Missing source in an explanation payload is not proof that code was deleted or behavior was removed. Selection limits need to remain distinguishable from actual changes.

**Agent integration changes underneath us.** Native CLI versions, hook formats, and session records are external contracts. Unsupported versions need diagnostics and a safe degraded state. Do not advertise parity merely because both integrations produce request rows.

**Background work becomes invisible spending.** Automatic explanations, repeated events, and process restarts can multiply execution. Durable execution records and visible account state are product requirements.

**A local dashboard is treated as inherently trusted.** Bind locally, validate request origins and hosts, constrain file access, and redact sensitive settings. A browser page must not become an arbitrary local command or file interface.

## What has to be true before this ships

1. A fresh installation can start against a supported project, configure the supported integrations, and open the dashboard without depending on files from the development checkout.
2. Structural analysis can demonstrate a resolved cross-file relationship and an unresolved call without presenting either as runtime proof.
3. Recorded revisions remain inspectable after the working files change again. Create, edit, delete, rename, revert, restart, and incomplete-capture cases preserve honest history.
4. Each agent integration is checked against its supported native versions. Fixture coverage and a real authenticated run are reported separately; one does not substitute for the other.
5. A completed request can produce a bounded, inspectable explanation input, a validated result, and a clickable route back to the correct captured source. Missing prerequisites produce a clear state.
6. Invalid citations, partial output, stale evidence, unavailable accounts, cancellation, and uncertain execution do not become successful-looking results.
7. Explanation and chat execution cannot edit the project or invoke the developer's tools. Agent capture and local code inspection remain useful without inference.
8. Replayed events do not duplicate usage or model execution. Retention preserves active work and retained numeric usage without promising deletion of unrelated stores.
9. The packaged CLI, dashboard assets, workers, native dependencies, bundled instructions, and documentation work together from an installed package.

The phase specifications define the implementation checks in more detail. Passing a phase establishes its stated behavior. Claims about real integrations, provider execution, and a release still require the corresponding end-to-end evidence.
