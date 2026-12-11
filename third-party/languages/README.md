# Tree-sitter grammar assets

`tree-sitter-c.wasm` is the unmodified prebuilt WASM asset from
[`tree-sitter-c@0.24.1`](https://www.npmjs.com/package/tree-sitter-c/v/0.24.1),
MIT licensed. Its license is retained beside it. SHA-256:
`c852c2a85ebf2beb636aa3b0ef7f7e70458684d74f6741b20dcb296885bed9f9`.
Only this asset is vendored; the package's native addons and generated C parser
sources are not shipped.

The other enabled grammars and the compatible Tree-sitter 0.25.10 WASM runtime
come from the pinned dependency `@vscode/tree-sitter-wasm@0.3.1`, published by
Microsoft. Its license and component provenance (`cgmanifest.json`) remain in
that dependency. OMA verifies every enabled grammar against the SHA-256 recorded
in `src/extraction/packs.json` before loading it. Updating a grammar requires
updating that manifest and rerunning the language fixtures and package smoke test.

No grammar is downloaded, generated, or compiled at runtime. The Microsoft
package also contains grammars OMA does not use; they are installed but never
loaded by OMA. A smaller distribution can substitute compatible individual WASM
packs without changing the graph, cache, or retrieval interfaces.
