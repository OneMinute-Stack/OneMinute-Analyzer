import ts from "typescript";
import type { SourceParser } from "../project-engine/parse-cache.js";
import { createHash } from "node:crypto";
import { analyzeProject } from "../analyzer.js";
import { buildEvidenceIndex } from "../evidence.js";
import { buildProjectBrief } from "../project-brief.js";
import type { EvidenceItem } from "../evidence-types.js";

export interface NavigationNode {
  id: string;
  file: string;
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  sourceId: string;
  packageId: string | null;
}
export interface NavigationEdge {
  from: string;
  to: string;
  kind: string;
  evidenceId: string;
  qualification: string;
}
export interface Inspection {
  kind: "implementation" | "documentation";
  qualification: string;
  id: string;
  node: string;
  file: string;
  startLine: number;
  endLine: number;
  fileHash: string;
  contentHash: string;
  text: string;
  complete: boolean;
  nextLine: number | null;
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const excluded = (s: string) =>
  /(?:^|\/)(?:__tests__|tests?|fixtures|examples)(?:\/)|\.(?:spec|test)\./.test(
    s,
  );

/** Experimental, read-only navigation over captured source. Never executes project code. */
export async function buildNavigator(root: string, parse?: SourceParser) {
  const analysis = await analyzeProject(root, parse),
    evidence = await buildEvidenceIndex(root, { analysis, parse });
  const brief = await buildProjectBrief(root, { analysis, evidence });
  const nodes: NavigationNode[] = [],
    edges: NavigationEdge[] = [],
    entries: { node: string; kind: string; basis: string }[] = [],
    warnings = [...evidence.index.warnings];
  const all = new Map<string, EvidenceItem>(
    [
      ...evidence.index.files,
      ...evidence.index.symbols,
      ...evidence.index.calls,
      ...evidence.index.references,
    ].map((e) => [e.id, e]),
  );
  const bySource = new Map<string, NavigationNode>(),
    fileNodes = new Map<string, NavigationNode>();
  for (const e of [...evidence.index.files, ...evidence.index.symbols]) {
    const n: NavigationNode = {
      id: `n${nodes.length}`,
      file: e.file,
      name: e.kind === "file" ? e.file : e.name,
      kind: e.kind,
      startLine: e.startLine,
      endLine: e.endLine,
      sourceId: e.id,
      packageId: analysis.files.find((f) => f.id === e.file)?.packageId ?? null,
    };
    nodes.push(n);
    bySource.set(e.id, n);
    if (e.kind === "file") fileNodes.set(e.file, n);
  }
  const documents = new Map(
    brief.evidence
      .filter((e) => e.kind === "documentation-claim" && !e.boilerplate)
      .map((e) => [e.id, e]),
  );
  for (const d of documents.values()) {
    const n: NavigationNode = {
      id: `n${nodes.length}`,
      file: d.file,
      name: `documentation:${d.startLine}`,
      kind: "documentation",
      startLine: d.startLine,
      endLine: d.endLine,
      sourceId: d.id,
      packageId: d.packageId,
    };
    nodes.push(n);
  }
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const add = (
    from: NavigationNode | undefined,
    to: NavigationNode | undefined,
    kind: string,
    evidenceId: string,
    qualification = "Static source relationship, not proof of runtime execution",
  ) => {
    if (
      from &&
      to &&
      !edges.some(
        (e) =>
          e.from === from.id &&
          e.to === to.id &&
          e.kind === kind &&
          e.evidenceId === evidenceId,
      )
    )
      edges.push({ from: from.id, to: to.id, kind, evidenceId, qualification });
  };
  for (const s of evidence.index.symbols)
    add(bySource.get(s.parentId), bySource.get(s.id), "contains", s.id);
  for (const f of analysis.files)
    for (const i of f.imports)
      if (i.target)
        add(
          fileNodes.get(f.id),
          fileNodes.get(i.target),
          "imports",
          fileNodes.get(f.id)!.sourceId,
        );
  for (const c of evidence.index.calls)
    if (c.targetId)
      add(
        bySource.get(c.callerId ?? c.containerId),
        bySource.get(c.targetId),
        c.relationship,
        c.id,
      );
  const syntax = new Map<string, ts.SourceFile>();
  const resolve = (expr: ts.Node): NavigationNode | undefined => {
    const file = expr.getSourceFile(),
      path = Array.from(syntax).find(([, s]) => s === file)?.[0];
    if (!path) return;
    const ref = evidence.index.references.find(
      (r) =>
        r.file === path && r.startOffset === expr.getStart(file) && r.targetId,
    );
    if (ref?.targetId) return bySource.get(ref.targetId);
    const symbol = evidence.index.symbols.find(
      (s) => s.file === path && s.startOffset === expr.getStart(file),
    );
    return symbol ? bySource.get(symbol.id) : undefined;
  };
  const classes = new Map<string, ts.ClassDeclaration>();
  const registrations = new Map<
    string,
    {
      controllers: NavigationNode[];
      providers: NavigationNode[];
      ambiguous: boolean;
    }
  >();
  for (const f of evidence.index.files) {
    const text = evidence.getExcerpt(f.id);
    if (hash(text) !== f.contentHash) throw Error("Snapshot hash mismatch");
    const sf = parse ? parse(f.file, text) : ts.createSourceFile(f.file, text, ts.ScriptTarget.Latest, true);
    syntax.set(f.file, sf);
  }
  // Framework decorators must originate from @nestjs/common, not similarly named local functions.
  const nestNames = (sf: ts.SourceFile) => {
    const names = new Map<string, string>();
    for (const s of sf.statements)
      if (
        ts.isImportDeclaration(s) &&
        ts.isStringLiteral(s.moduleSpecifier) &&
        s.moduleSpecifier.text === "@nestjs/common"
      ) {
        const b = s.importClause?.namedBindings;
        if (b && ts.isNamedImports(b))
          for (const e of b.elements)
            names.set(e.name.text, e.propertyName?.text ?? e.name.text);
      }
    return names;
  };
  for (const [file, sf] of syntax) {
    const names = nestNames(sf);
    const visit = (n: ts.Node) => {
      if (ts.isClassDeclaration(n)) {
        const own = resolve(n);
        if (own) {
          classes.set(own.id, n);
          for (const d of ts.getDecorators(n) ?? []) {
            const x = d.expression;
            if (!ts.isCallExpression(x) || !ts.isIdentifier(x.expression))
              continue;
            const dec = names.get(x.expression.text);
            if (
              dec === "Module" &&
              x.arguments[0] &&
              ts.isObjectLiteralExpression(x.arguments[0])
            ) {
              const registration = {
                controllers: [] as NavigationNode[],
                providers: [] as NavigationNode[],
                ambiguous: false,
              };
              for (const p of x.arguments[0].properties) {
                if (!ts.isPropertyAssignment(p)) {
                  registration.ambiguous = true;
                  continue;
                }
                const key = p.name.getText(sf).replace(/['"]/g, "");
                if (
                  !["imports", "controllers", "providers", "exports"].includes(
                    key,
                  )
                )
                  continue;
                if (!ts.isArrayLiteralExpression(p.initializer)) {
                  registration.ambiguous = true;
                  continue;
                }
                for (const value of p.initializer.elements) {
                  const target = resolve(value);
                  if (target) {
                    add(own, target, `registers-${key}`, own.sourceId);
                    if (key === "controllers" || key === "providers")
                      registration[key].push(target);
                  } else {
                    registration.ambiguous = true;
                    warnings.push(
                      `Unresolved ${key} registration: ${file}:${own.startLine}`,
                    );
                  }
                }
              }
              registrations.set(own.id, registration);
            }
            if (dec === "Controller")
              for (const member of n.members)
                if (ts.isMethodDeclaration(member))
                  for (const md of ts.getDecorators(member) ?? []) {
                    const call = md.expression;
                    if (
                      ts.isCallExpression(call) &&
                      ts.isIdentifier(call.expression) &&
                      [
                        "Get",
                        "Post",
                        "Put",
                        "Patch",
                        "Delete",
                        "All",
                        "Options",
                        "Head",
                      ].includes(names.get(call.expression.text) ?? "")
                    ) {
                      const target = resolve(member);
                      if (target)
                        entries.push({
                          node: target.id,
                          kind: "http-handler",
                          basis: `Nest ${names.get(call.expression.text)} decorator; mounting/prefix/guards require inspection`,
                        });
                    }
                  }
          }
        }
      }
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "create" &&
        ts.isIdentifier(n.expression.expression)
      ) {
        const factory = n.expression.expression.text;
        const imported = sf.statements.some(
          (s) =>
            ts.isImportDeclaration(s) &&
            ts.isStringLiteral(s.moduleSpecifier) &&
            s.moduleSpecifier.text === "@nestjs/core" &&
            s.importClause?.namedBindings &&
            ts.isNamedImports(s.importClause.namedBindings) &&
            s.importClause.namedBindings.elements.some(
              (e) =>
                e.name.text === factory &&
                (e.propertyName?.text ?? e.name.text) === "NestFactory",
            ),
        );
        if (imported && n.arguments[0]) {
          const target = resolve(n.arguments[0]),
            c = evidence.index.calls.find(
              (c) => c.file === file && c.startOffset === n.getStart(),
            ),
            f =
              (c?.callerId ? bySource.get(c.callerId) : undefined) ??
              fileNodes.get(file)!;
          entries.push({
            node: f.id,
            kind: "bootstrap",
            basis: "NestFactory.create argument",
          });
          add(f, target, "bootstraps", f.sourceId);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    const pkg = analysis.packages.find(
      (p) => p.id === fileNodes.get(file)?.packageId,
    );
    if (
      pkg?.framework === "Next.js" &&
      /(?:^|\/)(?:app\/.*\/(?:page|route)|app\/(?:page|route)|pages\/.+)\.[jt]sx?$/.test(
        file,
      ) &&
      !excluded(file)
    )
      entries.push({
        node: fileNodes.get(file)!.id,
        kind: "file-route",
        basis:
          "Next.js package and file-routing convention; deployment not verified",
      });
  }
  // Narrow DI navigation: directly registered same-module class providers only. Never resolves factories/tokens/overrides.
  for (const reg of registrations.values())
    if (!reg.ambiguous)
      for (const owner of [...reg.controllers, ...reg.providers]) {
        const cls = classes.get(owner.id);
        if (!cls) continue;
        const ctor = cls.members.find(ts.isConstructorDeclaration);
        if (!ctor) continue;
        const bindings = new Map<string, NavigationNode>();
        for (const p of ctor.parameters)
          if (
            ts.isIdentifier(p.name) &&
            !!p.modifiers?.some((m) =>
              [
                ts.SyntaxKind.PublicKeyword,
                ts.SyntaxKind.PrivateKeyword,
                ts.SyntaxKind.ProtectedKeyword,
                ts.SyntaxKind.ReadonlyKeyword,
              ].includes(m.kind),
            ) &&
            p.type &&
            ts.isTypeReferenceNode(p.type) &&
            !ts.getDecorators(p)?.length
          ) {
            const target = resolve(p.type.typeName);
            if (
              target &&
              reg.providers.filter((s) => s.id === target.id).length === 1
            )
              bindings.set(p.name.text, target);
          }
        const visit = (n: ts.Node) => {
          if (
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            !n.questionDotToken &&
            !n.expression.questionDotToken
          ) {
            const receiver = n.expression.expression;
            if (
              ts.isPropertyAccessExpression(receiver) &&
              receiver.expression.kind === ts.SyntaxKind.ThisKeyword
            ) {
              const target = bindings.get(receiver.name.text),
                method =
                  target &&
                  evidence.index.symbols.find(
                    (s) =>
                      s.parentId === target.sourceId &&
                      s.name === n.expression.getLastToken()?.getText() &&
                      s.kind === "method",
                  );
              const caller = evidence.index.calls.find(
                (c) =>
                  c.file === owner.file &&
                  c.startOffset === n.getStart() &&
                  c.callerId,
              );
              if (method && caller)
                add(
                  bySource.get(caller.callerId!),
                  bySource.get(method.id),
                  "di-method-reference",
                  caller.id,
                  "Candidate under direct same-module Nest class binding; runtime overrides/reassignment are not established",
                );
            }
          }
          ts.forEachChild(n, visit);
        };
        visit(cls);
      }
  // Narrow construction navigation: a readonly field assigned once by a direct constructor statement.
  // This is a declared source binding, not proof against runtime monkey-patching.
  for (const [ownerId, cls] of classes) {
    const owner = nodeById.get(ownerId)!;
    const fields = new Map<string, NavigationNode>();
    const ctor = cls.members.find(ts.isConstructorDeclaration);
    for (const statement of ctor?.body?.statements ?? []) {
      if (
        !ts.isExpressionStatement(statement) ||
        !ts.isBinaryExpression(statement.expression)
      )
        continue;
      const assignment = statement.expression,
        left = assignment.left;
      if (
        assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
        !ts.isPropertyAccessExpression(left) ||
        left.expression.kind !== ts.SyntaxKind.ThisKeyword ||
        !ts.isNewExpression(assignment.right)
      )
        continue;
      const property = cls.members.find(
        (m) =>
          ts.isPropertyDeclaration(m) &&
          m.name.getText() === left.name.text &&
          m.modifiers?.some((x) => x.kind === ts.SyntaxKind.ReadonlyKeyword),
      );
      const resolved = resolve(assignment.right.expression);
      // Explicit constructors resolve to their constructor symbol in the existing index.
      const target =
        resolved?.kind === "constructor"
          ? bySource.get(
              evidence.index.symbols.find((s) => s.id === resolved.sourceId)!
                .parentId,
            )
          : resolved;
      if (property && target) fields.set(left.name.text, target);
    }
    const writes = new Map<string, number>();
    const countWrites = (n: ts.Node) => {
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        n.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        ts.isPropertyAccessExpression(n.left) &&
        n.left.expression.kind === ts.SyntaxKind.ThisKeyword
      )
        writes.set(n.left.name.text, (writes.get(n.left.name.text) ?? 0) + 1);
      ts.forEachChild(n, countWrites);
    };
    countWrites(cls);
    for (const field of fields.keys())
      if (writes.get(field) !== 1) fields.delete(field);
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        !n.questionDotToken &&
        !n.expression.questionDotToken
      ) {
        const receiver = n.expression.expression;
        const direct = receiver.kind === ts.SyntaxKind.ThisKeyword;
        const target = direct
          ? owner
          : ts.isPropertyAccessExpression(receiver) &&
              receiver.expression.kind === ts.SyntaxKind.ThisKeyword
            ? fields.get(receiver.name.text)
            : undefined;
        const method =
          target &&
          evidence.index.symbols.find(
            (s) =>
              s.parentId === target.sourceId &&
              s.name === n.expression.getLastToken()?.getText() &&
              s.kind === "method" &&
              s.hasBody,
          );
        const caller = evidence.index.calls.find(
          (c) =>
            c.file === owner.file &&
            c.startOffset === n.getStart() &&
            c.callerId,
        );
        if (method && caller)
          add(
            bySource.get(caller.callerId!),
            bySource.get(method.id),
            direct
              ? "declared-method-reference"
              : "constructed-method-reference",
            caller.id,
            "Declared class/readonly constructor binding; dynamic overrides are not established",
          );
      }
      ts.forEachChild(n, visit);
    };
    visit(cls);
  }
  // Public source exports are navigable entry candidates, not proof of an executable application.
  for (const pkg of analysis.packages)
    if (!entries.some((e) => nodeById.get(e.node)?.packageId === pkg.id)) {
      const candidates = analysis.files.filter(
        (f) => f.packageId === pkg.id && !excluded(f.id) && f.exports.length,
      );
      const f =
        candidates.find((f) =>
          /(?:^|\/)(?:index|main|cli)\.[cm]?[jt]sx?$/.test(f.id),
        ) ?? candidates[0];
      if (f && fileNodes.has(f.id))
        entries.push({
          node: fileNodes.get(f.id)!.id,
          kind: "public-source-candidate",
          basis: "Source exports; manifest/runtime entry not verified",
        });
    }
  const inspected = new Map<string, Inspection>();
  const inspect = (
    id: string,
    startLine?: number,
    maxChars = 5000,
  ): Inspection => {
    const continuation = /^(n\d+)@(\d+)$/.exec(id);
    if (continuation) {
      id = continuation[1];
      startLine = Number(continuation[2]);
    }
    const n = nodeById.get(id) ?? fileNodes.get(id);
    if (!n) throw Error("Unknown navigation ID");
    if (!Number.isInteger(maxChars) || maxChars < 100 || maxChars > 100000)
      throw Error("Invalid inspection bound");
    const doc = documents.get(n.sourceId),
      f = doc ?? evidence.index.files.find((f) => f.file === n.file)!;
    const lines = doc
        ? [...Array(doc.startLine - 1).fill(""), ...doc.excerpt.split("\n")]
        : evidence.getExcerpt(f.id).split("\n"),
      start = startLine ?? n.startLine;
    if (!Number.isInteger(start) || start < n.startLine || start > n.endLine)
      throw Error("Range outside node");
    let end = start - 1,
      text = "";
    while (end < n.endLine) {
      const next = lines[end] ?? "";
      if (text.length + next.length + 1 > maxChars) break;
      text += (end >= start ? "\n" : "") + next;
      end++;
    }
    if (end < start) throw Error("Source line exceeds inspection budget");
    const idRange = `r${hash(`${n.file}:${start}:${end}:${f.fileHash}`).slice(0, 12)}`;
    const result: Inspection = {
      kind: doc ? "documentation" : "implementation",
      qualification: doc
        ? doc.signals.includes("design-or-planning-document")
          ? "Planning/documentation claim, not verified implementation"
          : "Documentation claim, not verified implementation"
        : "Source excerpt, not proof of runtime behavior",
      id: idRange,
      node: n.id,
      file: n.file,
      startLine: start,
      endLine: end,
      fileHash: f.fileHash,
      contentHash: hash(text),
      text,
      complete: start === n.startLine && end === n.endLine,
      nextLine: end < n.endLine ? end + 1 : null,
    };
    inspected.set(idRange, result);
    return result;
  };
  const neighbors = (id: string) => {
    if (!nodeById.has(id)) throw Error("Unknown navigation ID");
    return edges
      .filter((e) => e.from === id || e.to === id)
      .map((e) => ({
        ...e,
        node: nodeById.get(e.from === id ? e.to : e.from)!,
      }));
  };
  // Expand only explicit module registrations, not arbitrary transitive imports.
  const registeredControllers = (id: string) => {
    const queue = [{ id, depth: 0 }],
      seen = new Set<string>(),
      found: NavigationNode[] = [];
    while (queue.length) {
      const cur = queue.shift()!;
      if (seen.has(cur.id) || cur.depth > 4) continue;
      seen.add(cur.id);
      for (const edge of edges.filter((e) => e.from === cur.id)) {
        if (edge.kind === "registers-controllers")
          found.push(nodeById.get(edge.to)!);
        else if (
          edge.kind === "bootstraps" ||
          edge.kind === "registers-imports"
        )
          queue.push({ id: edge.to, depth: cur.depth + 1 });
      }
    }
    const handlers = (n: NavigationNode) =>
      entries.filter(
        (e) =>
          e.kind === "http-handler" &&
          evidence.index.symbols.find(
            (s) => s.id === nodeById.get(e.node)?.sourceId,
          )?.parentId === n.sourceId,
      ).length;
    return [...new Map(found.map((n) => [n.id, n])).values()].sort(
      (a, b) => Number(handlers(b) > 1) - Number(handlers(a) > 1),
    );
  };
  const search = (query: string, limit = 20) => {
    if (!query.trim() || query.length > 160) throw Error("Invalid search");
    return nodes
      .filter(
        (n) =>
          !excluded(n.file) &&
          `${n.file} ${n.name}`.toLowerCase().includes(query.toLowerCase()),
      )
      .sort((a, b) => Number(a.kind === "file") - Number(b.kind === "file"))
      .slice(0, limit);
  };
  return {
    analysis,
    brief,
    evidence,
    nodes,
    edges,
    entries: entries.filter((e) => !excluded(nodeById.get(e.node)!.file)),
    warnings,
    inspect,
    neighbors,
    registeredControllers,
    search,
    inspected,
    nodeById,
    snapshot: hash(
      [...evidence.index.files, ...documents.values()]
        .map((f) => `${f.file}:${f.fileHash}`)
        .join("\n"),
    ),
  };
}
export type Navigator = Awaited<ReturnType<typeof buildNavigator>>;
