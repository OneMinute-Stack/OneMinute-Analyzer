/** Build-specific acceptance oracle, independent of the production contract linker.
 * Checks reviewed literal invoke sites plus Build's two known forwarding helpers.
 * node --import tsx scripts/validate-build-ipc.ts /path/to/Build [baseline-checkpoint.json]
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import ts from "typescript";
import { buildNativeProjectEngine } from "../src/project-engine/build.js";
import { verifiedExcerpt } from "../src/extraction/locations.js";
const root = await fs.realpath(process.argv[2]),
  capture = await buildNativeProjectEngine(root),
  { evidence, input, sources } = capture.checkpoint;
const texts = new Map(
  input.nodes
    .filter((n) => n.kind === "file")
    .map((n) => [n.file, sources.find((s) => s.nodeId === n.id)!.text]),
);
const expected: string[] = [],
  dynamic: string[] = [];
for (const [file, text] of texts) {
  if (!/\.[cm]?[jt]sx?$/.test(file) || !text.includes("@tauri-apps/api/core"))
    continue;
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const name = n.expression.text,
        recognized =
          name === "invoke" ||
          (file === "src/services/browser.ts" && name === "command") ||
          (file === "src/hooks/useProjectActions.ts" && name === "run");
      if (recognized) {
        const arg = n.arguments[0];
        if (
          arg &&
          (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))
        )
          expected.push(JSON.stringify([file, n.getStart(ast), arg.text]));
        else
          dynamic.push(
            file +
              ":" +
              (ast.getLineAndCharacterOfPosition(n.getStart()).line + 1),
          );
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(ast);
}
const nodes = new Map(input.nodes.map((n) => [n.id, n])),
  edges = input.edges.filter((e) => e.kind === "ipc-invokes");
const actual = edges.map((e) => {
  const relation = evidence.relations!.find((r) => r.id === e.evidenceId)!;
  for (const p of relation.parts) verifiedExcerpt(p, texts.get(p.file)!);
  const site = relation.parts[0];
  return JSON.stringify([site.file, site.startOffset, nodes.get(e.to)!.name]);
});
assert.deepEqual(actual.sort(), expected.sort());
for (const name of [
  "agent_connect",
  "agent_request",
  "agent_respond",
  "agent_disconnect",
  "browser_action",
  "browser_layout",
])
  assert.ok(
    edges.some((e) => nodes.get(e.to)!.name === name),
    name,
  );
let parity: unknown;
if (process.argv[3]) {
  const before = JSON.parse(await fs.readFile(process.argv[3], "utf8"));
  const checks = [
    ["nodes", before.input.nodes, input.nodes],
    ["edges", before.input.edges, input.edges],
    ...(["files", "symbols", "calls", "references"] as const).map((key) => [
      key,
      before.evidence[key],
      evidence[key],
    ]),
  ] as [string, unknown[], unknown[]][];
  parity = Object.fromEntries(
    checks.map(([key, old, current]) => {
      const present = new Set(current.map((v) => JSON.stringify(v))),
        missing = old.filter((v) => !present.has(JSON.stringify(v))).length;
      assert.equal(missing, 0, key);
      return [key, { preserved: old.length, missing }];
    }),
  );
}
console.log(
  JSON.stringify(
    {
      auditedStaticSites: expected.length,
      matchedEdges: actual.length,
      unlinkedDynamicOrForwardingSites: dynamic,
      rustFiles: evidence.files.filter((f) => f.file.endsWith(".rs")).length,
      rustDeclarations: evidence.symbols.filter((s) => s.file.endsWith(".rs"))
        .length,
      rustCallOccurrences: evidence.calls.filter((c) => c.file.endsWith(".rs"))
        .length,
      parity,
    },
    null,
    2,
  ),
);
