import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { analyzeProject } from "../src/analyzer.js";
async function fixture(
  files: Record<string, string>,
  check: (root: string) => Promise<void>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "oneminute-packages-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      const full = path.join(root, name);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content);
    }
    await check(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const manifest = (data: object) => JSON.stringify(data);
test("rootless packages have nearest ownership, independent frameworks and declared local links", async () =>
  fixture(
    {
      "apps/web/package.json": manifest({
        name: "web",
        dependencies: { next: "1", "@repo/lib": "file:../../packages/lib" },
      }),
      "apps/web/page.tsx":
        "import {x} from '../../packages/lib/index'; export default x;",
      "services/package.json": manifest({
        name: "api",
        dependencies: { "@nestjs/core": "1" },
      }),
      "services/index.ts": "export const api=1;",
      "packages/lib/package.json": manifest({
        name: "@repo/lib",
        devDependencies: { next: "1", react: "1" },
        peerDependencies: { react: "*" },
      }),
      "packages/lib/index.ts": "export const x=1;",
      "scripts/task.ts": "export const task=1;",
    },
    async (root) => {
      const a = await analyzeProject(root);
      assert.equal(a.framework, "Monorepo");
      assert.equal(a.packages.length, 3);
      assert.deepEqual(
        a.packages.map((p) => [p.id, p.framework]),
        [
          ["apps/web", "Next.js"],
          ["packages/lib", "Unknown"],
          ["services", "NestJS"],
        ],
      );
      assert.equal(
        a.files.find((f) => f.id === "apps/web/page.tsx")?.packageId,
        "apps/web",
      );
      assert.deepEqual(a.repositoryFiles, ["scripts/task.ts"]);
      assert.equal(
        a.modules.find((m) => m.directory === "services")?.packageId,
        "services",
      );
      assert.deepEqual(a.packages[0].localDependencies, [
        {
          name: "@repo/lib",
          specifier: "file:../../packages/lib",
          section: "dependencies",
          target: "packages/lib",
        },
      ]);
      assert.equal(a.stats.resolved, 1);
      assert.equal(a.connections.length, 1);
      assert.equal(a.connections[0].files[0].target, "packages/lib/index.ts");
      assert.equal(a.packages[1].frameworkEvidence.length, 3);
      for (const p of a.packages)
        assert.deepEqual(
          p.files,
          a.files.filter((f) => f.packageId === p.id).map((f) => f.id),
        );
    },
  ));
for (const workspaces of [
  ["apps/*", "!apps/excluded"],
  { packages: ["apps/*", "!apps/excluded"] },
])
  test(`workspace ${Array.isArray(workspaces) ? "array" : "object"} patterns restrict discovery and follow file dependencies`, async () =>
    fixture(
      {
        "package.json": manifest({ name: "root", workspaces }),
        "root.ts": "",
        "apps/web/package.json": manifest({
          name: "web",
          dependencies: {
            shared: "file:../../shared",
            missing: "file:../../missing",
            outside: "file:../../../outside",
          },
        }),
        "apps/web/index.ts": "",
        "apps/web/example/package.json": manifest({ name: "fixture" }),
        "apps/web/example/index.ts": "",
        "apps/excluded/package.json": manifest({ name: "excluded" }),
        "apps/excluded/index.ts": "",
        "shared/package.json": manifest({
          name: "shared",
          dependencies: { next: "1" },
        }),
        "shared/index.ts": "",
      },
      async (root) => {
        const a = await analyzeProject(root);
        assert.deepEqual(
          a.packages.map((p) => p.id),
          [".", "apps/web", "shared"],
        );
        assert.equal(
          a.packages.find((p) => p.id === "shared")?.discovery,
          "local-dependency",
        );
        assert.equal(
          a.files.find((f) => f.id === "apps/web/example/index.ts")?.packageId,
          "apps/web",
        );
        assert.equal(
          a.files.find((f) => f.id === "apps/excluded/index.ts")?.packageId,
          ".",
        );
        assert.equal(a.packages[0].framework, "Unknown");
        assert.equal(a.connections.length, 0);
        assert.equal(a.warnings.length, 2);
      },
    ));
test("pnpm globs work without a root manifest, with exclusions and workspace links", async () =>
  fixture(
    {
      "pnpm-workspace.yaml":
        "packages:\n  - 'packages/{one,two}'\n  - '!packages/two'\n  - 'apps/*'\n",
      "packages/one/package.json": manifest({ name: "one" }),
      "packages/one/a.ts": "",
      "packages/two/package.json": manifest({ name: "two" }),
      "packages/two/b.ts": "",
      "apps/web/package.json": manifest({
        name: "web",
        dependencies: { one: "workspace:*" },
      }),
      "apps/web/a.ts": "",
    },
    async (root) => {
      const a = await analyzeProject(root);
      assert.deepEqual(
        a.packages.map((p) => p.id),
        ["apps/web", "packages/one"],
      );
      assert.deepEqual(a.repositoryFiles, ["packages/two/b.ts"]);
      assert.equal(a.packages[0].localDependencies[0].target, "packages/one");
      assert.equal(a.connections.length, 0);
    },
  ));
test("fallback ownership uses path boundaries and nested packages, including duplicate names", async () =>
  fixture(
    {
      "a/package.json": manifest({
        name: "duplicate",
        dependencies: { react: "1", express: "1", mongoose: "1" },
      }),
      "a/x.ts": "",
      "a/nested/package.json": manifest({
        name: "duplicate",
        dependencies: { express: "1" },
      }),
      "a/nested/x.ts": "",
      "ab/x.ts": "",
      "bad/package.json": "null",
      "bad/x.ts": "",
    },
    async (root) => {
      const a = await analyzeProject(root);
      assert.deepEqual(
        a.packages.map((p) => p.id),
        ["a", "a/nested"],
      );
      assert.equal(a.packages[0].framework, "MERN");
      assert.equal(a.packages[1].framework, "Express");
      assert.deepEqual(a.packages[0].files, ["a/x.ts"]);
      assert.deepEqual(a.repositoryFiles, ["ab/x.ts", "bad/x.ts"]);
      assert.equal(a.warnings.length, 1);
    },
  ));
test("malformed declarations warn and fall back; no manifests leaves repository files", async () => {
  await fixture(
    {
      "pnpm-workspace.yaml": "packages: [",
      "a/package.json": "{}",
      "a/x.ts": "",
    },
    async (root) => {
      const a = await analyzeProject(root);
      assert.equal(a.packages.length, 1);
      assert.equal(a.warnings.length, 1);
    },
  );
  await fixture({ "x.ts": "" }, async (root) => {
    const a = await analyzeProject(root);
    assert.deepEqual(a.packages, []);
    assert.deepEqual(a.repositoryFiles, ["x.ts"]);
    assert.equal(a.framework, "Unknown");
  });
});
