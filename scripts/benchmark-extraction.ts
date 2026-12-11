/** Read-only source benchmark. All mutable journals and edit trials use a temporary copy.
 * node --expose-gc --import tsx scripts/benchmark-extraction.ts /path/to/project artifacts/report.json
 */
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildNativeProjectEngine } from "../src/project-engine/build.js";
import { typescriptProvider } from "../src/extraction/providers.js";
import { NativeProjectGraph } from "../src/project-engine/graph.js";
import { NativeParseCache } from "../src/project-engine/parse-cache.js";
import { NativeProjectIndex } from "../src/project-engine/store.js";
import { ChangeJournal } from "../src/changes/store.js";
import { encodeGraphValue } from "../src/project-engine/storage-codec.js";
import { hash } from "../src/extraction/locations.js";
import { loadedGrammars } from "../src/extraction/tree-sitter.js";
import { inventoryProject } from "../src/inventory.js";
import { captureFile } from "../src/changes/capture.js";
const [root, output, mode] = process.argv.slice(2);
if (!root || !output)
  throw Error("Usage: benchmark-extraction.ts ROOT OUTPUT [legacy|current]");
if (mode) {
  const cache = new NativeParseCache(root),
    runs = [];
  for (let i = 0; i < 3; i++) {
    globalThis.gc?.();
    cache.begin();
    const start = performance.now();
    const capture =
      mode === "legacy"
        ? await (async () => {
            const p = await typescriptProvider.extract(root, cache),
              input = {
                nodes: p.nodes,
                edges: p.edges,
                sourceSnapshot: "benchmark",
              };
            new NativeProjectGraph(input);
            return {
              checkpoint: { input, evidence: p.index, sources: p.sources },
            };
          })()
        : await buildNativeProjectEngine(root, cache);
    const elapsedMs = performance.now() - start,
      parsing = cache.finish(),
      data = capture.checkpoint;
    const stored = data.sources.map(({ text, ...rest }) => ({
      ...rest,
      blobHash: hash(text),
    }));
    const blobs = new Map(data.sources.map((s) => [hash(s.text), s.text]));
    runs.push({
      elapsedMs,
      nodes: data.input.nodes.length,
      edges: data.input.edges.length,
      files: data.evidence.files.length,
      parsed: parsing.parsedFiles.length,
      extracted: parsing.extractedFiles.length,
      checkpointBytes: encodeGraphValue({ ...data, sources: stored }).length,
      factsBytes: cache
        .records()
        .reduce((sum, r) => sum + encodeGraphValue(r.facts).length, 0),
      sourceBytes: [...blobs.values()].reduce(
        (sum, t) => sum + Buffer.byteLength(t),
        0,
      ),
    });
  }
  console.log(
    JSON.stringify({
      mode,
      runs,
      peakRssBytes: process.resourceUsage().maxRSS * 1024,
      loadedGrammars: loadedGrammars().map((s) => s.split(":")[0]),
    }),
  );
} else {
  const samples = [];
  for (let repeat = 0; repeat < 3; repeat++)
    for (const kind of ["legacy", "current"]) {
      const result = spawnSync(
        process.execPath,
        [
          "--expose-gc",
          "--import",
          "tsx",
          fileURLToPath(import.meta.url),
          root,
          output,
          kind,
        ],
        { encoding: "utf8", maxBuffer: 5_000_000 },
      );
      if (result.status !== 0) throw Error(result.stderr || result.stdout);
      samples.push(JSON.parse(result.stdout));
    }
  const temp = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "oma-extraction-bench-")),
    ),
    copy = path.join(temp, "project");
  await fs.mkdir(copy);
  const inventory = await inventoryProject(root, {
    profile: "analyzer",
    maxFiles: 20001,
  });
  if (inventory.limited || inventory.unavailable.length)
    throw Error("Incomplete benchmark input");
  for (const file of inventory.files) {
    try {
      const captured = await captureFile(root, file, 2_000_000);
      await fs.mkdir(path.dirname(path.join(copy, file)), { recursive: true });
      await fs.writeFile(path.join(copy, file), captured.bytes);
    } catch (error: any) {
      if (error.code !== "FILE_EXCLUDED") throw error;
    }
  }
  const journal = new ChangeJournal(path.join(temp, "changes.sqlite"), false),
    index = new NativeProjectIndex(journal, copy),
    incremental = [];
  try {
    for (const trial of [
      "initial",
      "unchanged",
      "rust-edit",
      "unchanged-after-edit",
    ]) {
      if (trial === "rust-edit") {
        const file = inventory.files.find((f) => f.endsWith(".rs"));
        if (!file) throw Error("Rust edit benchmark requires a Rust file");
        await fs.appendFile(
          path.join(copy, file),
          "\n// benchmark edit in temporary copy only\n",
        );
      }
      const start = performance.now(),
        capture = await index.refresh();
      incremental.push({
        trial,
        elapsedMs: performance.now() - start,
        extraction: capture.extraction,
        parsing: capture.parsing,
        writes: { ...index.lastWrite },
      });
    }
    const disk = async (dir: string): Promise<number> => {
      let bytes = 0;
      for (const e of await fs.readdir(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        bytes += e.isDirectory() ? await disk(f) : (await fs.stat(f)).size;
      }
      return bytes;
    };
    journal.db.pragma("wal_checkpoint(TRUNCATE)");
    const report = {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      source: root,
      samples,
      incremental,
      graphDirectoryBytes: await disk(index.storageDirectory),
      journalBytes: (await fs.stat(journal.filename)).size,
    };
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    index.close();
    journal.close();
    await fs.rm(temp, { recursive: true, force: true });
  }
}
