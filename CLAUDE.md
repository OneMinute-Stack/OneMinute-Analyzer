<!-- oneminute:graph-first:start padding=0 -->
## Optional OMA project context
OMA is available to Codex and Claude Code when enabled for that agent. Use it when
you judge that project context, relationships or change history would help the task.
Direct source inspection and other tools are equally valid; no preliminary OMA call
is required. Persistent knowledge contributions are optional too.

If you use OMA, first verify the connection with oma_identity and an independently
determined expectedWorkspaceRoot. Verify the returned root and project ID, include
expectedWorkspaceRoot on subsequent project requests, and stop using a mismatched
connection. Never switch roots or remove the guard to bypass a mismatch.
Use oma_context with focused paths or targeted graph tools as useful. Treat graph
edges and semantic claims as qualified evidence; check freshness and inspect source
where needed. If OMA is unavailable or unhelpful, continue with ordinary tools.
For OMA usage details, see .agents/skills/oma-project-intelligence/SKILL.md.
<!-- oneminute:graph-first:end -->
