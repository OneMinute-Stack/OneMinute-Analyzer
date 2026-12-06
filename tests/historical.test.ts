import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ChangeTracker } from "../src/changes/engine.js";
import { SnapshotReader } from "../src/changes/snapshots.js";
import { SourceSnapshot } from "../src/source-snapshot.js";
import { buildSnapshotEvidence } from "../src/evidence.js";
import { analyzeSnapshot } from "../src/analyzer.js";
async function fixture(
  fn: (root: string, t: ChangeTracker, r: SnapshotReader) => Promise<void>,
) {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "oma-historical-")),
  );
  const t = await ChangeTracker.open(root);
  try {
    await fn(root, t, new SnapshotReader(t.journal));
  } finally {
    await t.close();
    await rm(root, { recursive: true, force: true });
  }
}
test("observations include scope reentry with no ordinary change and preserve past membership", () =>
  fixture(async (root, t, r) => {
    await writeFile(path.join(root, "a.ts"), "export function a(){return 1}");
    const first = await t.scan();
    await writeFile(path.join(root, ".gitignore"), "a.ts\n");
    const excluded = await t.scan();
    await writeFile(path.join(root, "a.ts"), "export function a(){return 2}");
    await writeFile(path.join(root, ".gitignore"), "");
    const reentry = await t.scan();
    assert.equal(t.journal.changes().length, 0);
    assert.equal(
      r.inspectSnapshot(first.observationId).files[0].status,
      "present",
    );
    assert.equal(
      r.inspectSnapshot(excluded.observationId).files[0].status,
      "excluded",
    );
    assert.notEqual(
      r.inspectSnapshot(first.observationId).files[0].revisionId,
      r.inspectSnapshot(reentry.observationId).files[0].revisionId,
    );
    assert.equal(
      t.journal.db.prepare("SELECT count(*) n FROM blobs").get() &&
        t.journal.stats().blobs,
      2,
    );
    for (let n = 0; n < 130; n++) await t.scan();
    assert.equal(
      r.inspectSnapshot(reentry.observationId).files[0].status,
      "present",
    );
  }));
test("historical compiler inputs and excerpts survive deletion of today's files", () =>
  fixture(async (root, t, r) => {
    await mkdir(path.join(root, "src"));
    await writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } },
      }),
    );
    await writeFile(
      path.join(root, "src/a.ts"),
      "export function a(x:number){return x+1}",
    );
    await writeFile(
      path.join(root, "src/b.ts"),
      "import {a} from '@/a'; export function b(){return a(1)}",
    );
    const scan = await t.scan();
    const saved = r.sources(scan.observationId);
    const before = await buildSnapshotEvidence(
      new SourceSnapshot(saved.sources),
    );
    assert(before.index.calls.some((c) => c.resolution === "resolved"));
    await rm(path.join(root, "src"), { recursive: true });
    await rm(path.join(root, "tsconfig.json"));
    const after = await buildSnapshotEvidence(
      new SourceSnapshot(r.sources(scan.observationId).sources),
    );
    assert.deepEqual(after.index, before.index);
    assert(after.getExcerpt(after.index.symbols[0].id).includes("return x+1"));
  }));
test("missing historical config cannot use current configuration or dependencies", async () => {
  const sources = new SourceSnapshot(
    new Map([
      ["tsconfig.json", '{"extends":"./missing.json"}'],
      ["a.ts", "import {readFile} from 'node:fs'; export const a=1;"],
    ]),
  );
  const result = await analyzeSnapshot(sources);
  assert(result.warnings.some((w) => w.includes("missing.json")));
  assert.equal(result.files[0].imports[0].kind, "external");
});
test("preexisting history establishes a new snapshot starting point without backfill", () =>
  fixture(async (root, t, r) => {
    await writeFile(path.join(root, "a.ts"), "const a=1");
    const first = await t.scan();
    const old = t.journal.revision(1);
    t.journal.db.exec(
      "DELETE FROM snapshot_entries; DELETE FROM observation_changes; DELETE FROM snapshot_head; DELETE FROM observations;",
    );
    const next = await t.capturePaths(["a.ts"]);
    assert(next.observationId > first.observationId);
    assert.throws(
      () => r.inspectSnapshot(first.observationId),
      /Unknown snapshot/,
    );
    assert.deepEqual(t.journal.revision(1), old);
    assert(r.inspectSnapshot(next.observationId).full);
  }));
test("capture failure records unavailable membership without reporting deletion", () =>
  fixture(async (root, t, r) => {
    await writeFile(path.join(root, "huge.ts"), "x".repeat(2_000_001));
    const first = await t.scan();
    assert.equal(
      r
        .inspectSnapshot(first.observationId)
        .files.find((e) => e.path === "huge.ts")?.status,
      "unavailable",
    );
    assert.equal(first.changes.length, 0);
  }));
