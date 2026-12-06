# Production test suite

Run `npm ci` and `npm test` from the production package root. `npm test` builds the production CLI and hook before running every `tests/*.test.ts` file with Node and tsx. No parent checkout is required.

The existing 54 test files were imported from the parent development checkout. Their assertions remain intact except for verified production contracts: identity tool inventory, disabled access with an identity-only exception, hidden custom journal storage, and the built `dist/hook.js` entry point. The unsafe journal location is also tested explicitly for rejection.

The knowledge helper and legacy skill are under `tests/fixtures`. Frozen explanation benchmarks are under `tests/fixtures/openai-comparison`; their original manifest hashes are checked by the existing tests. Tests create disposable projects in the OS temporary directory. No live account or model request is needed by this suite. Native client acceptance is performed separately.
