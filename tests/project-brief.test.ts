import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  buildProjectBrief,
  planProjectBrief,
  buildEvidenceIndex,
} from "../src/index.js";
async function fixture(
  files: Record<string, string>,
  run: (root: string) => Promise<void>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "project-brief-"));
  try {
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), text);
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("rootless monorepo preserves package boundaries, docs, routes and worker evidence without AST", async () =>
  fixture(
    {
      "README.md": "# Telemetry\n\nCollect and explore service logs.",
      "apps/web/package.json": '{"name":"web"}',
      "apps/web/api.ts": 'app.get("/logs", async () => readLogs());',
      "services/ingest/package.json": '{"name":"ingest"}',
      "services/ingest/worker.ts":
        'queue.process("ingest", async job => store(job.data));',
      "packages/shared/package.json": '{"name":"shared"}',
      "packages/shared/util.ts": "export const identity = x => x;",
    },
    async (root) => {
      const result = await buildProjectBrief(root);
      assert.deepEqual(
        result.brief.boundaries.map((b) => b.id),
        [".", "apps/web", "packages/shared", "services/ingest"],
      );
      assert.ok(
        result.evidence.some((e) => e.signals.includes("route-registration")),
      );
      assert.ok(
        result.evidence.some((e) =>
          e.signals.includes("event-or-worker-registration"),
        ),
      );
      assert.ok(result.evidence.some((e) => e.kind === "documentation-claim"));
      assert.ok(
        result.evidence.some((e) => e.kind === "configuration-declaration"),
      );
      assert.equal(result.brief.coverage.inventoriedFiles, 7);
      const plan = planProjectBrief(result);
      assert.deepEqual(plan.omittedPackages, []);
      assert.equal(JSON.stringify(plan).includes("Log Management"), false);
      assert.deepEqual(plan, planProjectBrief(await buildProjectBrief(root)));
    },
  ));

test("non-JS Python, Go, Rust and Ruby projects retain behavioral entry candidates", async () =>
  fixture(
    {
      "README.rst":
        "Orders service\n==============\n\nAccept orders and dispatch deliveries.",
      "api/pyproject.toml": '[project]\nname = "orders"',
      "api/server.py":
        '@app.post("/orders")\ndef create_order():\n    return persist_order()',
      "worker/go.mod": "module example/dispatch",
      "worker/main.go": 'func main() {\n bus.subscribe("orders", deliver)\n}',
      "cli/Cargo.toml": '[package]\nname = "orders-cli"',
      "cli/main.rs": 'fn main() {\n let cli = Command("dispatch");\n}',
      "ruby/Gemfile": 'gem "sinatra"',
      "ruby/server.rb": "post '/orders' do\n save_order\nend",
    },
    async (root) => {
      const result = await buildProjectBrief(root);
      for (const id of ["api", "worker", "cli", "ruby"])
        assert.ok(result.brief.boundaries.some((b) => b.id === id));
      for (const file of [
        "api/server.py",
        "worker/main.go",
        "cli/main.rs",
        "ruby/server.rb",
      ])
        assert.ok(
          result.evidence.some(
            (e) => e.file === file && e.kind === "implementation",
          ),
          file,
        );
      assert.equal(result.brief.coverage.inspectedTextFiles, 9);
    },
  ));

test("unknown-language and undocumented repositories do not require recognized manifests or AST", async () =>
  fixture(
    {
      "workers/processor.exotic": "onWork(payload) { persist(payload) }",
      "bin/ship": "#!/custom/runtime\nshipOrders()",
      "library/core.exotic": "data Something",
    },
    async (root) => {
      const result = await buildProjectBrief(root);
      assert.equal(result.brief.coverage.inventoriedFiles, 3);
      assert.ok(
        result.brief.warnings.some((w) => w.includes("purpose is unknown")),
      );
      assert.ok(
        result.evidence.some((e) => e.file === "workers/processor.exotic"),
      );
      assert.ok(result.evidence.some((e) => e.file === "bin/ship"));
      assert.equal(result.brief.extensions[".exotic"], 2);
    },
  ));

test("generated README sections are labeled without discarding custom project documentation", async () =>
  fixture(
    {
      "README.md":
        "This is a Next.js project bootstrapped with create-next-app.\n\nGet started by editing app/page.tsx.\n\nOur product reconciles warehouse stock against incoming orders.",
    },
    async (root) => {
      const result = await buildProjectBrief(root);
      assert.ok(result.evidence.some((e) => e.boilerplate));
      const payload = planProjectBrief(result)
        .packets.map((p) => p.payload)
        .join("");
      assert.ok(payload.includes("reconciles warehouse stock"));
      assert.ok(!payload.includes("Get started by editing"));
    },
  ));

test("quoted lines and hashes match source, AST enrichment requires matching file snapshots", async () =>
  fixture(
    {
      "server.ts": 'export function main() {\n return "ready";\n}',
    },
    async (root) => {
      const evidence = await buildEvidenceIndex(root);
      const result = await buildProjectBrief(root, { evidence });
      const item = result.evidence.find((e) => e.file === "server.ts")!;
      assert.ok(item.symbolIds.length);
      assert.equal(result.getExcerpt(item.id), item.excerpt);
      assert.equal(
        item.contentHash,
        createHash("sha256").update(item.excerpt).digest("hex"),
      );
      assert.throws(() => result.getExcerpt("../secret"));
      await writeFile(
        path.join(root, "server.ts"),
        "export function changed() { return 3; }",
      );
      assert.ok(
        (await buildProjectBrief(root, { evidence })).evidence.every(
          (e) => !e.symbolIds.length,
        ),
      );
    },
  ));

test("ignore rules, symlinks, generated files, binaries and sensitive ranges are excluded", async () =>
  fixture(
    {
      ".gitignore": "ignored/\n",
      "ignored/README.md": "private",
      "node_modules/x/README.md": "dependency",
      "README.md": 'Useful product documentation.\n\napi_key = "do-not-copy"',
      ".env": "SECRET=hidden",
      "server.py": 'app.get("/ready")\nreturn "ok"',
      "binary.blob": '\u0000app.get("/not-real")',
    },
    async (root) => {
      await symlink(path.join(root, "README.md"), path.join(root, "linked.md"));
      const result = await buildProjectBrief(root);
      const payload = JSON.stringify(result);
      for (const text of [
        "do-not-copy",
        "not-real",
        "linked.md",
        "node_modules",
        "ignored/README",
      ])
        assert.ok(!payload.includes(text), text);
      assert.ok(result.brief.warnings.some((w) => w.includes("sensitive")));
    },
  ));

test("planner counts exact serialized envelopes, enforces all caps and reports omissions without truncation", async () =>
  fixture(
    {
      "README.md": "Useful description. ".repeat(40),
      "apps/a/package.json": '{"name":"a"}',
      "apps/a/routes.py":
        '@app.get("/orders")\ndef orders():\n    return database.orders()',
      "apps/b/Cargo.toml": '[package]\nname = "b"',
      "apps/b/workers/main.rs": "fn main() { consume_orders(); }",
    },
    async (root) => {
      const result = await buildProjectBrief(root);
      for (const maxRequests of [0, 1, 2, 10])
        for (const maxInputTokens of [0, 1000, 4000, 20000]) {
          const plan = planProjectBrief(result, {
            maxRequests,
            maxInputTokens,
            maxPacketInputTokens: 2500,
          });
          assert.ok(plan.packets.length <= maxRequests);
          assert.ok(plan.estimatedInputTokens <= maxInputTokens);
          assert.equal(
            plan.estimatedInputTokens,
            plan.packets.reduce((n, p) => n + p.estimatedInputTokens, 0),
          );
          for (const packet of plan.packets) {
            assert.equal(
              packet.estimatedInputTokens,
              Buffer.byteLength(packet.payload) + plan.budget.overheadTokens,
            );
            assert.ok(packet.estimatedInputTokens <= 2500);
            for (const e of JSON.parse(packet.payload).evidence)
              assert.equal(e.excerpt, result.getExcerpt(e.id));
          }
          const selected = plan.packets.flatMap((p) => p.evidenceIds);
          assert.equal(
            selected.length + plan.omittedEvidenceIds.length,
            result.evidence.length,
          );
        }
      assert.throws(() => planProjectBrief(result, { maxRequests: NaN }));
    },
  ));

test("bounded scans disclose incomplete inventory and inspection", async () =>
  fixture(
    {
      "a.py": "print(1)",
      "b.py": "print(2)",
      "c.py": "print(3)",
    },
    async (root) => {
      assert.equal(
        (await buildProjectBrief(root, { maxFiles: 1 })).brief.coverage
          .inventoryLimited,
        true,
      );
      assert.equal(
        (await buildProjectBrief(root, { maxTextFiles: 1 })).brief.coverage
          .textScanLimited,
        true,
      );
      assert.equal(
        (await buildProjectBrief(root, { maxTotalTextBytes: 2 })).brief.coverage
          .textScanLimited,
        true,
      );
    },
  ));

test("manifest boundary wins over services/src convention; collection operations are not routes", async () =>
  fixture(
    {
      "services/package.json": '{"name":"service"}',
      "services/src/main.py": "def main():\n    start()",
      "services/src/store.py":
        'cache.get(key)\ndb.delete(record)\nparams.get("x")',
      "services/src/handler.test.ts": 'app.get("/fake", handler);',
      "services/src/router.ts": 'app.get("/real", handler);',
    },
    async (root) => {
      const result = await buildProjectBrief(root);
      assert.ok(!result.brief.boundaries.some((b) => b.id === "services/src"));
      assert.ok(!result.evidence.some((e) => e.file.endsWith("store.py")));
      assert.ok(
        !planProjectBrief(result).packets.some((p) =>
          p.payload.includes("/fake"),
        ),
      );
      assert.ok(
        planProjectBrief(result).packets.some((p) =>
          p.payload.includes("/real"),
        ),
      );
    },
  ));

test("template resources, agent guidance and code comments do not become behavioral evidence", async () =>
  fixture(
    {
      "README.md":
        "This is a Next.js project bootstrapped with create-next-app.\n\n## Getting Started\n\n- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.\n\nThe application reconciles payments.",
      "AGENTS.md": "Always run unit tests before changing code.",
      "source.ts":
        '/** app.get("/fake", handler) */\nclient.command({query});\nfunction Command(props) { return props; }',
      "cli.ts": 'program.command("deploy").action(deploy);',
    },
    async (root) => {
      const result = await buildProjectBrief(root),
        plan = planProjectBrief(result);
      const payload = plan.packets.map((p) => p.payload).join("");
      assert.ok(payload.includes("reconciles payments"));
      assert.ok(!payload.includes("Getting Started"));
      assert.ok(!payload.includes("AGENTS.md"));
      assert.ok(!payload.includes("/fake"));
      assert.ok(
        result.evidence.some(
          (e) =>
            e.file === "cli.ts" && e.signals.includes("command-registration"),
        ),
      );
    },
  ));

test("startup, workers and scheduled tasks survive earlier process guards and route caps", async () =>
  fixture(
    {
      "main.ts":
        'process.on("uncaughtException", handler);\nasync function bootstrap() {\n await startWorkers();\n await app.listen(8080);\n}',
      "start.workers.ts":
        "export function startWorkers() {\n startLogsConsumer();\n startAlertConsumer();\n}",
      "scheduler.py": '@Cron("0 0 * * *")\ndef cleanup():\n    purge()',
      "routes.ts": Array.from(
        { length: 8 },
        (_, i) => `app.get("/route${i}", handler);`,
      ).join("\n"),
    },
    async (root) => {
      const r = await buildProjectBrief(root);
      assert.ok(
        r.evidence.some(
          (e) =>
            e.file === "main.ts" &&
            e.signals.includes("process-entry-candidate"),
        ),
      );
      assert.ok(r.evidence.some((e) => e.file === "start.workers.ts"));
      assert.ok(r.evidence.some((e) => e.signals.includes("scheduled-task")));
      assert.ok(
        r.evidence.some((e) => e.file === "routes.ts" && e.startLine > 4),
      );
    },
  ));

test("multiline command and route registrations are detected without matching database command calls", async () =>
  fixture(
    {
      "extension.ts":
        'vscode.commands.registerCommand(\n "tool.start", handler\n);\nclient.command({query});',
      "server.ts": 'app.post(\n "/orders", acceptOrder\n);',
    },
    async (root) => {
      const r = await buildProjectBrief(root);
      assert.ok(
        r.evidence.some(
          (e) =>
            e.file === "extension.ts" &&
            e.signals.includes("command-registration"),
        ),
      );
      assert.ok(
        r.evidence.some(
          (e) =>
            e.file === "server.ts" && e.signals.includes("route-registration"),
        ),
      );
      assert.ok(!r.evidence.some((e) => e.startLine === 4));
    },
  ));
