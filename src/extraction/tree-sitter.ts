import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type {
  Node as SyntaxNode,
  Language,
  Query,
} from "@vscode/tree-sitter-wasm";
import { packageFile } from "../runtime-paths.js";
import type { SymbolEvidence, SymbolKind } from "../evidence-types.js";
import { hash, location } from "./locations.js";
import { providerRevision, type LanguagePack } from "./registry.js";
import type { LocalFacts } from "./types.js";
const require = createRequire(import.meta.url);
let runtime: Promise<typeof import("@vscode/tree-sitter-wasm")> | undefined;
const loaded = new Map<string, Promise<{ language: Language; query: Query }>>();
export const loadedGrammars = () => [...loaded.keys()];
async function binding() {
  return (runtime ??= import("@vscode/tree-sitter-wasm").then(
    async (module) => {
      const api = (module as any).default ?? module;
      await api.Parser.init();
      return api;
    },
  ));
}
async function grammar(pack: Readonly<LanguagePack>) {
  const key = pack.id + ":" + providerRevision(pack);
  let pending = loaded.get(key);
  if (!pending) {
    pending = (async () => {
      const api = await binding();
      const file = pack.wasm.startsWith("bundled:")
        ? fileURLToPath(
            packageFile("third-party/languages/" + pack.wasm.slice(8)),
          )
        : require.resolve(pack.wasm);
      const bytes = await readFile(file);
      if (bytes.length > 16 * 1024 * 1024 || hash(bytes) !== pack.sha256)
        throw Error("Grammar checksum mismatch: " + pack.id);
      const language = await api.Language.load(bytes),
        query = new api.Query(language, pack.query);
      return { language, query };
    })();
    loaded.set(key, pending);
    pending.catch(() => loaded.delete(key));
  }
  return pending;
}
export type SyntaxExtension = (
  root: SyntaxNode,
  facts: LocalFacts,
  text: string,
  file: string,
) => void;
/** Only transient syntax trees. File facts contain ranges and compact strings, never ASTs/source copies. */
export async function extractTree(
  file: string,
  text: string,
  pack: Readonly<LanguagePack>,
  extend?: SyntaxExtension,
): Promise<LocalFacts> {
  const whole = {
    ...location(file, text, 0, text.length, "file"),
    kind: "file" as const,
  };
  const facts: LocalFacts = {
    language: pack.id,
    provider: providerRevision(pack),
    complete: true,
    index: {
      version: 1,
      files: [whole],
      symbols: [],
      calls: [],
      references: [],
      warnings: [],
    },
    imports: [],
  };
  const api = await binding(),
    { language, query } = await grammar(pack),
    parser = new api.Parser();
  parser.setLanguage(language);
  parser.setTimeoutMicros(250000);
  const tree = parser.parse(text);
  if (!tree) {
    parser.delete();
    throw Error("Syntax parsing exceeded time budget: " + file);
  }
  try {
    const root = tree.rootNode;
    // This binding reports UTF-16 code units. Refuse a binding/grammar that violates the evidence convention.
    if (root.endIndex !== text.length)
      throw Error("Unexpected parser offset encoding");
    facts.complete = !root.hasError;
    if (root.hasError)
      facts.index.warnings.push("Partial syntax (parse errors): " + file);
    const queryStart = performance.now();
    const matches = query.matches(root, {
      matchLimit: 50000,
      timeoutMicros: 250000,
    });
    if (performance.now() - queryStart >= 240)
      throw Error("Syntax query exceeded time budget: " + file);
    if (query.didExceedMatchLimit() || matches.length > 50000)
      throw Error("Syntax query budget exceeded: " + file);
    const definitions: { node: SyntaxNode; symbol: SymbolEvidence }[] = [];
    const definitionIds = new Set<string>();
    for (const match of matches) {
      const definition = match.captures.find((c) =>
          c.name.startsWith("definition."),
        ),
        name = match.captures.find((c) => c.name === "name");
      if (!definition || !name || definition.node.hasError) continue;
      const node = definition.node,
        body = node.childForFieldName("body");
      const symbol: SymbolEvidence = {
        ...location(
          file,
          text,
          node.startIndex,
          node.endIndex,
          definition.name,
        ),
        kind: definition.name.slice(11) as SymbolKind,
        name: name.node.text.slice(0, 512),
        parentId: whole.id,
        signature: text
          .slice(
            node.startIndex,
            body?.startIndex ?? Math.min(node.endIndex, node.startIndex + 2000),
          )
          .slice(0, 2000),
        hasBody: !!body,
      };
      if (!definitionIds.has(symbol.id)) {
        definitionIds.add(symbol.id);
        definitions.push({ node, symbol });
      }
    }
    definitions.sort(
      (a, b) =>
        a.symbol.startOffset - b.symbol.startOffset ||
        b.symbol.endOffset - a.symbol.endOffset,
    );
    const stack: SymbolEvidence[] = [];
    for (const { symbol } of definitions) {
      while (stack.length && stack.at(-1)!.endOffset <= symbol.startOffset)
        stack.pop();
      if (stack.length) symbol.parentId = stack.at(-1)!.id;
      stack.push(symbol);
      facts.index.symbols.push(symbol);
    }
    const bySyntaxId = new Map(definitions.map((d) => [d.node.id, d.symbol]));
    const container = (node: SyntaxNode) => {
      for (let p: SyntaxNode | null = node; p; p = p.parent) {
        const symbol = bySyntaxId.get(p.id);
        if (symbol) return symbol;
      }
      return undefined;
    };
    for (const match of matches) {
      const call = match.captures.find((c) => c.name === "call"),
        callee = match.captures.find((c) => c.name === "callee"),
        imp = match.captures.find((c) => c.name === "import");
      if (imp && !imp.node.hasError) {
        const loc = location(
          file,
          text,
          imp.node.startIndex,
          imp.node.endIndex,
          "import",
        );
        facts.imports.push(loc);
        facts.index.references.push({
          ...loc,
          kind: "reference",
          name: imp.node.text.slice(0, 1024),
          containerId: whole.id,
          resolution: "unresolved",
          reason:
            "Import syntax only; module resolution requires a semantic provider",
        });
      }
      if (call && callee && !call.node.hasError) {
        const parent = container(call.node);
        facts.index.calls.push({
          ...location(
            file,
            text,
            call.node.startIndex,
            call.node.endIndex,
            "call",
          ),
          kind: "call",
          callee: callee.node.text.slice(0, 512),
          containerId: parent?.id ?? whole.id,
          callerId:
            parent &&
            ["function", "method", "constructor"].includes(parent.kind)
              ? parent.id
              : null,
          resolution: "unresolved",
          relationship: "static-call",
          reason: "Syntax occurrence; target binding is not established",
        });
      }
    }
    if (facts.complete) extend?.(root, facts, text, file);
    return facts;
  } finally {
    tree.delete();
    parser.delete();
  }
}
