import ts from "typescript";
import { createHash } from "node:crypto";
export const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
export const hasSyntaxDirective = (text: string) =>
  /@ts-|@jsx|@__PURE__|#__PURE__|<reference|sourceMappingURL|eslint|istanbul|webpack|vite/i.test(text);
/** AST shape plus exact significant leaf spelling. Never a semantic-equivalence proof. */
export function syntaxValue(
  node: ts.Node,
  source: ts.SourceFile,
  omit?: ts.Node,
): unknown {
  if (node === omit) return null;
  const children: unknown[] = [];
  ts.forEachChild(node, (c) => {
    if (c !== omit) children.push(syntaxValue(c, source, omit));
  });
  return [
    node.kind,
    ts.isVariableDeclarationList(node)
      ? node.flags &
        (ts.NodeFlags.Let |
          ts.NodeFlags.Const |
          ts.NodeFlags.Using |
          ts.NodeFlags.AwaitUsing)
      : 0,
    children.length
      ? children
      : ts.isJsxText(node)
        ? node.text
        : node.getText(source),
  ];
}
export const syntaxHash = (
  node: ts.Node,
  source: ts.SourceFile,
  omit?: ts.Node,
) => digest(JSON.stringify(syntaxValue(node, source, omit)));
export function fingerprints(node: ts.Node, source: ts.SourceFile) {
  const n = node as any;
  const body = n.body as ts.Node | undefined;
  const hashNodes = (nodes: readonly ts.Node[] | undefined) =>
    digest(JSON.stringify((nodes ?? []).map((x) => syntaxValue(x, source))));
  return {
    exact: digest(node.getText(source)),
    syntax: syntaxHash(node, source),
    signature: n.members
      ? digest(
          JSON.stringify([
            node.kind,
            n.name ? syntaxValue(n.name, source) : null,
            hashNodes(n.typeParameters),
            hashNodes(n.heritageClauses),
            hashNodes(n.modifiers),
          ]),
        )
      : syntaxHash(node, source, body ?? n.initializer),
    body: body ? syntaxHash(body, source) : null,
    parameters: hashNodes(n.parameters),
    generics: hashNodes(n.typeParameters),
    modifiers: hashNodes(
      ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined,
    ),
  };
}
/** Classifies only when AST structure and significant tokens agree; directives are never cosmetic. */
export function textClassification(
  before: string,
  after: string,
  beforeSource: ts.SourceFile,
  afterSource: ts.SourceFile,
): string {
  if (before === after) return "unchanged";
  if (
    (beforeSource as any).parseDiagnostics.length ||
    (afterSource as any).parseDiagnostics.length
  )
    return "unavailable";
  if (
    syntaxHash(beforeSource, beforeSource) !==
    syntaxHash(afterSource, afterSource)
  )
    return "structural";
  const scan = (text: string) => {
    const scanner = ts.createScanner(
      ts.ScriptTarget.Latest,
      false,
      ts.LanguageVariant.JSX,
      text,
    );
    const tokens: string[] = [],
      comments: string[] = [];
    let kind: ts.SyntaxKind;
    while ((kind = scanner.scan()) !== ts.SyntaxKind.EndOfFileToken) {
      const token = scanner.getTokenText();
      if (
        kind === ts.SyntaxKind.SingleLineCommentTrivia ||
        kind === ts.SyntaxKind.MultiLineCommentTrivia
      )
        comments.push(token);
      else if (
        kind !== ts.SyntaxKind.WhitespaceTrivia &&
        kind !== ts.SyntaxKind.NewLineTrivia
      )
        tokens.push(`${kind}:${token}`);
    }
    return { tokens, comments };
  };
  const a = scan(before),
    b = scan(after);
  if (JSON.stringify(a.tokens) !== JSON.stringify(b.tokens))
    return "syntax-preserving-text";
  if (JSON.stringify(a.comments) !== JSON.stringify(b.comments)) {
    if (
      [...a.comments, ...b.comments].some(hasSyntaxDirective)
    )
      return "directive-or-annotation";
    return "comment-only";
  }
  return "formatting-only";
}

/** Expand changed character spans to complete declarations, using immutable snapshot ASTs. */
export function semanticRanges(source:ts.SourceFile, spans:{start:number;end:number}[]) {
 const declarations:ts.Node[]=[];
 const visit=(node:ts.Node)=>{
  if(ts.isClassDeclaration(node)||ts.isPropertyDeclaration(node)||ts.isFunctionDeclaration(node)||ts.isMethodDeclaration(node)||ts.isConstructorDeclaration(node)||ts.isGetAccessorDeclaration(node)||ts.isSetAccessorDeclaration(node)||ts.isVariableStatement(node)||ts.isInterfaceDeclaration(node)||ts.isTypeAliasDeclaration(node)||ts.isEnumDeclaration(node)||ts.isImportDeclaration(node)||ts.isExportDeclaration(node)) declarations.push(node);
  ts.forEachChild(node,visit);
 };
 visit(source);
 const ranges=spans.flatMap(original=>{
  const span={...original};
  while(span.end>span.start&&/\s/.test(source.text[span.end-1]))span.end--;
  const containing=declarations.filter(n=>n.getFullStart()<=span.start&&n.end>=span.end).sort((a,b)=>(a.end-a.getFullStart())-(b.end-b.getFullStart()));
  if(containing.length)return [{start:containing[0].getFullStart(),end:containing[0].end}];
  // Multi-declaration edits retain every changed byte, expanding only intersected declarations.
  const intersecting=declarations.filter(n=>n.end>span.start&&n.getStart(source)<span.end);
  return [{start:Math.min(span.start,...intersecting.map(n=>n.getFullStart())),end:Math.max(span.end,...intersecting.map(n=>n.end))}];
 });
 // Imports describe the dependencies used by changed functions without loading their entire files.
 if(ranges.length)for(const statement of source.statements)if(ts.isImportDeclaration(statement)||ts.isImportEqualsDeclaration(statement))ranges.push({start:statement.getFullStart(),end:statement.end});
 ranges.sort((a,b)=>a.start-b.start);
 const merged:typeof ranges=[];
 for(const range of ranges){const previous=merged.at(-1);if(previous&&range.start<=previous.end)previous.end=Math.max(previous.end,range.end);else merged.push({...range});}
 return merged;
}
