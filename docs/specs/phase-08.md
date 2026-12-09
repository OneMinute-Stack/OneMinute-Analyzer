# Phase 8 — Connect accounts and control model execution

**Goal.** Use an existing supported native account to execute one authorized, bounded model request, with an inspectable record and no silent retry or model fallback.

The local dashboard and artifact store already exist. Add transport and account handling before connecting generation to product features.

## Build

- **Provider contracts.** Define messages, schemas, model selection, usage, failure categories, and token estimates. Use `js-tiktoken` plus an explicit safety allowance for input planning. Keep token observations compatible with the shared count types.
- **An execution lifecycle.** Separate prepare, approve, reserve, execute, and complete. Plans bind source/evidence, messages, schema and prompt versions, model, and provider settings. Store canonical immutable records and exact cache identities.
- **Bounded dispatch.** Validate plan approval, expiry, request-count allowance, and configured cost allowance before dispatch. Reserve durably first, then record success or sanitized failure. Use Ajv to validate structured output and preserve append-only findings.
- **The native harness.** Launch Codex or Claude in an isolated temporary working directory, send prompts through stdin, parse bounded streaming JSON, collect reported usage, and support cancellation and a 120-second timeout with process-group termination and cleanup.
- **Model selection.** The product uses Claude Haiku or Codex `gpt-6-luna` with low reasoning. Verify installed-client capabilities, catalog support where available, connection state, and reported model identity. Remember the selected account per project.
- **Account setup.** Use official native sign-in flows. Show connection status in interactive init and Settings, offer login or skip, handle cancellation, and verify success before saving a choice. Automatically select the only connected account; reuse a saved selection when both are connected. Respect noninteractive startup and `NO_COLOR`.
- **Explicit disconnection.** Support cancelling login, removing a selected protected connection, and confirmed native account sign-out. Explain when native sign-out also affects the shared CLI account.
- **Existing library transports.** Preserve the exported generic executor, explicit local/custom provider support, and explicit OpenAI transport with strict schemas, stable prompt-prefix handling, bounded responses, and sanitized errors. These are library capabilities, not automatic alternatives selected by the UI.

## Constraints

- **Connection is not transmission approval.** Preparing an execution plan is offline; a connected account or configured API key alone must not dispatch inference. Connection/model checks are separate operations.
- **One uncertain attempt stays one attempt.** Concurrent dispatch, restart, or an orphaned reservation must not cause a second transmission. Cancellation and failure never silently retry or escalate models.
- Codex runs ephemeral and read-only without project/user instructions, hooks, MCP, web, shell, browser, computer tools, apps, or subagents. Claude runs without persistence, tools, MCP, hooks, project settings, fallback models, or extra turns. Never resume a developer's coding session. Mark internal sessions with `OMA_INTERNAL_CHAT`.
- Native clients own authentication. Do not copy credentials into the project, browser responses, plans, or logs. Sanitize provider bodies and stderr.
- Input-context budgets are enforceable; hard native output-token and dollar caps are not. Do not claim otherwise or reject valid output solely because native overhead exceeded an estimate.
- Missing usage and unknown costs remain unknown. Only explicit recorded rates justify calculated charges.
- No account means generation is unavailable, not permission to use another provider. Unattended startup must not prompt or open login.

## Acceptance check

1. With a fake provider, prepare a plan. No inference runs. Missing, expired, wrong-plan, and over-budget approvals fail before dispatch.
2. Dispatch an approved plan concurrently and after restart. At most one transmission occurs; exact successful cache reuse works.
3. Change source, schema, model, or provider settings. The cache identity changes.
4. Simulate cancellation, timeout, malformed JSON/stream, unexpected model, and missing telemetry. Errors remain specific and no retry/fallback occurs.
5. With a fake executable, verify stdin, isolated cwd, disabled capabilities, process termination, and cleanup.
6. Cancel/fail login and run setup noninteractively. No false connection or surprise browser login is recorded.
7. Disconnect one connection. Other connections remain intact; shared native logout requires its explicit confirmation.
8. Inspect records and failures for credential leakage and tampering. Secrets are absent and modified records fail integrity checks.

## Not in this phase

Request explanations, user chat, automatic generation, or live inference in automated acceptance tests. Use injected transports; real login/model access requires manual setup.
