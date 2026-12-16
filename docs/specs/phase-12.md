# Phase 12 — Ship the complete local tool

> Historical specification: 0.1.7 removes semantic knowledge storage and retrieval.
> Graph navigation, source history and dashboard behavior remain supported.

**Goal.** A clean installation can start OneMinute Analyzer in a real project, capture coding requests, explain them, and inspect their evidence without relying on the development checkout.

All product capabilities now exist. This phase finishes installation, process lifecycle, distribution, and end-to-end verification rather than adding another feature.

## Build

- **The complete startup path.** Resolve the project, show native account status and optional interactive selection, initialize managed integrations, establish graph readiness, start capture, start the dashboard, print its exact URL, and optionally open it. Support `init`, compatible `analyze init`, explicit ports, custom journal/record locations, `--no-open`, and `--no-auto-explain`.
- **Safe replacement.** When a collector already owns the project, verify the owning PID, exact OMA launcher, and project argument, including a relative launcher resolved against its working directory. Gracefully stop only a verified matching instance and wait for lock release. Leave unrelated or unverifiable processes alone with an actionable error.
- **Complete shutdown.** Close HTTP streams, subscriptions, workers, subprocesses, watchers, collector ownership, and database handles in a safe order. Drain pending capture and graph publication. Preserve the no-duplicate-inference rules across interruption.
- **The distributable package.** Use `tsup` for minified Node ESM bundles and declarations, with CLI, library, hook, and worker entries; use Vite for relative-base dashboard assets. Keep npm dependencies external, especially native SQLite. Resolve bundled hook/worker/dashboard and packaged skill paths without development-source assumptions.
- **Public compatibility.** Export the implemented analyzer, evidence, graph/index, community, brief, journal/snapshot, structural, knowledge, provider/executor, request-history, and server APIs and their public types. Keep CLI dispatch consistent with those capabilities. Preserve supplied database paths throughout integration setup and child processes.
- **Package contents.** Include runtime bundles, required dashboard/font assets, README/setup documentation, license/notices, and the canonical project-intelligence skill. Exclude application source where the package allowlist requires it, test artifacts, local journals, credentials, caches, and development settings. Every explicitly listed documentation asset must actually exist; do not retain a stale setup-document filename.
- **User documentation.** Explain Node and agent prerequisites, startup, native account selection, trust/restart steps, supported-version limitations, privacy, local storage, provider limits, unavailable explanations, retention, and troubleshooting. Describe the structural graph and semantic knowledge separately. Use only verified media and label reviewed/sample output honestly.
- **Final acceptance fixtures.** Keep deterministic fixtures for the complete request journey, including the CSV utility/facade/tests/documentation change. Exercise installed-package paths, not just development imports. Provide a separately labeled manual real-agent checklist for environments with credentials and native trust approved.

## Constraints

- **No hidden development dependency.** The installed command, hook, worker, dashboard, and skill must all work when source directories and development artifacts are unavailable.
- Init must preserve custom integration settings and explicit opt-outs. Native sign-in does not approve hook/MCP trust, and the tool cannot approve it for the user.
- Never kill a process merely because it holds a port, and never delete an active collector lock to force startup.
- **No automatic transmission during deterministic verification.** Use injected providers and synthetic native events. Real-agent/login/model checks are explicit manual steps with recorded limitations, not claims inferred from fixtures.
- A completed coding request is not proof of success. A valid citation is not proof of explanation correctness. Keep failed, partial, unverified, and unsupported states visible in the shipped UI.
- The tool is free/open source; connected-provider usage is not necessarily free. Do not promise enforceable native dollar or output-token caps.
- Ship the current capabilities, not a new hosted backend, vector index, broader-language parser, or autonomous editing workflow.

## Acceptance check

1. Typecheck and run the focused deterministic suites for every completed phase. Failures in capture, identity, privacy, or duplicate dispatch block completion.
2. Build and pack the project, install the archive into a disposable environment, and inspect the archive contents. Required assets exist; local data and credentials do not.
3. Start the installed command in a fixture with no account. Capture, graph navigation, history, and code inspection work; inference is honestly unavailable.
4. Run a synthetic native request that adds the CSV export across the fixture files. Follow its ID through boundary snapshots, revision pairs, evidence packet, fake completion, saved record, UI card, and captured code view.
5. Disable automatic explanations and repeat capture. History and indexing continue, with no automatic provider call. Manual generation still respects its explicit controls.
6. Start a second instance for the same project. Only a verified owner is replaced. Unrelated PID, invalid lock, custom port, and busy default-port cases have safe outcomes.
7. Interrupt capture, graph publication, and a dispatched model attempt separately. Restart preserves valid history/generations and never repeats the uncertain model attempt.
8. Verify packaged runtime paths and a custom journal location from a directory unrelated to the development checkout.
9. In a separately prepared environment, approve native trust, connect a supported account, run a real coding request, generate an explanation, and click through to captured evidence. Record actual agent/model versions and any missing capture or inference coverage. Do not call this verified if only fixtures ran.

## Not in this phase

New architecture, new product features, automatic publishing, bypassed agent trust, or claims of live validation without an observed real run.
