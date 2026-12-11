import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { withFeatureKnowledge } from "../src/knowledge/feature-service.js";
import { ChangeTracker } from "../src/changes/engine.js";
import { taskContext } from "../src/knowledge/task-context.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const original =
  "const limit = 1;\nexport function retries() { return limit; }\n";
async function fixture(t: any) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-freshness-")),
  );
  // Cleanup owns exactly this mkdtemp result; no wildcard or shared-parent removal.
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = (source: string) =>
    fs.writeFile(path.join(root, "retry.ts"), source);
  await write(original);
  const saved = await withFeatureKnowledge(root, true, (s) =>
    s.contribute({
      statement: "Retry attempts follow the module limit.",
      evidence: [
        {
          file: "retry.ts",
          fileHash: hash(original),
          startLine: 2,
          endLine: 2,
        },
      ],
    }),
  );
  const read = () =>
    withFeatureKnowledge(root, false, (s) =>
      s.context({ query: "retry attempts", maxBytes: 6000 }),
    );
  return { root, write, saved: saved!, read };
}

test("unrelated trivia retains a note, relocates live evidence and leaves stored revisions immutable", async (t) => {
  const { root, write, saved, read } = await fixture(t);
  const changed =
    "// An unrelated heading.\n" +
    original +
    "\n// An unrelated trailing comment.\n";
  await write(changed); // Deliberately no watcher/capture before the next retrieval.
  const context = (await read())!;
  assert.equal(context.features.length, 1);
  const claim = context.features[0].claims[0],
    citation = context.citations[claim.evidence[0]];
  assert.equal(claim.validity.status, "current");
  assert.equal(citation.fileHash, hash(original));
  assert.equal(citation.startLine, 2);
  assert.equal(citation.current.fileHash, hash(changed));
  assert.equal(citation.current.startLine, 3);
  assert.equal(
    citation.current.revisionId,
    null,
    "Do not invent a captured revision for live bytes",
  );
  assert.equal(
    changed.slice(citation.current.startOffset, citation.current.endOffset),
    original.split("\n")[1] + "\n",
  );
  await withFeatureKnowledge(root, false, async (s) => {
    const before = s.latestSnapshotId();
    const detail = await s.inspect(saved.noteId);
    assert.equal(detail.claims[0].validity.status, "current");
    assert.equal(
      detail.currentCitations[claim.evidence[0]].fileHash,
      hash(changed),
    );
    assert.equal(
      detail.claims[0].evidence[0].location.fileHash,
      hash(original),
    );
    assert.equal(detail.version, 1);
    const packed = await taskContext(
      root,
      context,
      { query: "retry attempts", maxBytes: 6000 },
      s.journal,
    );
    assert.ok(
      packed.sources.some(
        (source: any) =>
          source.basis.startsWith("claim:") &&
          source.fileHash === hash(changed) &&
          source.startLine === 3,
      ),
    );
    assert.equal(
      s.latestSnapshotId(),
      before,
      "Reads must not manufacture journal versions",
    );
  });
});

test("substantive context edits, directives, changed cited ranges, missing and ignored source stay excluded", async (t) => {
  const { root, write, saved, read } = await fixture(t);
  for (const source of [
    original.replace("limit = 1", "limit = 2"), // Dependency outside the cited line.
    'import {limit} from "./different-policy";\n' +
      original.split("\n")[1] +
      "\n",
    "// @ts-ignore\n" + original,
    original.replace("return limit", "return 0"),
    original.replace("return limit", "/* changed cited range */ return limit"),
    original + "export function broken( {\n",
  ]) {
    await write(source);
    assert.equal((await read())!.features.length, 0, source);
    await withFeatureKnowledge(root, false, async (s) =>
      assert.notEqual(
        (await s.inspect(saved.noteId)).claims[0].validity.status,
        "current",
      ),
    );
  }
  await write(original);
  assert.equal((await read())!.features.length, 1);
  await fs.writeFile(path.join(root, ".gitignore"), "retry.ts\n");
  assert.equal((await read())!.features.length, 0);
  await fs.unlink(path.join(root, ".gitignore"));
  await fs.unlink(path.join(root, "retry.ts"));
  assert.equal((await read())!.features.length, 0);
});

test("historical reassociation stays bound to its captured snapshot, independent of later live edits", async (t) => {
  const { root, write } = await fixture(t);
  const changed = "\n" + original;
  await write(changed);
  const tracker = await ChangeTracker.open(root);
  await tracker.scan();
  await tracker.close();
  const snapshotId = await withFeatureKnowledge(root, false, (s) =>
    s.latestSnapshotId(),
  );
  await write(original.replace("limit = 1", "limit = 9"));
  await withFeatureKnowledge(root, false, async (s) => {
    assert.equal(
      (await s.context({ query: "retry attempts" })).features.length,
      0,
    );
    const historic = await s.context({
      query: "retry attempts",
      snapshotId: snapshotId!,
    });
    assert.equal(historic.features.length, 1);
    const citation = Object.values(historic.citations)[0] as any;
    assert.equal(citation.current.fileHash, hash(changed));
    assert.ok(Number.isInteger(citation.current.revisionId));
    assert.equal(
      s.journal.revision(citation.current.revisionId).hash,
      hash(changed),
    );
  });
});

test("formatting near compiler directives and unsupported syntax are not guessed safe", async (t) => {
  const { root } = await fixture(t);
  for (const [file, source, changed] of [
    [
      "directive.ts",
      "// @ts-ignore\nexport const a = bad();\n",
      "// @ts-ignore\n\nexport const a = bad();\n",
    ],
    [
      "policy.rs",
      "pub fn limit() -> u32 { 1 }\n",
      "pub fn limit() -> u32 { 1 }\n// unrelated\n",
    ],
  ]) {
    await fs.writeFile(path.join(root, file), source);
    const saved = await withFeatureKnowledge(root, true, (s) =>
      s.contribute({
        statement: "Policy limit observation for " + file,
        evidence: [
          {
            file,
            fileHash: hash(source),
            startLine: 1,
            endLine: source.split("\n").length - 1,
          },
        ],
      }),
    );
    await fs.writeFile(path.join(root, file), changed);
    await withFeatureKnowledge(root, false, async (s) =>
      assert.equal(
        (await s.inspect(saved!.noteId)).claims[0].validity.status,
        "review",
      ),
    );
  }
});
