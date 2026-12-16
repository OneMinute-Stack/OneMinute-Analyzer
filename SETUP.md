# Set up OneMinute Analyzer

OneMinute Analyzer tracks AI coding requests, explains code changes visually, and lets you ask questions about your code.

## 1. Before you start

You need:

- Node.js 20.19 or newer and npm. Your coding agent may require a newer Node.js version.
- A JavaScript or TypeScript project for project intelligence and source analysis.
- Codex or Claude Code installed and available in your terminal for agent integration.
- A supported account with access to the required model for AI explanations and chat.

Check your installation:

```bash
node --version
npm --version
```

Check whichever coding agent you use:

```bash
claude --version
# or
codex --version
```

OneMinute Analyzer checks the installed agent version during setup. If it reports an unsupported version, native hook capture is not configured for that version; independent filesystem tracking remains available.

## 2. Start OneMinute Analyzer in your project

Open a terminal in your project’s root folder and run:

```bash
npx oneminute-analyzer init
```

Keep this terminal running while you code. OneMinute Analyzer prints the local dashboard URL and opens it in your browser. Press Ctrl+C to stop OneMinute Analyzer.

## 3. Connect an account

The terminal shows the connection status of Claude and ChatGPT through Codex:

- If one account is connected, OneMinute Analyzer selects it automatically.
- If both are connected, OneMinute Analyzer reuses your saved selection or asks which to use.
- If neither is connected, choose a provider and complete its official sign-in flow, or select Skip for now.

The selected native account is used for Ask Analyzer and visual explanations. Claude uses Haiku; Codex uses GPT-6 Luna with low reasoning. The account must have access to that model. OneMinute Analyzer does not automatically switch to a more expensive model when the required model is unavailable.

You can also manage connections under Settings → Connected Accounts in the dashboard. Signing in connects the account; it does not approve agent hooks or MCP access.

An interactive terminal is required for the setup choices. Piped or unattended runs do not prompt or open a login flow. Set NO_COLOR=1 if you prefer plain terminal output.

## 4. Approve the agent integration

Init configures OneMinute Analyzer's project MCP connection, project instructions, and capture hooks for supported installed agents. Unchanged managed entries are skipped; outdated managed entries are updated while custom settings are preserved.

After setup:

1. Restart any existing Codex or Claude Code session in the project.
2. If the agent asks you to trust the project, hooks, or MCP server, review and approve the OneMinute Analyzer integration there.
3. Send a new coding request.

OneMinute Analyzer cannot approve these trust prompts for you. Connecting an account and approving an integration are separate steps.

New captured requests use the first six prompt words as a local title. Full prompts are not retained by the hook title feature. Existing explicit title opt-outs are respected. Requests captured without a title keep their generic label.

## 5. Use the dashboard

- Code Changes: select a captured coding request to inspect its changes and visual explanation.
- Code Files: browse the project's code.
- Ask Analyzer: ask about a request or selected code.
- Settings → Token Consumption: review recorded project and OneMinute Analyzer usage.
- Settings → AI Agent Integration: manage agent access to project intelligence.

Wait for the coding request to finish before generating its explanation. Visual explanations require a complete, nonempty captured diff. A greeting or a request that makes no code changes will not provide a code-change explanation.

AI requests send relevant code context to the connected provider. Automatic explanations depend on the saved project setting. Your provider's subscription limits still apply.

## Useful startup options

Run these commands from the same project root folder.

Use a specific port:

```bash
npx oneminute-analyzer init --port 54968
```

Disable automatic explanations for this run:

```bash
npx oneminute-analyzer init --no-auto-explain
```

Do not open the browser automatically:

```bash
npx oneminute-analyzer init --no-open
```

You can combine these options. Manual explanation and chat requests can still use inference when automatic explanations are disabled.

Startup reuses a saved account when its sign-in is still valid and omits unchanged
setup confirmations. Use `init --verbose` to show those details. Configuration
changes, authentication problems, workspace conflicts, capture exclusions and
runtime warnings remain visible without `--verbose`. Capture exclusions include
file paths because they change future tracking; existing history is retained.

OMA relationship graph navigation is optional for both Codex and Claude Code. Setup maintains
guidance in `AGENTS.md` and `CLAUDE.md`, respectively, plus the shared skill at
`.agents/skills/oma-project-intelligence/SKILL.md`. Agents decide whether OMA helps
their task and gather their own source context.
Workspace identity checks still apply when OMA is used. Per-agent integration
settings continue to control access independently.

Native hooks observe task boundaries and usage only. They never request semantic
assessment, skip/defer reports or Stop continuations. A routine task needs no OMA call.
Reconnect existing integrations through normal setup and restart agent sessions to load
the updated hook runtime. Review native hook trust when prompted by your provider.

Token usage now uses the existing SQLite journal rather than one JSON file per update.
Legacy usage findings migrate automatically during collector startup or usage access.
To run only this migration: `oneminute agents usage-migrate --project /path/to/project`.
Committed lifetime totals remain intact; unrelated explanation records are preserved.

## Troubleshooting

### The dashboard does not open

Open the exact local URL printed in the terminal. If your chosen port belongs to another application, choose a different port with --port. OneMinute Analyzer must remain running for the dashboard to work.

### A collector is already running

Init attempts to gracefully replace a verified OneMinute Analyzer instance for the same project. If it cannot verify ownership, it leaves the process alone. Stop the previous OneMinute Analyzer terminal with Ctrl+C and retry. Do not delete an active collector's lock file manually.

### My coding request does not appear

Confirm that OneMinute Analyzer and the coding agent are using the same project directory. Review the terminal's hook setup report, approve any pending agent trust prompts, restart the agent session, and send a new request.

### The request has a generic title

The prompt prefix may not have been captured, or title capture may be explicitly disabled. Rerun init and try a new request. Setup cannot reconstruct a prefix that was never saved.

### An explanation is unavailable

Check that the selected account is connected, the required lightweight model is available, and the captured request has completed with code changes. Read the displayed error before preparing a new explanation. OneMinute Analyzer does not automatically retry a failed inference request.

### Usage shows “Not reported”

The provider or captured session did not supply that usage field. Missing usage is not zero. Cached input is already included in total input tokens.

## Local data and privacy

OneMinute Analyzer stores project history and settings in the project's .oneminute/ directory. Keep it out of Git. Project integration files may also be created for your agents; review them before committing.

Tracking and project indexing run locally. Explanation and chat requests send selected context to the connected AI provider. OneMinute Analyzer does not require an additional OneMinute Analyzer subscription.

## Upgrading to 0.1.7

Semantic storage and retrieval have been removed. The MCP tools `oma_context`,
`oma_knowledge_contribute` and `oma_knowledge_inspect`, the `knowledge` CLI, and
semantic knowledge library exports are no longer available. Agents can still
search and inspect source and navigate neighbors, paths, impact and communities.
Dashboard visual explanations, source-backed chat and token tracking remain.

The npm install hook deletes `.oneminute/knowledge.sqlite` and its `-wal`, `-shm`
and `-journal` sidecars in the directory where installation was requested. Projects
elsewhere, npx runs, and installs with scripts disabled receive the same cleanup
when opened through project setup, tracking or graph access. The cleanup is
repeatable and does not remove the rest of `.oneminute`, custom files, the graph,
source history, chat history, settings or explanations. Semantic notes are
permanently removed; they are not migrated into another store.

Run `npx oneminute-analyzer@0.1.7 init` in each project to load the new version and
refresh managed agent instructions. Reconnect old MCP sessions so they use the
new tool list. Customized skills remain user-owned and may need references to the
removed tools updated manually.
