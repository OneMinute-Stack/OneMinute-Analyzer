import { buildNavigator } from "../experimental/navigator.js";
import { captureFile } from "../changes/capture.js";
import { inventoryProject } from "../inventory.js";
import type { NativeParseCache } from "../project-engine/parse-cache.js";
import type { ProviderOutput, LocalFacts } from "./types.js";
import { languageForFile, providerRevision } from "./registry.js";
import { extractTree } from "./tree-sitter.js";
import { frameworkAdapters, syntaxRevision } from "./frameworks.js";
import { location } from "./locations.js";
export interface SourceProvider {
  id: string;
  extract(root: string, cache?: NativeParseCache): Promise<ProviderOutput>;
}
export const typescriptProvider: SourceProvider = {
  id: "typescript",
  async extract(root, cache) {
    const navigator = await buildNavigator(root, cache?.parse),
      files = new Map(navigator.evidence.index.files.map((f) => [f.file, f])),
      docs = new Map(navigator.brief.evidence.map((d) => [d.id, d]));
    const texts = new Map(
      navigator.evidence.index.files.map((f) => [
        f.file,
        navigator.evidence.getExcerpt(f.id),
      ]),
    );
    return {
      id: "typescript",
      nodes: navigator.nodes,
      edges: navigator.edges,
      index: navigator.evidence.index,
      warnings: navigator.warnings,
      sources: navigator.nodes.map((node) => {
        const doc = docs.get(node.sourceId);
        if (node.kind === "documentation" && doc)
          return {
            nodeId: node.id,
            fileHash: doc.fileHash,
            firstLine: doc.startLine,
            text: doc.excerpt,
            kind: "documentation" as const,
            qualification: "Documentation claim, not verified implementation",
          };
        const file = files.get(node.file)!;
        return {
          nodeId: node.id,
          fileHash: file.fileHash,
          firstLine: 1,
          text: texts.get(node.file)!,
          kind: "implementation" as const,
          qualification: "Source excerpt, not proof of runtime behavior",
        };
      }),
    };
  },
};
export async function structuralProvider(
  root: string,
  cache?: NativeParseCache,
) {
  const output: ProviderOutput = {
      id: "tree-sitter",
      nodes: [],
      edges: [],
      index: {
        version: 1,
        files: [],
        symbols: [],
        calls: [],
        references: [],
        warnings: [],
      },
      sources: [],
      warnings: [],
    },
    facts = new Map<string, LocalFacts>();
  const inventory = await inventoryProject(root, {
    profile: "analyzer",
    maxFiles: 20001,
  });
  if (inventory.limited || inventory.unavailable.length)
    throw Error("Structural inventory incomplete");
  for (const warning of inventory.warnings) output.warnings.push(warning);
  const sources = new Map<string, string>();
  for (const file of inventory.files) {
    const pack = languageForFile(file);
    if (!pack) continue;
    let text: string;
    try {
      text = (await captureFile(root, file, 2_000_000)).bytes.toString("utf8");
    } catch {
      output.warnings.push("Structural source unavailable: " + file);
      continue;
    }
    sources.set(file, text);
    let local: LocalFacts;
    try {
      const revision = providerRevision(pack) + syntaxRevision(pack.id);
      const extract = () =>
        extractTree(file, text, pack, (...args) => {
          for (const adapter of frameworkAdapters)
            adapter.syntax[pack.id]?.(...args);
        });
      local = cache
        ? await cache.fileFacts(file, text, revision, extract)
        : await extract();
    } catch (error) {
      local = {
        language: pack.id,
        provider: providerRevision(pack),
        complete: false,
        imports: [],
        index: {
          version: 1,
          files: [
            { ...location(file, text, 0, text.length, "file"), kind: "file" },
          ],
          symbols: [],
          calls: [],
          references: [],
          warnings: [
            `Structural extraction unavailable for ${file}: ${String(error).slice(0, 200)}`,
          ],
        },
      };
    }
    facts.set(file, local);
    for (const warning of local.index.warnings) output.warnings.push(warning);
    for (const key of ["files", "symbols", "calls", "references"] as const)
      for (const item of local.index[key])
        (output.index[key] as any[]).push(item);
    for (const item of [...local.index.files, ...local.index.symbols]) {
      const id = item.id;
      output.nodes.push({
        id,
        file,
        name: item.kind === "file" ? file : item.name,
        kind: item.kind,
        startLine: item.startLine,
        endLine: item.endLine,
        sourceId: item.id,
      });
      output.sources.push({
        nodeId: id,
        fileHash: item.fileHash,
        firstLine: 1,
        text,
        kind: "implementation",
        qualification:
          "Captured syntax; bindings and runtime behavior are not established",
      });
      if (item.kind !== "file")
        output.edges.push({
          from: item.parentId,
          to: id,
          kind: "contains",
          evidenceId: id,
          qualification: "Syntactic declaration containment",
          confidence: "extracted",
        });
    }
  }
  return { output, facts, sources };
}
