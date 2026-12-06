import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ChangeTracker } from "../src/changes/engine.js";
import {
  withFeatureKnowledge,
  contextBytes,
} from "../src/knowledge/feature-service.js";
import type {
  FeatureContribution,
  SourceReference,
} from "../src/knowledge/features.js";
import { NavigatorQueries } from "../src/mcp/server.js";

async function fixture(
  run: (
    root: string,
    t: ChangeTracker,
    c: FeatureContribution,
  ) => Promise<void>,
) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-semantic-")),
  );
  await fs.writeFile(
    path.join(root, "billing.py"),
    "def invoice(total):\n    return total * 2\n",
  );
  await fs.writeFile(
    path.join(root, "policy.sql"),
    "SELECT 2 AS multiplier;\n",
  );
  const t = await ChangeTracker.open(root);
  try {
    const scan = await t.scan();
    const refs = t.journal.db.prepare("SELECT path,hash FROM files").all() as {
      path: string;
      hash: string;
    }[];
    const ref = (file: string, endLine = 1): SourceReference => ({
      file,
      fileHash: refs.find((r) => r.path === file)!.hash,
      startLine: 1,
      endLine,
    });
    const c: FeatureContribution = {
      idempotencyKey: "seed-billing",
      baseSnapshotId: scan.observationId,
      expectedVersion: null,
      change: "new-feature",
      durableReason:
        "Preserve the billing purpose and implementation contract for future changes.",
      feature: {
        id: "billing",
        name: "Invoice calculation",
        aliases: ["boletos", "customer charges"],
      },
      claims: [
        {
          id: "billing-purpose",
          kind: "purpose",
          statement:
            "Compute customer invoice totals using the configured pricing policy.",
          evidence: [ref("billing.py", 2)],
          context: [ref("policy.sql")],
        },
        {
          id: "billing-owner",
          kind: "responsibility",
          role: "policy",
          statement:
            "The billing implementation applies the multiplier to customer totals.",
          evidence: [ref("billing.py", 2)],
          context: [],
        },
      ],
      provenance: { agent: "test-agent", sessionId: "session-1" },
      learnedFrom: [],
    };
    await run(root, t, c);
  } finally {
    await t.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}
const read = (root: string, query = "boletos", extra = {}) =>
  withFeatureKnowledge(root, false, (s) =>
    s.context({ query, ...extra }),
  ) as Promise<any>;
const put = (root: string, c: unknown) =>
  withFeatureKnowledge(root, true, (s) => s.contribute(c));

test("persistent language-independent claims, aliases, receipts and no-op contributions", () =>
  fixture(async (root, t, c) => {
    const before = await fs.readdir(path.join(root, ".oneminute"));
    const empty = await read(root);
    assert.equal(empty.snapshotId, c.baseSnapshotId);
    assert.deepEqual(empty.features, []);
    assert.deepEqual(
      await fs.readdir(path.join(root, ".oneminute")),
      before,
      "read must not create knowledge storage",
    );
    assert.equal((await put(root, c))!.status, "contributed");
    assert.equal((await put(root, c))!.replayed, true);
    const loaded = await read(root);
    assert.equal(loaded.features[0].id, "billing");
    assert.equal(loaded.features[0].claims[0].validity.status, "current");
    assert(
      Object.values(loaded.citations).some((x: any) => x.file === "billing.py"),
    );
    assert.equal(
      (await put(root, {
        ...c,
        idempotencyKey: "same",
        expectedVersion: 1,
        change: "evidence-refreshed",
      }))!.status,
      "unchanged",
    );
    const next = {
      ...c,
      idempotencyKey: "update",
      expectedVersion: 1,
      change: "behavior-changed",
      claims: c.claims.map((x) => ({
        ...x,
        statement: x.statement + " Changes are preserved for later inspection.",
      })),
    };
    assert.equal((await put(root, next))!.version, 2);
    const original = await withFeatureKnowledge(root, false, (s) =>
      s.inspect("billing", 1),
    );
    assert.equal(original!.claims[0].statement, c.claims[0].statement);
    await assert.rejects(
      put(root, { ...next, idempotencyKey: "racing" }),
      /version conflict/,
    );
    await assert.rejects(
      put(root, {
        ...c,
        durableReason:
          "Different content with a repeated submission identifier.",
      }),
      /Idempotency/,
    );
  }));

test("rejects unsupported evidence, summaries without purpose, invalid paths and relationship targets atomically", () =>
  fixture(async (root, t, c) => {
    const bad = structuredClone(c);
    bad.claims[0].evidence[0].fileHash = "0".repeat(64);
    await assert.rejects(put(root, bad), /hash/);
    await assert.rejects(put(root, { ...c, claims: [c.claims[1]] }), /purpose/);
    const traverse = structuredClone(c);
    traverse.claims[0].evidence[0].file = "../billing.py";
    await assert.rejects(put(root, traverse), /project-relative/);
    const range = structuredClone(c);
    range.claims[0].evidence[0].endLine = 999;
    await assert.rejects(put(root, range), /range/);
    const target = structuredClone(c);
    target.claims.push({
      id: "missing-relation",
      kind: "behavior",
      statement:
        "The billing feature forwards the resulting total to a downstream feature.",
      evidence: [c.claims[0].evidence[0]],
      context: [],
      relationship: {
        targetFeatureId: "missing",
        mechanism: "function return",
        condition: "on invoice calculation",
      },
    });
    await assert.rejects(put(root, target), /Unknown relationship/);
    assert.deepEqual((await read(root)).features, []);
    await put(root, c);
    assert.equal((await read(root)).features.length, 1);
  }));

test("invalidates dependency context and uncaptured edits while preserving historical evidence", () =>
  fixture(async (root, t, c) => {
    await put(root, c);
    await fs.writeFile(
      path.join(root, "policy.sql"),
      "SELECT 3 AS multiplier;\n",
    );
    let result = await read(root);
    assert.equal(
      result.features[0].claims[0].validity.status,
      "review",
      "live change before journal capture",
    );
    assert.equal(
      result.features[0].claims[1].validity.status,
      "current",
      "unrelated claim remains valid",
    );
    const scan = await t.scan();
    result = await read(root, "boletos", { snapshotId: scan.observationId });
    assert.equal(result.features[0].claims[0].validity.status, "review");
    const old = await read(root, "boletos", { snapshotId: c.baseSnapshotId });
    assert(
      old.features[0].claims.every((x: any) => x.validity.status === "current"),
    );
    await fs.rm(path.join(root, "billing.py"));
    await t.scan();
    assert.equal(
      (await read(root)).features[0].claims[1].validity.status,
      "review",
    );
  }));

test("scope exclusion is unknown and exact source reversions restore support without asserting runtime truth", () =>
  fixture(async (root, t, c) => {
    await put(root, c);
    await fs.writeFile(path.join(root, ".gitignore"), "billing.py\n");
    assert.equal(
      (await read(root)).features[0].claims[0].validity.status,
      "unknown",
    );
    await t.scan();
    assert.equal(
      (await read(root)).features[0].claims[0].validity.status,
      "unknown",
    );
    await fs.writeFile(path.join(root, ".gitignore"), "");
    await t.scan();
    const r = await read(root);
    assert.equal(r.features[0].claims[0].validity.status, "current");
    assert.match(r.qualification, /not verified runtime/);
  }));

test("whole claims stay inside wire budget; FTS syntax is escaped and old text does not match a new version", () =>
  fixture(async (root, t, c) => {
    await put(root, c);
    const tiny = await read(root, "boletos", { maxBytes: 1024 });
    assert(contextBytes(tiny) <= 1024);
    assert(tiny.omittedClaims > 0);
    for (const f of tiny.features)
      for (const claim of f.claims)
        for (const id of claim.evidence) assert(tiny.citations[id]);
    const normal = await read(
      root,
      '"boletos" OR * - ( ); DROP TABLE semantic_versions;',
    );
    assert(normal.features.length);
    const scan = await t.scan();
    const updated = {
      ...c,
      idempotencyKey: "alias-update",
      baseSnapshotId: scan.observationId,
      expectedVersion: 1,
      change: "ownership-corrected",
      feature: { ...c.feature, aliases: ["payments"] },
    };
    await put(root, updated);
    assert.equal((await read(root, "boletos")).features.length, 0);
    assert.equal(
      (await read(root, "boletos", { snapshotId: c.baseSnapshotId })).features
        .length,
      1,
    );
  }));

test("MCP orientation tools contribute and retrieve without building graph; structural tools still share verified source anchors", () =>
  fixture(async (root, t, c) => {
    await fs.writeFile(
      path.join(root, "billing.ts"),
      "export function calculate(total:number){return total*2;}\n",
    );
    const scan = await t.scan();
    const row = t.journal.db
      .prepare("SELECT hash FROM files WHERE path='billing.ts'")
      .get() as { hash: string };
    const input = {
      ...c,
      baseSnapshotId: scan.observationId,
      claims: c.claims.map((x) => ({
        ...x,
        evidence: [
          { file: "billing.ts", fileHash: row.hash, startLine: 1, endLine: 1 },
        ],
      })),
    };
    const q = new NavigatorQueries(root);
    const call = async (name: string, args: any) => {
      const r = await q.call(name, args);
      return { r, data: JSON.parse(r.content[0].text) };
    };
    assert(!(await call("oma_knowledge_contribute", input)).r.isError);
    let result = await call("oma_context", {
      query: "customer charges",
      mode: "orientation",
    });
    assert.equal(result.data.features.length, 1);
    assert.equal(
      (q as any).graph,
      undefined,
      "functional retrieval must not initialize navigator",
    );
    const found = await call("oma_search", { query: "calculate" });
    assert(found.data.results.length);
    result = await call("oma_context", {
      query: "boletos",
      mode: "orientation",
    });
    assert(
      Object.values(result.data.citations).some(
        (x: any) => x.navigation?.snapshot === found.data.snapshot,
      ),
    );
    const detail = await call("oma_knowledge_inspect", {
      featureId: "billing",
      claimId: "billing-purpose",
    });
    assert.equal(detail.data.claims.length, 1);
    assert.equal(detail.data.partial, true);
    assert(
      (await call("oma_context", { query: "billing", maxBytes: 100 })).r
        .isError,
    );
  }));

test("relationship support must cover the target and context changes invalidate only the affected claims", () =>
  fixture(async (root, t, c) => {
    const target = {
      ...c,
      idempotencyKey: "target",
      feature: {
        id: "pricing-policy",
        name: "Pricing policy",
        aliases: ["rate rule"],
      },
      claims: [
        {
          id: "policy-purpose",
          kind: "purpose" as const,
          statement:
            "Supply the pricing multiplier used to calculate invoice totals.",
          evidence: [c.claims[0].context[0]],
          context: [],
        },
      ],
    };
    await put(root, target);
    const relation = {
      id: "billing-relationship",
      kind: "behavior" as const,
      statement:
        "Invoice calculation relies on the separately maintained pricing policy.",
      evidence: [c.claims[0].evidence[0]],
      context: [],
      relationship: {
        targetFeatureId: "pricing-policy",
        mechanism: "pricing policy input",
        condition: "when calculating an invoice",
      },
    };
    await assert.rejects(
      put(root, { ...c, claims: [...c.claims, relation] }),
      /target feature/,
    );
    await put(root, {
      ...c,
      claims: [...c.claims, { ...relation, context: [c.claims[0].context[0]] }],
    });
    await fs.writeFile(
      path.join(root, "policy.sql"),
      "SELECT 7 AS multiplier;\n",
    );
    await t.scan();
    const r = await read(root);
    assert.equal(
      r.features[0].claims.find((x: any) => x.id === "billing-relationship")
        .validity.status,
      "review",
    );
    assert.equal(
      r.features[0].claims.find((x: any) => x.id === "billing-owner").validity
        .status,
      "current",
    );
  }));

test("partial captures never claim complete validity and replacement journals cannot inherit knowledge identities", () =>
  fixture(async (root, t, c) => {
    await put(root, c);
    const partial = await t.capturePaths(["billing.py"]);
    const r = await read(root, "boletos", {
      snapshotId: partial.observationId,
    });
    assert.equal(r.features[0].claims[0].validity.status, "unknown");
    await assert.rejects(
      put(root, {
        ...c,
        idempotencyKey: "partial",
        baseSnapshotId: partial.observationId,
        expectedVersion: 1,
        change: "evidence-refreshed",
      }),
      /complete captured snapshot/,
    );
    const old = t.journal.metadata("baselineAt")!;
    t.journal.setMetadata("baselineAt", "replacement-baseline");
    await assert.rejects(read(root), /different project or journal/);
    t.journal.setMetadata("baselineAt", old);
    assert.equal(
      (await read(root, "boletos", { snapshotId: c.baseSnapshotId })).features
        .length,
      1,
    );
  }));

test("functional coverage precedes verbose details while preserving qualifiers and bounded evidence", () =>
  fixture(async (root, t, c) => {
    for (const [id, name, stage] of [
      ["capture-stage", "Task detection", "detection"],
      ["generation-stage", "Evidence and inference", "inference"],
      ["delivery-stage", "Dashboard updates", "dashboard"],
    ]) {
      await put(root, {
        ...c,
        idempotencyKey: id,
        feature: { id, name, aliases: [stage] },
        claims: [
          {
            ...c.claims[0],
            id: id + "-purpose",
            statement: `The ${stage} stage owns a durable part of the functional pipeline.`,
            context: [],
          },
          ...Array.from({ length: 7 }, (_, i) => ({
            ...c.claims[1],
            id: id + "-detail-" + i,
            statement:
              `The ${stage} implementation detail ${i} is described here. ` +
              "Additional implementation context consumes the bounded response. ".repeat(
                8,
              ),
          })),
        ],
      });
    }
    // A changed dependency must remain visibly qualified even in the breadth pass.
    await fs.writeFile(
      path.join(root, "billing.py"),
      "def invoice(total):\n    return total * 3\n",
    );
    const result = await read(
      root,
      "Explain detection, inference and dashboard updates",
      { maxBytes: 3000 },
    );
    assert.deepEqual(
      new Set(result.features.map((f: any) => f.id)),
      new Set(["capture-stage", "generation-stage", "delivery-stage"]),
    );
    assert(result.omittedClaims > 0);
    assert(contextBytes(result) <= 3000);
    assert.match(result.qualification, /not verified runtime/);
    for (const f of result.features) {
      assert.equal(f.claims[0].kind, "purpose");
      assert.equal(f.claims[0].validity.status, "review");
      for (const claim of f.claims)
        for (const id of [...claim.evidence, ...claim.context])
          assert(result.citations[id]);
    }
  }));

test("candidate diversification reaches a complementary stage below the initial FTS limit", () =>
  fixture(async (root, t, c) => {
    for (const [id, name, statement] of [
      [
        "evidence-primary",
        "Evidence preparation",
        "Evidence preparation assembles evidence for the captured implementation.",
      ],
      [
        "evidence-secondary",
        "Evidence assembly",
        "Evidence assembly retains evidence for the captured implementation.",
      ],
      [
        "dashboard-stage",
        "Dashboard delivery",
        "Dashboard delivery displays the retained result to the user.",
      ],
    ])
      await put(root, {
        ...c,
        idempotencyKey: id,
        feature: { id, name, aliases: [] },
        claims: [{ ...c.claims[0], id: id + "-purpose", statement }],
      });
    const r = await read(root, "evidence dashboard", { limit: 2 });
    assert.equal(r.features.length, 2);
    assert(r.features.some((f: any) => f.id === "dashboard-stage"));
    assert(r.features.some((f: any) => f.id.startsWith("evidence-")));
    assert.equal(r.moreFeatures, true);
  }));

test("uncovered requested claim terms beat repetitive detail inside a feature", () =>
  fixture(async (root, t, c) => {
    await put(root, {
      ...c,
      feature: {
        ...c.feature,
        name: "Processing pipeline",
        aliases: ["inference", "caching", "dashboard"],
      },
      claims: [
        {
          ...c.claims[0],
          statement:
            "Inference produces an explanation of the captured code changes.",
          context: [],
        },
        ...Array.from({ length: 5 }, (_, i) => ({
          ...c.claims[1],
          id: "inference-detail-" + i,
          statement:
            `Inference implementation detail ${i} describes the inference process. ` +
            "Supporting details consume space. ".repeat(12),
        })),
        {
          ...c.claims[1],
          id: "cache-result",
          statement:
            "Caching reuses a saved result for matching task evidence.",
        },
        {
          ...c.claims[1],
          id: "dashboard-delivery",
          statement:
            "Dashboard delivery reloads the saved explanation after notification.",
        },
      ],
    });
    const r = await read(root, "inference caching dashboard", {
      maxBytes: 2200,
    });
    const ids = r.features.flatMap((f: any) => f.claims.map((x: any) => x.id));
    assert(ids.includes("cache-result"));
    assert(ids.includes("dashboard-delivery"));
    assert(r.omittedClaims > 0);
    assert(contextBytes(r) <= 2200);
  }));
