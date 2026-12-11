import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { extractProject } from "../src/extraction/pipeline.js";

test("provider assembly preserves reference sets above the JavaScript argument limit", async (t) => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-reference-volume-")),
  );
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // Same failure mechanism as the generated SDK bundle: a flat reference list,
  // not deep syntax recursion. Keep the fixture below the normal file-size limit.
  const count = 150_000;
  await fs.writeFile(
    path.join(root, "large.ts"),
    "export const value = 1;\n" + "value;\n".repeat(count),
  );
  const result = await extractProject(root);
  const refs = result.evidence.references.filter(
    (r) => r.file === "large.ts" && r.name === "value",
  );
  assert.equal(refs.length, count);
  const captured = result.evidence.files.find((f) => f.file === "large.ts")!;
  assert.ok(refs.every((r) => r.fileHash === captured.fileHash));
  assert.equal(new Set(refs.map((r) => r.id)).size, count);
  assert.ok(refs[0].startOffset < refs.at(-1)!.startOffset);
});
