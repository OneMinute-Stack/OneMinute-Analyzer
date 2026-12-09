import ts from "typescript";
import { syntaxKey, type SourceParser } from "./project-engine/parse-cache.js";
import type { Analysis } from "./types.js";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { SourceSnapshot } from "./source-snapshot.js";
import { analyzeSnapshot, analyzeProject } from "./analyzer.js";
import type {
  EvidenceIndex,
  EvidenceItem,
  EvidenceLocation,
  EvidenceResult,
  SymbolEvidence,
  SymbolKind,
} from "./evidence-types.js";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const idFor = (...parts: string[]) => `evidence:${hash(JSON.stringify(parts))}`;
type Declaration =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.ClassDeclaration
  | ts.ClassExpression
  | ts.MethodDeclaration
  | ts.MethodSignature
  | ts.ConstructorDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration
  | ts.InterfaceDeclaration
  | ts.TypeAliasDeclaration
  | ts.VariableDeclaration
  | ts.PropertyDeclaration
  | ts.PropertySignature;
function symbolKind(node: ts.Node, extended = false): SymbolKind | undefined {
  if (extended) {
    if (ts.isInterfaceDeclaration(node)) return "interface";
    if (ts.isTypeAliasDeclaration(node)) return "type-alias";
    if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node))
      return "property";
    if (
      ts.isVariableDeclaration(node) &&
      ts.isVariableDeclarationList(node.parent) &&
      ts.isVariableStatement(node.parent.parent) &&
      ts
        .getModifiers(node.parent.parent)
        ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    )
      return "variable";
  }
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node)
  )
    return "function";
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) return "class";
  if (ts.isMethodDeclaration(node) || ts.isMethodSignature(node))
    return "method";
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (ts.isGetAccessorDeclaration(node)) return "getter";
  if (ts.isSetAccessorDeclaration(node)) return "setter";
}
function declarationName(node: Declaration, source: ts.SourceFile): string {
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if ("name" in node && node.name) return node.name.getText(source);
  const parent = node.parent;
  if (
    (ts.isVariableDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertyAssignment(parent)) &&
    parent.initializer === node
  )
    return parent.name.getText(source);
  if (
    ts.isBinaryExpression(parent) &&
    parent.right === node &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
  )
    return parent.left.getText(source);
  if (
    ts.isExportAssignment(parent) ||
    (ts.canHaveModifiers(node) &&
      ts
        .getModifiers(node)
        ?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword))
  )
    return "default";
  return "<anonymous>";
}
function header(node: Declaration, source: ts.SourceFile): string {
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
    const brace = node
      .getChildren(source)
      .find((c) => c.kind === ts.SyntaxKind.OpenBraceToken);
    return source.text
      .slice(node.getStart(source), brace?.getStart(source) ?? node.end)
      .trim();
  }
  const body = "body" in node ? node.body : undefined;
  return source.text
    .slice(node.getStart(source), body?.getStart(source) ?? node.end)
    .trim()
    .replace(/=>\s*$/, "")
    .trim();
}
function unwrapped(node: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
  )
    node = node.expression;
  return node;
}
function isDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (
    "name" in parent &&
    parent.name === node &&
    !ts.isPropertyAccessExpression(parent) &&
    !ts.isShorthandPropertyAssignment(parent)
  )
    return true;
  return (
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isLabeledStatement(parent) ||
    ts.isBreakStatement(parent) ||
    ts.isContinueStatement(parent)
  );
}
/** Build an opt-in local snapshot without changing structural analysis or executing project code. */
export async function buildEvidenceIndex(
  directory: string,
  options?: { analysis?: Analysis; parse?: SourceParser },
): Promise<EvidenceResult> {
  return buildEvidenceInput(directory, undefined, options);
}
export async function buildSnapshotEvidence(
  input: SourceSnapshot,
): Promise<EvidenceResult> {
  return buildEvidenceInput(input.root, input);
}
async function buildEvidenceInput(
  directory: string,
  input?: SourceSnapshot,
  options?: { analysis?: Analysis; parse?: SourceParser },
): Promise<EvidenceResult> {
  const root = input?.root ?? (await fs.realpath(directory));
  const analysis = options?.analysis ?? (input
    ? await analyzeSnapshot(input)
    : await analyzeProject(root, options?.parse));
  const index: EvidenceIndex = {
    version: 1,
    files: [],
    symbols: [],
    references: [],
    calls: [],
    warnings: [...analysis.warnings],
  };
  const snapshots = new Map<string, string>(),
    relative = new Map<string, string>();
  for (const file of analysis.files) {
    const full = path.resolve(root, file.id);
    try {
      if (input) {
        const text = input.read(full);
        if (text === undefined) throw Error("Missing historical source");
        snapshots.set(full, text);
        relative.set(full, file.id);
        continue;
      }
      const real = await fs.realpath(full);
      if (real !== full || !real.startsWith(root + path.sep))
        throw Error("Source boundary changed");
      const stat = await fs.stat(full);
      if (stat.size > 2_000_000) throw Error("Source exceeds 2 MB");
      snapshots.set(full, await fs.readFile(full, "utf8"));
      relative.set(full, file.id);
    } catch {
      index.warnings.push(`Evidence source unavailable: ${file.id}`);
    }
  }
  const compilerOptions: ts.CompilerOptions = {
    allowJs: true,
    checkJs: true,
    noLib: true,
    noEmit: true,
    target: ts.ScriptTarget.Latest,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
  };
  const sources = new Map(
    [...snapshots].map(([full, text]) => [
      full,
      input
        ? input.parse(full, text)
        : options?.parse ? options.parse(full, text) : ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true),
    ]),
  );
  const importTargets = new Map(
    analysis.files.map((f) => [
      path.resolve(root, f.id),
      new Map(
        f.imports
          .filter((i) => i.kind === "local" && i.target)
          .map((i) => [i.specifier, path.resolve(root, i.target!)]),
      ),
    ]),
  );
  const directories = new Set<string>([root]);
  for (const full of sources.keys()) {
    let dir = path.dirname(full);
    while (dir.startsWith(root)) {
      directories.add(dir);
      if (dir === root) break;
      dir = path.dirname(dir);
    }
  }
  const extension = (filename: string): ts.Extension =>
    filename.endsWith(".d.ts")
      ? ts.Extension.Dts
      : filename.endsWith(".tsx")
        ? ts.Extension.Tsx
        : filename.endsWith(".jsx")
          ? ts.Extension.Jsx
          : filename.endsWith(".mts")
            ? ts.Extension.Mts
            : filename.endsWith(".cts")
              ? ts.Extension.Cts
              : filename.endsWith(".mjs")
                ? ts.Extension.Mjs
                : filename.endsWith(".cjs")
                  ? ts.Extension.Cjs
                  : filename.endsWith(".js")
                    ? ts.Extension.Js
                    : ts.Extension.Ts;
  const host: ts.CompilerHost = {
    getSourceFile: (filename) => sources.get(path.resolve(filename)),
    getDefaultLibFileName: () => "",
    writeFile: () => {},
    getCurrentDirectory: () => root,
    getDirectories: () => [],
    directoryExists: (dir) => directories.has(path.resolve(dir)),
    getCanonicalFileName: (f) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (filename) => snapshots.has(path.resolve(filename)),
    readFile: (filename) => snapshots.get(path.resolve(filename)),
    resolveModuleNames: (names, containingFile) =>
      names.map((name) => {
        const target = importTargets.get(containingFile)?.get(name);
        return target && sources.has(target)
          ? {
              resolvedFileName: target,
              extension: extension(target),
              isExternalLibraryImport: false,
            }
          : undefined;
      }),
  };
  const program = ts.createProgram([...sources.keys()], compilerOptions, host),
    checker = program.getTypeChecker();
  for (const diagnostic of program.getSyntacticDiagnostics())
    index.warnings.push(
      `Evidence syntax diagnostic: ${diagnostic.file ? relative.get(diagnostic.file.fileName) : "project"}${diagnostic.file && diagnostic.start !== undefined ? ":" + (diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1) : ""}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`,
    );
  const items = new Map<string, EvidenceItem>(),
    nodeIds = new Map<ts.Node, string>(),
    declarationNodes = new Map<string, Declaration>(),
    fileIds = new Map<string, string>(),
    ordinals = new Map<string, number>();
  const fileHashes = new Map(
    [...snapshots].map(([file, text]) => [file, hash(text)]),
  );
  function nextId(...parts: string[]) {
    const key = JSON.stringify(parts),
      ordinal = ordinals.get(key) ?? 0;
    ordinals.set(key, ordinal + 1);
    return idFor(...parts, String(ordinal));
  }
  function location(node: ts.Node, id: string): EvidenceLocation {
    const source = node.getSourceFile(),
      text = source.text;
    const start = ts.isSourceFile(node) ? 0 : node.getStart(source),
      end = node.end;
    return {
      id,
      file: relative.get(source.fileName)!,
      startOffset: start,
      endOffset: end,
      startLine: source.getLineAndCharacterOfPosition(start).line + 1,
      endLine:
        source.getLineAndCharacterOfPosition(Math.max(start, end - 1)).line + 1,
      contentHash: hash(text.slice(start, end)),
      fileHash: fileHashes.get(source.fileName)!,
    };
  }
  function register<T extends EvidenceItem>(item: T, list: T[]) {
    items.set(item.id, item);
    list.push(item);
    return item.id;
  }
  for (const source of sources.values()) {
    const fileId = idFor("file", relative.get(source.fileName)!);
    fileIds.set(source.fileName, fileId);
    register({ ...location(source, fileId), kind: "file" }, index.files);
    const factCache = options?.parse?.facts;
    type DeclarationFact = { symbol: SymbolEvidence; key: string };
    const declarationFacts: DeclarationFact[] = [];
    const cachedDeclarations = factCache?.get(source.fileName, "declarations-v1") as DeclarationFact[] | undefined;
    function declarations(node: ts.Node, parentId: string) {
      const kind = symbolKind(node, !!input);
      if (kind) {
        const declaration = node as Declaration,
          name = declarationName(declaration, source),
          id = nextId(parentId, kind, name);
        const hasBody =
          ts.isClassDeclaration(declaration) ||
          ts.isClassExpression(declaration)
            ? !source.isDeclarationFile &&
              !ts
                .getModifiers(declaration)
                ?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)
            : "body" in declaration && !!declaration.body;
        register(
          {
            ...location(node, id),
            kind,
            name,
            parentId,
            signature: header(declaration, source),
            hasBody,
          },
          index.symbols,
        );
        declarationFacts.push({ symbol: index.symbols[index.symbols.length - 1], key: syntaxKey(node) });
        nodeIds.set(node, id);
        declarationNodes.set(id, declaration);
        parentId = id;
      }
      ts.forEachChild(node, (child) => declarations(child, parentId));
    }
    if (cachedDeclarations && cachedDeclarations.every(f => factCache?.node(source.fileName, f.key))) {
      for (const fact of cachedDeclarations) {
        const node = factCache!.node(source.fileName, fact.key)! as Declaration;
        register({ ...fact.symbol }, index.symbols);
        nodeIds.set(node, fact.symbol.id);
        declarationNodes.set(fact.symbol.id, node);
      }
    } else {
      declarations(source, fileId);
      factCache?.set(source.fileName, "declarations-v1", declarationFacts);
    }
  }
  // Small, conservative CommonJS bridge: literal local require plus direct,
  // unconditional exports. Reassignments or conditional exports stay unresolved.
  const commonJS = new Map<string, Map<string, ts.Node>>();
  for (const source of sources.values()) {
    const exports = new Map<string, ts.Node>();
    let ambiguous = false,
      wholeAssignments = 0;
    function collect(node: ts.Node) {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        const left = node.left;
        const text = left.getText(source);
        const match = /^(?:exports|module\.exports)\.([A-Za-z_$][\w$]*)$/.exec(
          text,
        );
        if (text === "module.exports" || match) {
          let base: ts.Expression = left;
          while (ts.isPropertyAccessExpression(base)) base = base.expression;
          if (
            checker
              .getSymbolAtLocation(base)
              ?.declarations?.some(
                (d) =>
                  ts.isVariableDeclaration(d) ||
                  ts.isParameter(d) ||
                  ts.isImportClause(d) ||
                  ts.isFunctionDeclaration(d) ||
                  ts.isClassDeclaration(d),
              )
          )
            ambiguous = true; // A locally bound exports/module.
          if (
            !ts.isExpressionStatement(node.parent) ||
            node.parent.parent !== source
          )
            ambiguous = true;
          if (text === "module.exports") {
            wholeAssignments++;
            if (exports.size || wholeAssignments > 1) ambiguous = true;
            if (ts.isObjectLiteralExpression(node.right))
              for (const property of node.right.properties) {
                if (ts.isShorthandPropertyAssignment(property))
                  add(property.name.text, property.name);
                else if (
                  ts.isPropertyAssignment(property) &&
                  !ts.isComputedPropertyName(property.name)
                )
                  add(
                    property.name.getText(source).replace(/^['"]|['"]$/g, ""),
                    property.initializer,
                  );
                else if (
                  ts.isMethodDeclaration(property) &&
                  !ts.isComputedPropertyName(property.name)
                )
                  add(property.name.getText(source), property);
                else ambiguous = true;
              }
            else add("$default", node.right);
          } else if (match) {
            if (wholeAssignments) ambiguous = true;
            add(match[1], node.right);
          }
        }
      }
      ts.forEachChild(node, collect);
    }
    function add(name: string, node: ts.Node) {
      if (exports.has(name)) ambiguous = true;
      exports.set(name, node);
    }
    collect(source);
    if (!ambiguous && exports.size) commonJS.set(source.fileName, exports);
  }
  function requiredModule(
    expression: ts.Expression,
    seen = new Set<ts.Node>(),
  ): string | undefined {
    const node = unwrapped(expression);
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      !checker.getSymbolAtLocation(node.expression)?.declarations?.length &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      const target = importTargets
        .get(node.getSourceFile().fileName)
        ?.get(node.arguments[0].text);
      return target && commonJS.has(target) ? target : undefined;
    }
    if (ts.isIdentifier(node)) {
      const ds = checker.getSymbolAtLocation(node)?.declarations;
      if (ds?.length === 1) {
        const d = ds[0];
        if (
          ts.isVariableDeclaration(d) &&
          d.initializer &&
          ts.isVariableDeclarationList(d.parent) &&
          d.parent.flags & ts.NodeFlags.Const &&
          !seen.has(d)
        ) {
          seen.add(d);
          return requiredModule(d.initializer, seen);
        }
      }
    }
  }
  function commonTarget(
    module: string,
    name: string,
    seen: Set<ts.Node>,
  ): string | undefined {
    const value = commonJS.get(module)?.get(name);
    if (!value || seen.has(value)) return;
    const direct = nodeIds.get(value);
    if (direct) return direct;
    seen.add(value);
    return targetOfExpression(value as ts.Expression, seen);
  }
  function symbolAt(node: ts.Node): ts.Symbol | undefined {
    let symbol = ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias)
      symbol = checker.getAliasedSymbol(symbol);
    return symbol;
  }
  function targetOfSymbol(
    symbol: ts.Symbol | undefined,
    seen = new Set<ts.Node>(),
  ): string | undefined {
    if (!symbol) return;
    const declarations = symbol.declarations ?? [];
    const implementations = declarations.filter(
      (d) =>
        nodeIds.has(d) &&
        ("body" in d
          ? !!d.body
          : ts.isClassDeclaration(d) || ts.isClassExpression(d)),
    );
    const indexed = implementations.length
      ? implementations
      : declarations.filter((d) => nodeIds.has(d));
    if (indexed.length === 1) return nodeIds.get(indexed[0]);
    if (indexed.length > 1) return; // Ambiguous declarations, including overload-only sets.
    if (declarations.length !== 1) return;
    const decl = declarations[0];
    if (seen.has(decl)) return;
    seen.add(decl);
    if (ts.isBinaryExpression(decl) || ts.isPropertyAccessExpression(decl)) {
      return commonTarget(
        decl.getSourceFile().fileName,
        symbol.name === "export=" ? "$default" : symbol.name,
        seen,
      );
    }
    if (
      ts.isBindingElement(decl) &&
      !decl.initializer &&
      ts.isObjectBindingPattern(decl.parent) &&
      ts.isVariableDeclaration(decl.parent.parent)
    ) {
      const variable = decl.parent.parent;
      if (
        variable.initializer &&
        ts.isVariableDeclarationList(variable.parent) &&
        variable.parent.flags & ts.NodeFlags.Const
      ) {
        const module = requiredModule(variable.initializer),
          name = decl.propertyName ?? decl.name;
        if (module && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)))
          return commonTarget(module, name.text, seen);
      }
    }
    if (
      ts.isVariableDeclaration(decl) &&
      decl.initializer &&
      ts.isVariableDeclarationList(decl.parent) &&
      decl.parent.flags & ts.NodeFlags.Const
    )
      return targetOfExpression(decl.initializer, seen);
    if (
      (ts.isPropertyAssignment(decl) || ts.isPropertyDeclaration(decl)) &&
      decl.initializer
    )
      return targetOfExpression(decl.initializer, seen);
  }
  function targetOfExpression(
    expression: ts.Expression,
    seen = new Set<ts.Node>(),
  ): string | undefined {
    const node = unwrapped(expression);
    const direct = nodeIds.get(node);
    if (direct) return direct;
    const required = requiredModule(node);
    if (required && ts.isCallExpression(node))
      return commonTarget(required, "$default", seen);
    if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    ) {
      const module = requiredModule(node.expression);
      const name = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : node.argumentExpression &&
            ts.isStringLiteralLike(node.argumentExpression)
          ? node.argumentExpression.text
          : undefined;
      if (module && name) return commonTarget(module, name, seen);
    }

    if (ts.isIdentifier(node)) {
      const symbol = symbolAt(node);
      const declarations = symbol?.declarations ?? [];
      if (
        input &&
        declarations.length === 1 &&
        ts.isVariableDeclaration(declarations[0]) &&
        declarations[0].initializer &&
        ts.isVariableDeclarationList(declarations[0].parent) &&
        declarations[0].parent.flags & ts.NodeFlags.Const &&
        !seen.has(declarations[0])
      ) {
        seen.add(declarations[0]);
        return targetOfExpression(declarations[0].initializer, seen);
      }
      return targetOfSymbol(symbol, seen);
    }
    if (ts.isPropertyAccessExpression(node) && fixedReceiver(node.expression))
      return targetOfSymbol(symbolAt(node.name), seen);
    if (
      ts.isElementAccessExpression(node) &&
      node.argumentExpression &&
      fixedReceiver(node.expression) &&
      ts.isStringLiteralLike(node.argumentExpression)
    )
      return targetOfSymbol(
        checker.getPropertyOfType(
          checker.getTypeAtLocation(node.expression),
          node.argumentExpression.text,
        ),
        seen,
      );
  }
  function fixedReceiver(
    expression: ts.Expression,
    seen = new Set<ts.Node>(),
  ): boolean {
    const node = unwrapped(expression);
    if (requiredModule(node)) return true;
    if (ts.isNewExpression(node)) return !!targetOfExpression(node.expression);
    if (!ts.isIdentifier(node)) return false;
    const symbol = symbolAt(node);
    const ds = symbol?.declarations ?? [];
    if (ds.some((d) => ts.isSourceFile(d))) return true; // Namespace import.
    if (ds.length !== 1) return false;
    const decl = ds[0];
    if (ts.isClassDeclaration(decl) || ts.isClassExpression(decl)) return true;
    if (
      ts.isVariableDeclaration(decl) &&
      decl.initializer &&
      ts.isVariableDeclarationList(decl.parent) &&
      decl.parent.flags & ts.NodeFlags.Const &&
      !seen.has(decl)
    ) {
      seen.add(decl);
      const init = unwrapped(decl.initializer);
      return ts.isObjectLiteralExpression(init) || fixedReceiver(init, seen);
    }
    return false;
  }
  for (const source of sources.values()) {
    const factCache = options?.parse?.facts;
    type UseFact = { key: string; containerId: string; callerId: string | null };
    const useFacts: UseFact[] = [];
    const cachedUses = factCache?.get(source.fileName, "use-sites-v1") as UseFact[] | undefined;
    function uses(node: ts.Node, containerId: string, callerId: string | null) {
      // Decorators and computed names execute outside the declared method body.
      if (ts.isDecorator(node) || ts.isComputedPropertyName(node))
        callerId = null;
      const ownId = nodeIds.get(node);
      if (ownId) {
        containerId = ownId;
        callerId = symbolKind(node) === "class" ? null : ownId;
      }
      if ((ts.isIdentifier(node) && !isDeclarationName(node)) || ts.isCallExpression(node) || ts.isNewExpression(node)) {
        useFacts.push({ key: syntaxKey(node), containerId, callerId });
        resolveUse(node, containerId, callerId);
      }
      ts.forEachChild(node, (child) => uses(child, containerId, callerId));
    }
    function resolveUse(node: ts.Node, containerId: string, callerId: string | null) {
      if (ts.isIdentifier(node) && !isDeclarationName(node)) {
        const targetId =
          targetOfSymbol(symbolAt(node)) ??
          (ts.isPropertyAccessExpression(node.parent) &&
          node.parent.name === node
            ? targetOfExpression(node.parent)
            : undefined);
        const id = nextId(containerId, "reference", node.text);
        register(
          {
            ...location(node, id),
            kind: "reference",
            name: node.text,
            containerId,
            resolution: targetId ? "resolved" : "unresolved",
            ...(targetId
              ? { targetId }
              : { reason: "No unique indexed declaration" }),
          },
          index.references,
        );
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const expression = unwrapped(node.expression),
          kind = ts.isNewExpression(node) ? "construct" : "call";
        let targetId = targetOfExpression(expression),
          reason: string | undefined;
        if (
          (ts.isCallExpression(node) && node.questionDotToken) ||
          ((ts.isPropertyAccessExpression(expression) ||
            ts.isElementAccessExpression(expression)) &&
            expression.questionDotToken)
        ) {
          targetId = undefined;
          reason = "Optional call or access may not execute";
        } else if (
          (ts.isPropertyAccessExpression(expression) ||
            ts.isElementAccessExpression(expression)) &&
          !fixedReceiver(expression.expression)
        ) {
          targetId = undefined;
          reason = "Dynamic receiver; runtime dispatch is not established";
        } else if (
          ts.isElementAccessExpression(expression) &&
          !ts.isStringLiteralLike(expression.argumentExpression)
        ) {
          targetId = undefined;
          reason = "Computed callee";
        }
        if (targetId) {
          const target = items.get(targetId) as SymbolEvidence;
          const declaration = declarationNodes.get(targetId)!;
          if (
            kind === "construct" &&
            !(
              ts.isClassDeclaration(declaration) ||
              ts.isClassExpression(declaration) ||
              ts.isFunctionDeclaration(declaration) ||
              ts.isFunctionExpression(declaration)
            )
          ) {
            targetId = undefined;
            reason = "Indexed callee is not a constructable declaration";
          } else if (kind === "construct" && target.kind === "class") {
            const constructors = index.symbols.filter(
              (s) =>
                s.parentId === target.id &&
                s.kind === "constructor" &&
                s.hasBody,
            );
            if (constructors.length === 1) targetId = constructors[0].id;
          } else if (
            kind === "call" &&
            (target.kind === "class" ||
              target.kind === "getter" ||
              target.kind === "setter")
          ) {
            targetId = undefined;
            reason = "Callee is not a directly indexed function implementation";
          }
          if (targetId && !(items.get(targetId) as SymbolEvidence).hasBody) {
            targetId = undefined;
            reason = "Declaration has no indexed implementation";
          }
        }
        const callee = node.expression.getText(source),
          id = nextId(containerId, kind, node.getText(source));
        register(
          {
            ...location(node, id),
            kind,
            callee,
            containerId,
            callerId,
            relationship:
              kind === "construct" ? "static-construction" : "static-call",
            resolution: targetId ? "resolved" : "unresolved",
            ...(targetId
              ? { targetId }
              : {
                  reason:
                    reason ?? "No unique statically resolvable indexed callee",
                }),
          },
          index.calls,
        );
      }
    }
    if (cachedUses && cachedUses.every(f => factCache?.node(source.fileName, f.key))) {
      for (const fact of cachedUses) resolveUse(factCache!.node(source.fileName, fact.key)!, fact.containerId, fact.callerId);
    } else {
      uses(source, fileIds.get(source.fileName)!, null);
      factCache?.set(source.fileName, "use-sites-v1", useFacts);
    }
  }
  return {
    index,
    getExcerpt: excerptLookup(
      [...items.values()],
      new Map(
        [...snapshots].map(([full, text]) => [relative.get(full)!, text]),
      ),
    ),
  };
}
/** Separate closure avoids retaining ASTs/type-checker state or duplicate excerpts. */
function excerptLookup(
  items: EvidenceItem[],
  snapshots: Map<string, string>,
): (id: string) => string {
  const ranges = new Map(
    items.map((item) => [
      item.id,
      { file: item.file, start: item.startOffset, end: item.endOffset },
    ]),
  );
  return (id) => {
    const range = ranges.get(id);
    if (!range) throw new Error("Unknown evidence ID");
    return snapshots.get(range.file)!.slice(range.start, range.end);
  };
}
