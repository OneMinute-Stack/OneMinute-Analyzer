# Project relationship graph

As of 0.1.7, OMA supplies a static project relationship graph. Coding agents gather
and interpret source context themselves. OMA no longer stores or retrieves semantic
notes, inferred project purposes, or agent-contributed knowledge.

Verify a connection with `oma_identity({expectedWorkspaceRoot})` before requesting
project evidence. Pass the independently determined workspace root on later calls.

- `oma_search({query})`: literal symbol/file search; `refresh:true` refreshes the index.
- `oma_neighbors({id,snapshot})`: direct source relationships.
- `oma_inspect({id,snapshot})`: bounded captured source, with pagination.
- `oma_path({source,target,snapshot})`: directed static paths.
- `oma_impact({id,snapshot})`: possible affected callers through reverse traversal.
- `oma_communities({snapshot})`: structural groups.
- `oma_graph_status({})`: index coverage, freshness and counts.

Use IDs and snapshots returned by search. Static relationships, including supported
TypeScript-to-Rust IPC links, are evidence for inspection rather than proof of
runtime behavior. Graph results contain no semantic note attachments.

Dashboard explanations and chat continue to use captured source and relationship
evidence. Their UI and model workflows remain independent of the removed agent tools.
See [0.1.7 upgrade behavior](../SETUP.md#upgrading-to-017) for automatic deletion of
legacy semantic data.
