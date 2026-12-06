import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { startServer } from "../src/server.js";
import type { Analysis } from "../src/types.js";

test("removed Explore endpoints do not expose saved project diagrams", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oma-dashboard-"));
  await mkdir(path.join(root, ".oneminute"));
  await writeFile(path.join(root, ".oneminute/graph.json"), JSON.stringify({schemaVersion:1,application:{},nodes:[],edges:[],evidence:[],coverage:{},provenance:{}}));
  const active = await startServer({ name: "fixture" } as Analysis, 0, {
    projectRoot: root, automaticExplanations:false,
  });
  try {
    assert.deepEqual(await (await fetch(active.url + "/api/analysis")).json(), {name: "fixture"});
    for (const route of ["/api/explanation", "/api/features"]) {
      assert.equal((await fetch(active.url + route)).status, 404);
      assert.equal((await fetch(active.url + route, {method:"HEAD"})).status, 404);
    }
  } finally {
    await new Promise<void>((resolve) => active.server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
