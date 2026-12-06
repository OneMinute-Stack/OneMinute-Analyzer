import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MAX_RESPONSE_BYTES } from "../src/mcp/server.js";

test(
  "stdio MCP navigation, evidence, limits, and snapshot freshness",
  { timeout: 60000 },
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "oma-mcp-"));
    const client = new Client({ name: "oma-test", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", path.resolve("src/cli.ts"), "mcp", root],
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (b) => {
      stderr += b;
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert(Buffer.byteLength(JSON.stringify(result)) <= MAX_RESPONSE_BYTES);
      const content = result.content as { type: string; text: string }[];
      return { result, data: JSON.parse(content[0].text) };
    };
    try {
      await writeFile(
        path.join(root, "price.ts"),
        "export function price(n:number){return n*2;}\n",
      );
      await writeFile(
        path.join(root, "checkout.ts"),
        "import {price} from './price'; export function checkout(){return price(3);}\n",
      );
      await client.connect(transport);
      const tools = await client.listTools();
      assert.deepEqual(
        tools.tools.map((t) => t.name),
        [
          "oma_identity",
          "oma_context",
          "oma_knowledge_contribute",
          "oma_knowledge_inspect",
          "oma_search",
          "oma_neighbors",
          "oma_inspect",
          "oma_path", "oma_impact", "oma_communities", "oma_graph_status",
        ],
      );
      assert(
        tools.tools
          .filter((t) => t.name !== "oma_knowledge_contribute")
          .every((t) => t.annotations?.readOnlyHint),
      );
      assert.equal(
        tools.tools.find((t) => t.name === "oma_knowledge_contribute")
          ?.annotations?.readOnlyHint,
        false,
      );
      assert.deepEqual(
        (await call("oma_context", { query: "checkout" })).data.features,
        [],
      );
      let { data: found } = await call("oma_search", {
        query: "checkout",
        limit: 1,
      });
      assert.equal(found.freshness.status, "current");
      assert.equal(found.results.length, 1);
      assert(found.truncated);
      const node = found.results[0];
      assert.equal(node.name, "checkout");
      assert.equal(node.location.startLine, 1);
      assert.equal(found.engine, "native-persistent");
      const status = (await call("oma_graph_status", {})).data;
      assert(status.nodes > 0);
      const pathResult = (await call("oma_path", { source: "checkout", target: "price", snapshot: found.snapshot })).data;
      assert.equal(pathResult.result.status, "found");
      const impact = (await call("oma_impact", { id: "price", snapshot: found.snapshot })).data;
      assert(impact.result.hits.some((h: any) => h.node.name === "checkout"));
      assert.equal((await call("oma_communities", { snapshot: found.snapshot })).data.algorithm, "leiden");
      const { data: neighbors } = await call("oma_neighbors", {
        id: node.id,
        snapshot: found.snapshot,
      });
      const edge = neighbors.results.find((r: any) => r.kind === "static-call");
      assert.equal(edge.node.name, "price");
      assert.equal(edge.evidence.location.file, "checkout.ts");
      assert(edge.evidence.location.contentHash);
      assert.equal(neighbors.depth, 1);
      const { data: excerpt } = await call("oma_inspect", {
        id: node.id,
        snapshot: found.snapshot,
      });
      assert(excerpt.excerpt.text.includes("price(3)"));
      const { data: page } = await call("oma_neighbors", {
        id: node.id,
        snapshot: found.snapshot,
        limit: 1,
      });
      assert.equal(page.results.length, 1);
      assert.equal(page.nextOffset, 1);
      for (const args of [
        { query: "price", limit: 51 },
        { query: "price", depth: 10 },
        { query: "price", refresh: "yes" },
      ])
        assert((await call("oma_search", args)).result.isError);
      assert(
        (
          await call("oma_inspect", {
            id: "/etc/passwd",
            snapshot: found.snapshot,
          })
        ).result.isError,
      );
      await writeFile(
        path.join(root, "price.ts"),
        "export function price(n:number){return n*3;}\n",
      );
      assert.equal(
        (await call("oma_search", { query: "price" })).data.freshness.status,
        "stale",
      );
      await writeFile(
        path.join(root, "new.ts"),
        "export function added(){return 1;}\n",
      );
      assert(
        (
          await call("oma_search", { query: "added" })
        ).data.freshness.changedFiles.includes("new.ts"),
      );
      const fresh = (
        await call("oma_search", { query: "added", refresh: true })
      ).data;
      assert.equal(fresh.freshness.status, "current");
      assert.equal(fresh.results[0].name, "added");
      assert.notEqual(fresh.snapshot, found.snapshot);
      assert(
        (await call("oma_neighbors", { id: node.id, snapshot: found.snapshot }))
          .result.isError,
      );
      await rm(path.join(root, "new.ts"));
      assert.equal(
        (await call("oma_search", { query: "price" })).data.freshness.status,
        "stale",
      );
      // Existing graph remains usable and inspect returns captured rather than live source.
      const price = (await call("oma_search", { query: "price", limit: 1 }))
        .data;
      await writeFile(
        path.join(root, "price.ts"),
        "export function price(){return 99;}\n",
      );
      const old = (
        await call("oma_inspect", {
          id: price.results[0].id,
          snapshot: price.snapshot,
        })
      ).data;
      assert.equal(old.freshness.status, "stale");
      assert(old.excerpt.text.includes("n*3"));
      assert.deepEqual((await readdir(root)).sort(), [
        ".oneminute",
        "checkout.ts",
        "price.ts",
      ]);
      await writeFile(
        path.join(root, "many.ts"),
        Array.from(
          { length: 60 },
          (_, i) =>
            `export function long_${"x".repeat(700)}_${i}(){return ${i};}`,
        ).join("\n"),
      );
      const large = (
        await call("oma_search", { query: "long_", limit: 50, refresh: true })
      ).data;
      assert(large.truncated);
      assert(large.results.length > 0 && large.results.length < 50);
      assert.equal(stderr, "");
    } finally {
      await client.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
