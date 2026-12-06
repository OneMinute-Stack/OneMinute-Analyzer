import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { ChangeTracker } from "../src/changes/engine.js";
import {
  withFeatureKnowledge,
  contextBytes,
  contextTerms,
} from "../src/knowledge/feature-service.js";
import { NavigatorQueries } from "../src/mcp/server.js";
const hash = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
async function fixture(
  run: (
    root: string,
    tracker: ChangeTracker,
    q: NavigatorQueries,
    snapshot: number,
  ) => Promise<void>,
) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-task-context-")),
  );
  const files: Record<string, string> = {
    "invoice.ts":
      "import { approve } from './approval';\nexport function invoice(amount:number){\n return approve(amount);\n}\n",
    "approval.ts":
      "export function approve(amount:number){\n if(amount < 0) throw Error('invoice approval rejected');\n return amount;\n}\n",
    "invoice.py":
      "def invoice(amount):\n    # invoice approval follows currency policy\n    return amount * 2\n",
    "currency.sql": "-- invoice currency invariant\nSELECT 2 AS multiplier;\n",
    "tests/invoice.test.py":
      "def test_invoice_approval():\n    assert invoice(2) == 4\n",
  };
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
  const tracker = await ChangeTracker.open(root);
  try {
    const scan = await tracker.scan();
    const ref = (file: string, endLine: number) => ({
      file,
      fileHash: hash(files[file]),
      startLine: 1,
      endLine,
    });
    await withFeatureKnowledge(root, true, (s) =>
      s.contribute({
        idempotencyKey: "invoice-seed",
        baseSnapshotId: scan.observationId,
        expectedVersion: null,
        change: "new-feature",
        durableReason:
          "Preserve invoice approval ownership and currency policy for future maintenance.",
        feature: {
          id: "invoice-approval",
          name: "Invoice approval",
          aliases: ["invoice", "currency"],
        },
        claims: [
          {
            id: "invoice-purpose",
            kind: "purpose",
            statement:
              "Approve invoice amounts through the declared approval dependency.",
            evidence: [ref("invoice.ts", 4)],
            context: [ref("approval.ts", 4)],
          },
          {
            id: "invoice-currency",
            kind: "constraint",
            statement:
              "Invoice currency calculation follows the multiplier policy declared in SQL.",
            evidence: [ref("invoice.py", 3)],
            context: [ref("currency.sql", 2)],
          },
        ],
        provenance: { agent: "fixture", sessionId: "task-context" },
        learnedFrom: [],
      }),
    );
    await run(root, tracker, new NavigatorQueries(root), scan.observationId);
  } finally {
    await tracker.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}
async function context(
  q: NavigatorQueries,
  args: Record<string, unknown> = {},
) {
  const response = await q.call("oma_context", {
    query: "invoice approval currency",
    maxBytes: 24000,
    ...args,
  });
  assert(!response.isError, response.content[0].text);
  const data = JSON.parse(response.content[0].text);
  assert(contextBytes(data) <= ((args.maxBytes as number) ?? 24000));
  return data;
}

test("task retrieval joins current journal source, static path, contracts, invariants and language-independent tests without knowledge writes", () =>
  fixture(async (root, tracker, q) => {
    const before = await fs.readFile(
      path.join(root, ".oneminute/knowledge.sqlite"),
    );
    const result = await context(q);
    assert.equal(result.schemaVersion, 2);
    assert(result.sources.some((s: any) => s.file === "invoice.py"));
    assert(result.sources.some((s: any) => s.file === "currency.sql"));
    assert(
      result.tests.some(
        (t: any) =>
          result.sources.find((s: any) => s.id === t.source)?.file ===
          "tests/invoice.test.py",
      ),
    );
    assert(
      result.executionPaths.some(
        (e: any) =>
          e.from.file === "invoice.ts" &&
          e.to.file === "approval.ts" &&
          e.kind === "static-call",
      ),
    );
    assert(result.dependencyContracts.length);
    assert(
      result.invariants.some((c: any) => c.claim.endsWith("/invoice-currency")),
    );
    for (const s of result.sources) {
      const text = await fs.readFile(path.join(root, s.file), "utf8");
      assert.equal(
        s.text,
        text
          .split("\n")
          .slice(s.startLine - 1, s.endLine)
          .join("\n"),
      );
      assert.equal(s.fileHash, hash(text));
      assert.equal(s.contentHash, hash(s.text));
      assert.equal(s.freshness, "current");
    }
    assert.deepEqual(
      await fs.readFile(path.join(root, ".oneminute/knowledge.sqlite")),
      before,
    );
  }));

test("live changes suppress stale anchors and relationships; historical requests never substitute working-tree source", () =>
  fixture(async (root, tracker, q, snapshotId) => {
    await context(q);
    await fs.writeFile(
      path.join(root, "approval.ts"),
      "export function replacement(){ return 'invoice changed'; }\n",
    );
    const changed = await context(q);
    assert(
      changed.missingContext.some((x: string) =>
        x.includes("Anchor changed: approval.ts"),
      ),
    );
    assert(
      !changed.executionPaths.some(
        (e: any) => e.kind === "static-call" && e.to?.file === "approval.ts",
      ),
    );
    assert(
      changed.sources
        .filter((s: any) => s.file === "approval.ts")
        .every((s: any) => !s.text.includes("amount < 0")),
    );
    assert(
      changed.features.some((f: any) =>
        f.claims.some((c: any) => c.validity.status === "review"),
      ),
    );
    const historical = await context(q, { snapshotId });
    assert(
      historical.sources.some(
        (s: any) => s.file === "approval.ts" && s.text.includes("amount < 0"),
      ),
    );
    assert(historical.sources.every((s: any) => s.freshness === "historical"));
    assert(
      !historical.executionPaths.some((e: any) => e.kind === "static-call"),
    );
  }));

test("scope exclusions, symlinks and missing test context fail closed", () =>
  fixture(async (root, tracker, q) => {
    await context(q);
    await fs.writeFile(path.join(root, ".gitignore"), "tests/\ncurrency.sql\n");
    await fs.rm(path.join(root, "invoice.py"));
    await fs.symlink("currency.sql", path.join(root, "invoice.py"));
    const result = await context(q);
    assert(
      !result.sources.some((s: any) =>
        ["invoice.py", "currency.sql", "tests/invoice.test.py"].includes(
          s.file,
        ),
      ),
    );
    assert(
      result.missingContext.some((x: string) => x.includes("No relevant test")),
    );
  }));

test("response budget includes escaped source and missing context; no incomplete excerpt is marked whole-symbol", () =>
  fixture(async (root, tracker, q) => {
    for (const maxBytes of [1024, 1600, 3000, 6144, 12000, 24000]) {
      const result = await context(q, { maxBytes });
      assert(Array.isArray(result.missingContext));
      for (const s of result.sources)
        if (s.complete) {
          assert.equal(s.requestedRange, undefined);
          assert.equal(s.nextLine, undefined);
        }
      for (const t of [...result.tests, ...result.dependencyContracts])
        if (t.source)
          assert(result.sources.some((s: any) => s.id === t.source));
    }
  }));

test("no journal or semantic seed still returns bounded source candidates and explicit interpretation gaps", async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-task-empty-")),
  );
  try {
    await fs.writeFile(
      path.join(root, "invoice.py"),
      "def invoice():\n    return 'invoice approval'\n",
    );
    const q = new NavigatorQueries(root),
      result = await context(q);
    assert.equal(result.features.length, 0);
    assert(result.sources.length);
    assert(
      result.missingContext.some((x: string) =>
        x.includes("No matching semantic"),
      ),
    );
    assert(
      (await fs.readdir(path.join(root, ".oneminute"))).includes(
        "changes.sqlite",
      ),
    );
    assert(
      !(await fs.readdir(path.join(root, ".oneminute"))).includes(
        "knowledge.sqlite",
      ),
    );
    const historical = await context(q, { snapshotId: 1 });
    assert.equal(historical.sources.length, 0);
    q.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("partial task windows identify omitted prefixes and remain bounded with escaped source", async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-task-window-")),
  );
  try {
    const lines = [
      "export function recovery(){",
      ...Array.from(
        { length: 40 },
        (_, i) =>
          `  const padding${i} = ${JSON.stringify('quotation " repeated '.repeat(8))};`,
      ),
      "  if (false) throw Error('recovery collision denied');",
      ...Array.from(
        { length: 40 },
        (_, i) =>
          `  const tail${i} = ${JSON.stringify("more padding ".repeat(12))};`,
      ),
      "}",
    ];
    await fs.writeFile(path.join(root, "recovery.ts"), lines.join("\n"));
    const result = await context(new NavigatorQueries(root), {
      query: "recovery collision",
      maxBytes: 6144,
    });
    const excerpt = result.sources.find((s: any) => s.scope === "symbol");
    assert(excerpt);
    assert.equal(excerpt.complete, false);
    assert(excerpt.startLine > excerpt.requestedRange.startLine);
    assert(excerpt.text.includes("recovery collision denied"));
    assert(
      result.missingContext.some((s: string) => s.includes("Partial source")),
    );
    assert.equal(
      excerpt.text,
      lines.slice(excerpt.startLine - 1, excerpt.endLine).join("\n"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("path hints prefer requested implementation and unsupported text remains retrievable", async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-task-hints-")),
  );
  try {
    await fs.writeFile(
      path.join(root, "retry.sql"),
      "-- retry approval duplicate attempt\nSELECT 'manual retry' AS action;\n",
    );
    await fs.writeFile(
      path.join(root, "retry.py"),
      "def retry():\n    return 'retry approval duplicate attempt'\n",
    );
    const result = await context(new NavigatorQueries(root), {
      query: "retry approval",
      paths: ["retry.sql"],
      maxBytes: 3000,
    });
    assert.equal(result.sources[0].file, "retry.sql");
    assert.equal(result.sources[0].freshness, "current");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("test selection uses structural dependencies rather than incidental copies of the query", () =>
  fixture(async (root, tracker, q) => {
    await fs.writeFile(
      path.join(root, "tests/invoice-unrelated.test.ts"),
      "export function unrelated(){ return 'invoice approval currency invoice approval currency'; }\n",
    );
    await fs.writeFile(
      path.join(root, "tests/invoice-connected.test.ts"),
      "import {invoice} from '../invoice';\nexport function invoiceTest(){ return invoice(3); }\n",
    );
    const result = await context(q);
    const testPaths = result.tests.map(
      (t: any) =>
        t.file ?? result.sources.find((s: any) => s.id === t.source)?.file,
    );
    assert(testPaths.includes("tests/invoice-connected.test.ts"));
    assert(!testPaths.includes("tests/invoice-unrelated.test.ts"));
    assert(
      !result.sources.some(
        (s: any) => s.file === "tests/invoice-unrelated.test.ts",
      ),
    );
  }));

test("identifier words preserve exact identifiers and decompose casing, acronyms and separators", () => {
  const terms = contextTerms(
    "getAPIKeyLastUsed LAST_USED_AT HTTPServer2Response user-id caféÉtat",
  );
  for (const word of [
    "get",
    "api",
    "key",
    "last",
    "used",
    "http",
    "server2",
    "respons",
    "user",
    "id",
    "café",
    "état",
    "getapikeylastus",
    "last_used_at",
  ])
    assert(terms.has(word), `Missing identifier term ${word}`);
});

async function rankingFixture(
  files: Record<string, string>,
  run: (q: NavigatorQueries, root: string) => Promise<void>,
) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-relevance-")),
  );
  const q = new NavigatorQueries(root);
  try {
    for (const [file, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), text);
    }
    await run(q, root);
  } finally {
    q.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("default budget returns the requested implementation path and tests before unrelated lexical matches", async () => {
  const files: Record<string, string> = {
    "services/api-key/controller.ts":
      "import {getAPIKeyLastUsed} from './service';\nexport function apiKeyLastUsed(userId:string, keyId:string){\n return getAPIKeyLastUsed(userId,keyId);\n}\n",
    "services/api-key/service.ts":
      "import {lookup} from '../storage';\nexport function getAPIKeyLastUsed(userId:string, keyId:string){\n const row=lookup(userId,keyId);\n if(!row) throw Error('Not found');\n return row.last_used_at;\n}\n",
    "services/storage.ts":
      "export function lookup(owner:string, id:string){\n return {last_used_at: null};\n}\n",
    "services/api-key/service.spec.ts":
      "import {getAPIKeyLastUsed} from './service';\nexport function testAPIKeyLastUsed(){\n const value=getAPIKeyLastUsed('owner','key');\n return value === null;\n}\n",
    "services/api-key-other/identity.ts":
      "export function cacheIdentity(){ return 'api key last used cache ownership authenticated controller service tests'; }\n",
    ...Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [
        `noise/cache-${i}.ts`,
        "export function cacheIdentityPlan(){ return 'api key last used cache ownership authenticated controller service tests'; }\n",
      ]),
    ),
  };
  await rankingFixture(files, async (q) => {
    const result = await context(q, {
      query:
        "Implement authenticated ownership for API key last used lookup with cache fallback and tests",
      paths: ["./services/api-key/"],
      maxBytes: 12000,
    });
    const service = result.sources.find(
      (s: any) =>
        s.file === "services/api-key/service.ts" &&
        s.text.includes("function getAPIKeyLastUsed"),
    );
    assert(
      service?.complete,
      "The target implementation must be returned whole",
    );
    assert(
      result.sources.some(
        (s: any) => s.file === "services/api-key/controller.ts",
      ),
    );
    assert(result.sources.some((s: any) => s.file === "services/storage.ts"));
    assert(
      result.executionPaths.some(
        (e: any) =>
          e.from?.name === "getAPIKeyLastUsed" && e.to?.name === "lookup",
      ),
    );
    assert(
      result.tests.some(
        (t: any) =>
          (t.file ??
            result.sources.find((s: any) => s.id === t.source)?.file) ===
          "services/api-key/service.spec.ts",
      ),
    );
    const firstNoise = result.sources.findIndex(
      (s: any) =>
        s.file.startsWith("noise/") || s.file.includes("api-key-other"),
    );
    const lastPath = Math.max(
      ...[
        "services/api-key/controller.ts",
        "services/api-key/service.ts",
        "services/storage.ts",
      ].map((file) => result.sources.findIndex((s: any) => s.file === file)),
    );
    assert(firstNoise === -1 || firstNoise > lastPath);
    assert(!("concernCoverage" in result));
    assert(
      !result.missingContext.some((s: string) =>
        /identity-key|identity-inputs|receipt|dispatch/.test(s),
      ),
    );
    for (const s of result.sources)
      assert.equal(
        s.text,
        files[s.file]
          .split("\n")
          .slice(s.startLine - 1, s.endLine)
          .join("\n"),
      );
  });
});

test("symbol names seed neutral file paths without hints and connected contracts outrank query prose", async () => {
  await rankingFixture(
    {
      "src/core.ts":
        "import {persist} from './disk';\nexport function rotateAuditArchive(){\n return persist();\n}\n",
      "src/disk.ts": "export function persist(){ return 1; }\n",
      "audit-archive-noise.ts":
        "export const prose='rotate audit archive cache approval retry';\n",
    },
    async (q) => {
      const result = await context(q, {
        query: "Change rotate audit archive behavior",
        maxBytes: 6000,
      });
      assert.equal(result.sources[0].file, "src/core.ts");
      assert(
        result.executionPaths.some(
          (e: any) =>
            e.from?.name === "rotateAuditArchive" && e.to?.name === "persist",
        ),
      );
    },
  );
});

test("directory prefixes seed unsupported languages at path boundaries and respect excluded files", async () => {
  await rankingFixture(
    {
      "engine/work.py": "def recalculate_stock_balance():\n    return 42\n",
      "engine/ignored.py":
        "def recalculate_stock_balance(): return 'excluded'\n",
      "engine/.gitignore": "ignored.py\n",
      "engine-other/recalculate-stock-balance.py":
        "def recalculate_stock_balance(): return 'unrelated'\n",
    },
    async (q) => {
      const result = await context(q, {
        query: "recalculate stock balance",
        paths: ["engine/"],
        maxBytes: 3000,
      });
      assert.equal(result.sources[0].file, "engine/work.py");
      assert(!result.sources.some((s: any) => s.file === "engine/ignored.py"));
      assert(result.sources[0].text.includes("recalculate_stock_balance"));
    },
  );
});

test("class methods retain qualified DI paths under the default response budget", async () => {
  await rankingFixture(
    {
      "keys/service.ts": `export class APIKeyService {
  getAPIKeyLastUsed(userId:string, keyId:string) {
    return { userId, keyId, last_used_at: null };
  }
}
`,
      "keys/controller.ts": `import {Controller, Get} from '@nestjs/common';
import {APIKeyService} from './service';
@Controller('api-keys')
export class ApiKeyController {
  constructor(private readonly service: APIKeyService) {}
  @Get(':id')
  apiKeyLastUsed(userId:string, keyId:string) {
    return this.service.getAPIKeyLastUsed(userId, keyId);
  }
}
`,
      "keys/module.ts": `import {Module} from '@nestjs/common';
import {APIKeyService} from './service';
import {ApiKeyController} from './controller';
@Module({controllers:[ApiKeyController],providers:[APIKeyService]})
export class ApiKeyModule {}
`,
    },
    async (q) => {
      const result = await context(q, {
        query: "API key last used ownership",
        paths: ["keys"],
        maxBytes: 12000,
      });
      assert(
        result.sources.some(
          (s: any) =>
            s.file === "keys/service.ts" &&
            s.complete &&
            s.text.includes("getAPIKeyLastUsed"),
        ),
      );
      const edge = result.executionPaths.find(
        (e: any) =>
          e.from?.name === "apiKeyLastUsed" &&
          e.to?.name === "getAPIKeyLastUsed",
      );
      assert(edge);
      assert.equal(edge.kind, "di-method-reference");
      assert.match(edge.qualification, /Candidate.*runtime/);
    },
  );
});
