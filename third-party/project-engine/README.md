# Project-engine third-party licensing

These notices apply to the adapted community-detection workflow in
`src/project-engine/communities.ts` and its compiled distribution at
`dist/project-engine/communities.js`. They do not replace OneMinute Analyzer’s
root MIT license or its OneMinute Stack Inc. copyright notice.

The upstream reference is Graphify, version 0.9.122, commit
`a7295bcaafb6ba003629dc7103178263d571f306`:
https://github.com/Graphify-Labs/graphify

- `LICENSE`: upstream Apache License 2.0.
- `NOTICE`: the upstream attribution notice, preserved verbatim.
- `LICENSE-MIT`: the historical MIT license referenced by that notice. Its
  inclusion does not assert that the entire adapted workflow is MIT-licensed.

The upstream NOTICE’s reference to “This product” describes the upstream work,
not the licensing of OneMinute Analyzer as a whole. OneMinute Analyzer is a
separate product; no upstream sponsorship or endorsement is implied.

The adapted file retains its copyright and modification notices. OneMinute
Analyzer’s modifications include TypeScript Leiden/Louvain backends, bounded
traversal, weighted projection, and metrics. No upstream Python runtime is
included in the package.
