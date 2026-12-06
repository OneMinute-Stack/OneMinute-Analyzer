import { test } from "node:test";
import { get } from "node:http";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { analyzeProject } from "../src/analyzer.js";
import { startServer } from "../src/server.js";
async function fixture(
  files: Record<string, string>,
  fn: (root: string) => Promise<void>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "oneminute-test-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await writeFile(path.join(root, name), content);
    }
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
test("resolves aliases, re-exports, require, dynamic literal imports and records evidence", async () =>
  fixture(
    {
      "package.json": '{"name":"example","dependencies":{"next":"1"}}',
      "tsconfig.json":
        '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}',
      "src/app/page.tsx": `import {value} from '@/lib/value';\nexport {value} from '../lib/value.js';\nconst x = require('../lib/value');\nimport('../lib/value');\nimport('./missing');\nimport('react');\n// import './imaginary';\n`,
      "src/lib/value.ts": "export const value=42;",
    },
    async (root) => {
      const a = await analyzeProject(root);
      assert.equal(a.framework, "Next.js");
      assert.equal(a.stats.resolved, 4);
      assert.equal(a.stats.unresolved, 1);
      assert.equal(a.stats.external, 1);
      assert.equal(a.connections[0].count, 4);
      assert.equal(a.connections[0].files[0].line, 1);
      assert.deepEqual(
        a.files.find((f) => f.id.endsWith("value.ts"))?.exports,
        ["value"],
      );
      assert.equal(a.modules.find((m) => m.name === "app")?.role, "Routes");
    },
  ));
test("detects separate frameworks across manifests and respects nested ignores, generated directories and symlinks", async () =>
  fixture(
    {
      "package.json": "{}",
      "client/package.json": '{"dependencies":{"react":"1"}}',
      "server/package.json": '{"dependencies":{"express":"1","mongoose":"1"}}',
      ".gitignore": "ignored/\n",
      "ignored/x.ts": "",
      "node_modules/x.ts": "",
      "dist/x.ts": "",
      "server/.gitignore": "secret.ts\n",
      "server/secret.ts": "",
      "server/models/User.ts": "export const User = {};",
      "client/components/User.tsx":
        "export default function User(){return null;}",
    },
    async (root) => {
      await symlink(path.join(root, "server"), path.join(root, "linked"));
      const a = await analyzeProject(root);
      assert.equal(a.framework, "Monorepo");
      assert.equal(
        a.packages.find((p) => p.id === "client")?.framework,
        "React",
      );
      assert.equal(
        a.packages.find((p) => p.id === "server")?.framework,
        "Express",
      );
      assert.equal(a.files.length, 2);
      assert.equal(
        a.files.find((f) => f.id.includes("models"))?.layer,
        "Backend",
      );
    },
  ));
test("handles cycles and does not invent connections", async () =>
  fixture(
    {
      "a.ts": "import './b'; import('./'+name);",
      "b.ts": "import './a';",
      "orphan.ts": "export const alone = true;",
    },
    async (root) => {
      const a = await analyzeProject(root);
      assert.equal(a.stats.resolved, 2);
      assert.equal(a.connections.length, 0);
      assert.equal(a.warnings.length, 1);
      assert.equal(
        a.files.find((f) => f.id === "orphan.ts")?.imports.length,
        0,
      );
    },
  ));
test("serves only a local snapshot and rejects foreign hosts and mutations", async () =>
  fixture({}, async (root) => {
    const a = await analyzeProject(root);
    assert.equal(a.framework, "Unknown");
    const { server, url } = await startServer(a, 0);
    try {
      const response = await fetch(url + "/api/analysis");
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), a);
      assert.equal(response.headers.get("access-control-allow-origin"), null);
      const foreignHostStatus = await new Promise<number | undefined>(
        (resolve, reject) => {
          get(
            url + "/api/analysis",
            { headers: { Host: "evil.example" } },
            (r) => {
              r.resume();
              resolve(r.statusCode);
            },
          ).on("error", reject);
        },
      );
      assert.equal(foreignHostStatus, 403);
      assert.equal(
        (await fetch(url + "/api/analysis", { method: "POST" })).status,
        405,
      );
      assert.equal((await fetch(url + "/%2e%2e%2fpackage.json")).status, 403);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
    }
  }));
