# Phase 7 — Inspect requests in a live dashboard

**Goal.** Open a local dashboard, choose a request, and inspect its captured before/after code while new changes arrive without a page refresh.

Request history and integration settings already exist. The dashboard must work with no account and no generated explanation.

## Build

- **The application shell.** Use React 19, Vite, plain CSS, Lucide icons, and React Flow where structural presentation needs it. Provide Code Changes, Code Files, and Settings tabs with project identity, keyboard navigation, and URL-backed selection. Use the existing dark visual language with readable contrast and clear loading, empty, and error states.
- **A local server.** Serve the built dashboard from `dist/dashboard` using Node HTTP, with `/api/analysis` and read-only history APIs. Keep browser and Node build outputs separate and resolve assets correctly in source and bundled execution.
- **Code Changes.** Show request titles/states, changed-file counts, net diffs, transition/revision history, and unassigned changes. Support `/api/tasks`, `/api/tasks/:id`, `/api/changes`, and individual change inspection. Active and incomplete requests expose observed changes with the capture limitation.
- **Code Files.** Browse files captured for the selected request. Provide before/after source and exact diffs, with readable locally formatted views and raw fallback. Carry request, file, and related-file selections through browser history.
- **Read-only structural fallback.** Project a recorded change into deterministic structural facts and source evidence when no saved interpretation is available. Label its origin explicitly; it must not create an AI explanation record.
- **Live delivery.** Use one filesystem-driven Server-Sent Events feed over journal/WAL and finding changes. Send an initial manifest and affected task/version notifications. Share browser subscriptions and cached requests, invalidate affected data, and reconnect cleanly.
- **Integration controls.** Add Settings controls backed by the existing master/per-agent access policy, showing enabled, configured, and reconnect states accurately.
- **Startup.** Extend init to serve the dashboard, print its local URL, support a custom port, custom journal/record paths, and `--no-open`, and close resources gracefully. If the default port is occupied, use the existing fallback to an available port.

## Constraints

- **Show captured source for captured changes.** Never replace a historical revision with the editor's current contents.
- Formatting is display-only. It must retain before/after identity and never mutate journal bytes or raw diff coordinates.
- Keep loopback binding, Host validation, no-store/nosniff headers, restrictive CSP, asset path containment, bounded input, and method validation. Settings writes require same-origin JSON. The browser cannot request arbitrary filesystem reads or execution.
- **A cached response belongs to one request.** Rapid selection or navigation cannot apply old data to a new request.
- No continuous task/diff polling. Multiple UI consumers share requests and event subscriptions.
- Do not add an application-wide graph visualization tab. Do not create dead controls for capabilities that do not exist yet.
- Binary, limited, missing, and empty results remain distinguishable rather than becoming blank successful screens.

## Acceptance check

1. Open the CSV request and inspect each changed file and repeated transition. Counts and source match the journal.
2. Change the working tree, then reopen the historical request. Its captured code remains unchanged.
3. Navigate among requests/files and use back/forward. Selection restores correctly; rapid switching never displays another request's data.
4. Capture an active request, a net revert, an unassigned edit, and a binary change. Each gets an honest usable state.
5. Connect multiple dashboard consumers. They share requests/events and update relevant data without idle polling.
6. Toggle formatting and force a parse failure. Raw data stays exact and the fallback is usable.
7. Send an invalid Host, traversal path, malformed ID, unsupported method, and cross-origin settings write. Each is rejected.
8. Start without credentials or inference. History, code inspection, and integration controls remain usable.

## Not in this phase

AI stories, chat, account sign-in, or usage charts. A deterministic fallback is not a generated explanation.
