import ts from "typescript";
import path from "node:path";
import type {
  EvidenceIndex,
  EvidenceLocation,
  RelationEvidence,
} from "../evidence-types.js";
import type { GraphEdge, GraphNode } from "../project-engine/graph.js";
import type { SourceParser } from "../project-engine/parse-cache.js";
import type { LocalFacts, ContractFact } from "./types.js";
import { hash, location } from "./locations.js";
import { typescriptExtension } from "./registry.js";
const under = (file: string, root: string) =>
  !root || file.startsWith(root + "/");
/** Source-only Tauri v2 contract linker. It neither expands Rust macros nor checks runtime permissions. */
export function linkTauri(
  files: ReadonlyMap<string, string>,
  facts: ReadonlyMap<string, LocalFacts>,
  index: EvidenceIndex,
  nodes: GraphNode[],
  parse?: SourceParser,
) {
  const edges: GraphEdge[] = [],
    relations: RelationEvidence[] = [],
    warnings: string[] = [];
  const apps = [...files]
    .filter(
      ([f, t]) =>
        path.posix.basename(f) === "Cargo.toml" &&
        /^\s*tauri\s*=\s*(?:\{[^\n}]*\bversion\s*=\s*)?["'][~^=]?2(?:[."'])/m.test(
          t,
        ),
    )
    .flatMap(([file, text]) => {
      const dir =
          path.posix.dirname(file) === "." ? "" : path.posix.dirname(file),
        config = path.posix.join(dir, "tauri.conf.json"),
        source = files.get(config);
      if (!source) return [];
      try {
        const value = JSON.parse(source);
        if (typeof value.identifier !== "string") return [];
      } catch {
        return [];
      }
      return [
        {
          dir,
          scope:
            path.posix.basename(dir) === "src-tauri"
              ? path.posix.dirname(dir).replace(/^\.$/, "")
              : dir,
          support: [
            location(file, text, 0, text.length, "tauri-cargo"),
            location(config, source, 0, source.length, "tauri-config"),
          ],
        },
      ];
    });
  if (!apps.length) return { edges, relations, warnings };
  const appForRust = (file: string) =>
    apps
      .filter((a) => under(file, a.dir))
      .sort((a, b) => b.dir.length - a.dir.length)[0];
  const appForTS = (file: string) => {
    const matches = apps
      .filter((a) => under(file, a.scope))
      .sort((a, b) => b.scope.length - a.scope.length);
    return matches.length > 1 && matches[0].scope === matches[1].scope
      ? undefined
      : matches[0];
  };
  const targets = new Map<
    string,
    {
      command: ContractFact;
      registration: ContractFact;
      app: (typeof apps)[number];
    }[]
  >();
  for (const app of apps) {
    const resolveModule = (file: string, parts: string[]) => {
      let current = file,
        scope: string[] = [],
        support: EvidenceLocation[] = [];
      for (const name of parts) {
        const matches = (facts.get(current)?.contracts ?? []).filter(
          (c) =>
            c.kind === "module" &&
            c.name === name &&
            JSON.stringify(c.scope ?? []) === JSON.stringify(scope),
        );
        if (matches.length !== 1) return;
        const mod = matches[0];
        support.push(mod.location, ...mod.support);
        if (mod.inline) {
          scope.push(name);
          continue;
        }
        const dir = path.posix.dirname(current),
          base = ["lib.rs", "main.rs", "mod.rs"].includes(
            path.posix.basename(current),
          )
            ? dir
            : current.slice(0, -3);
        const candidates = [
          path.posix.join(base, ...scope, name + ".rs"),
          path.posix.join(base, ...scope, name, "mod.rs"),
        ].filter((f) => facts.has(f));
        if (candidates.length !== 1) return;
        current = candidates[0];
        scope = [];
      }
      return { file: current, scope, support };
    };
    for (const [file, f] of facts) {
      if (appForRust(file) !== app) continue;
      for (const registration of (f.contracts ?? []).filter(
        (c) => c.kind === "registration",
      )) {
        const name = registration.name.replace(/^crate::/, "");
        // Registration paths are interpreted from the crate root only; nested-module aliases are not guessed.
        if (
          !["lib.rs", "main.rs"].includes(path.posix.basename(file)) ||
          path.posix.dirname(file) !== path.posix.join(app.dir, "src")
        )
          continue;
        const parts = name.split("::"),
          functionName = parts.pop()!,
          module = resolveModule(file, parts);
        if (!module) continue;
        const matches = (facts.get(module.file)?.contracts ?? []).filter(
          (c) =>
            c.kind === "command" &&
            c.name === functionName &&
            JSON.stringify(c.scope ?? []) === JSON.stringify(module.scope),
        );
        if (matches.length !== 1) continue;
        const command = {
            ...matches[0],
            support: [...matches[0].support, ...module.support],
          },
          key = app.dir + "\0" + command.wireName;
        const prior = targets.get(key) ?? [];
        prior.push({ command, registration, app });
        targets.set(key, prior);
      }
    }
  }
  if (!targets.size) return { edges, relations, warnings };
  const sources = new Map(
    [...files]
      .filter(
        ([f, text]) =>
          typescriptExtension(f) && text.includes("@tauri-apps/api/core"),
      )
      .map(([file, text]) => [
        file,
        parse
          ? parse(file, text)
          : ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true),
      ]),
  );
  // Bind imported identifiers and parameters through the compiler, including shadowing.
  // The host is captured-source-only and never reads node_modules or executes project code.
  const root = "/__oma_contracts__",
    full = (f: string) => path.posix.join(root, f);
  const host: ts.CompilerHost = {
    getSourceFile: (f) => sources.get(path.posix.relative(root, f)),
    getDefaultLibFileName: () => "",
    writeFile: () => {},
    getCurrentDirectory: () => root,
    getDirectories: () => [],
    fileExists: (f) => sources.has(path.posix.relative(root, f)),
    readFile: (f) => files.get(path.posix.relative(root, f)),
    getCanonicalFileName: (f) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
  };
  const program = ts.createProgram(
      [...sources.keys()].map(full),
      { noLib: true, noResolve: true, allowJs: true },
      host,
    ),
    checker = program.getTypeChecker();
  const imports = new Map<ts.Symbol, EvidenceLocation>(),
    wrappers = new Map<
      ts.Symbol,
      { parameter: number; support: EvidenceLocation[] }
    >();
  const calls: { file: string; node: ts.CallExpression }[] = [];
  for (const [file, source] of sources) {
    const visit = (node: ts.Node) => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === "@tauri-apps/api/core"
      ) {
        const bindings = node.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings))
          for (const spec of bindings.elements)
            if (
              (spec.propertyName?.text ?? spec.name.text) === "invoke" &&
              !spec.isTypeOnly &&
              !node.importClause?.isTypeOnly
            ) {
              const symbol = checker.getSymbolAtLocation(spec.name);
              if (symbol)
                imports.set(
                  symbol,
                  location(
                    file,
                    files.get(file)!,
                    node.getStart(source),
                    node.end,
                    "tauri-import",
                  ),
                );
            }
      }
      if (ts.isCallExpression(node)) calls.push({ file, node });
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const literal = (node: ts.Expression | undefined): string | undefined =>
    node &&
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      ? node.text
      : undefined;
  for (const { file, node } of calls) {
    const imported = checker.getSymbolAtLocation(node.expression),
      proof = imported && imports.get(imported);
    if (!proof || !node.arguments[0] || !ts.isIdentifier(node.arguments[0]))
      continue;
    const parameter = checker
      .getSymbolAtLocation(node.arguments[0])
      ?.declarations?.find(ts.isParameter);
    if (!parameter || parameter.dotDotDotToken) continue;
    const owner = parameter.parent;
    if (!ts.isFunctionDeclaration(owner) || !owner.name || !owner.body)
      continue;
    const symbol = checker.getSymbolAtLocation(owner.name);
    if (!symbol) continue;
    // One bounded forwarding function; multiple invoke sites or a reassigned parameter are ambiguous.
    let count = 0,
      writes = false;
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        imports.has(checker.getSymbolAtLocation(n.expression)!)
      )
        count++;
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        n.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        checker.getSymbolAtLocation(n.left) ===
          checker.getSymbolAtLocation(parameter.name)
      )
        writes = true;
      ts.forEachChild(n, visit);
    };
    visit(owner.body);
    if (count !== 1 || writes) continue;
    wrappers.set(symbol, {
      parameter: owner.parameters.indexOf(parameter),
      support: [
        proof,
        location(
          file,
          files.get(file)!,
          owner.getStart(),
          owner.end,
          "tauri-wrapper",
        ),
      ],
    });
  }
  for (const { file, node } of calls) {
    const app = appForTS(file),
      symbol = checker.getSymbolAtLocation(node.expression);
    if (!app || !symbol) continue;
    const imported = imports.get(symbol),
      wrapper = wrappers.get(symbol);
    if (!imported && !wrapper) continue;
    const name = literal(node.arguments[wrapper?.parameter ?? 0]);
    if (!name) {
      warnings.push(
        "Dynamic Tauri command not linked: " +
          file +
          ":" +
          (node.getSourceFile().getLineAndCharacterOfPosition(node.getStart())
            .line +
            1),
      );
      continue;
    }
    const found = targets.get(app.dir + "\0" + name) ?? [];
    if (found.length !== 1) {
      warnings.push(
        "Unregistered or ambiguous Tauri command: " + file + ":" + name,
      );
      continue;
    }
    const { command, registration } = found[0],
      call = index.calls.find(
        (c) => c.file === file && c.startOffset === node.getStart(),
      );
    const from = nodes.find(
        (n) => n.sourceId === (call?.callerId ?? call?.containerId),
      ),
      to = nodes.find((n) => n.sourceId === command.symbolId);
    if (!from || !to) continue;
    const qualification = `Static Tauri v2 command binding; ${registration.condition}. Argument/return schemas and event-channel flow are not verified.`;
    const parts = [
      location(
        file,
        files.get(file)!,
        node.getStart(),
        node.end,
        "tauri-invoke",
      ),
      ...(wrapper?.support ?? [imported!]),
      command.location,
      ...command.support,
      registration.location,
      ...registration.support,
      ...app.support,
    ];
    const unique = [...new Map(parts.map((p) => [p.id, p])).values()],
      id = "relation:" + hash(JSON.stringify(["tauri-v1", name, unique]));
    relations.push({
      id,
      producer: "tauri-v2:1",
      parts: unique,
      qualification,
    });
    edges.push({
      from: from.id,
      to: to.id,
      kind: "ipc-invokes",
      evidenceId: id,
      qualification,
      confidence: "extracted",
    });
  }
  return { edges, relations, warnings: [...new Set(warnings)] };
}
