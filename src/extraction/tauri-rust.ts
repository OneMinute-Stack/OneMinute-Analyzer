import type { Node as SyntaxNode } from "@vscode/tree-sitter-wasm";
import { location } from "./locations.js";
import type { ContractFact } from "./types.js";
import type { SyntaxExtension } from "./tree-sitter.js";
const walk = (node: SyntaxNode, visit: (node: SyntaxNode) => void) => {
  visit(node);
  for (const child of node.namedChildren) if (child) walk(child, visit);
};
function attributes(node: SyntaxNode) {
  const attrs: SyntaxNode[] = [];
  for (
    let n = node.previousNamedSibling;
    n && ["attribute_item", "line_comment", "block_comment"].includes(n.type);
    n = n.previousNamedSibling
  )
    if (n.type === "attribute_item") attrs.unshift(n);
  return attrs;
}
/** Narrow source recognizer, not Rust macro expansion or execution. */
export const tauriRust: SyntaxExtension = (root, facts, text, file) => {
  const contracts: ContractFact[] = (facts.contracts = []);
  const loc = (n: SyntaxNode) =>
    location(file, text, n.startIndex, n.endIndex, "tauri");
  walk(root, (node) => {
    const scope: string[] = [];
    for (let p = node.parent; p; p = p.parent)
      if (p.type === "mod_item")
        scope.unshift(p.childForFieldName("name")?.text ?? "");
    if (node.type === "mod_item") {
      const attrs = attributes(node);
      if (attrs.some((a) => /\b(?:cfg|cfg_attr|path)\b/.test(a.text))) return;
      contracts.push({
        kind: "module",
        name: node.childForFieldName("name")!.text,
        scope,
        inline: !!node.childForFieldName("body"),
        location: location(
          file,
          text,
          node.startIndex,
          node.childForFieldName("body")?.startIndex ?? node.endIndex,
          "tauri-module",
        ),
        support: attrs.map(loc),
      });
    }
    if (node.type === "function_item") {
      const attrs = attributes(node),
        command = attrs.find((a) =>
          /^#\[\s*tauri\s*::\s*command\b/.test(a.text),
        );
      if (!command) return;
      const name = node.childForFieldName("name")?.text,
        symbol = facts.index.symbols.find(
          (s) => s.startOffset === node.startIndex && s.kind === "function",
        );
      if (!name || !symbol) return;
      let conditional = attrs.some((a) => /\bcfg(?:_attr)?\b/.test(a.text));
      for (let p = node.parent; p; p = p.parent)
        conditional ||= attributes(p).some((a) =>
          /\bcfg(?:_attr)?\b/.test(a.text),
        );
      // Conditional compilation is explicit; no target/features are guessed.
      if (conditional) {
        facts.index.warnings.push(
          "Conditional Tauri command not linked: " + file + ":" + name,
        );
        return;
      }
      const rename = /\brename\s*=\s*"([A-Za-z_]\w*)"/.exec(command.text)?.[1];
      contracts.push({
        kind: "command",
        name,
        scope,
        wireName: rename ?? name,
        symbolId: symbol.id,
        location: location(
          file,
          text,
          node.startIndex,
          (node.childForFieldName("body")?.startIndex ?? node.endIndex) +
            (node.childForFieldName("body") ? 1 : 0),
          "tauri-command",
        ),
        support: attrs.map(loc),
      });
    }
    if (
      node.type !== "macro_invocation" ||
      node.childForFieldName("macro")?.text !== "tauri::generate_handler"
    )
      return;
    let owner: SyntaxNode | null = node.parent;
    while (
      owner &&
      !(
        owner.type === "call_expression" &&
        owner.childForFieldName("function")?.childForFieldName("field")
          ?.text === "invoke_handler"
      )
    )
      owner = owner.parent;
    if (!owner) return;
    const receiver = owner
      .childForFieldName("function")!
      .childForFieldName("value");
    let builderNode = receiver;
    while (
      builderNode?.type === "call_expression" &&
      builderNode.childForFieldName("function")?.type === "field_expression"
    )
      builderNode = builderNode
        .childForFieldName("function")!
        .childForFieldName("value");
    if (
      builderNode?.type !== "call_expression" ||
      builderNode.childForFieldName("function")?.text !==
        "tauri::Builder::default" ||
      builderNode.childForFieldName("arguments")?.namedChildCount !== 0
    )
      return;
    for (let p: SyntaxNode | null = node; p; p = p.parent)
      if (attributes(p).some((a) => /\bcfg\s*\(/.test(a.text))) return;
    const args = owner.childForFieldName("arguments"),
      argument = args?.namedChildren[0];
    if (!argument) return;
    const support = [
      location(
        file,
        text,
        owner.childForFieldName("function")!.startIndex,
        owner.childForFieldName("function")!.endIndex,
        "tauri-handler",
      ),
    ];
    // Avoid retaining a large chained builder expression just to prove its receiver.
    support[0] = location(
      file,
      text,
      owner.childForFieldName("function")!.endIndex - "invoke_handler".length,
      owner.childForFieldName("function")!.endIndex,
      "tauri-handler",
    );
    support.push(
      location(
        file,
        text,
        builderNode.startIndex,
        builderNode.endIndex,
        "tauri-builder",
      ),
    );
    if (argument.id !== node.id) {
      if (
        argument.type !== "closure_expression" ||
        node.parent?.type !== "let_declaration"
      )
        return;
      const binding = node.parent.childForFieldName("pattern"),
        body = argument.childForFieldName("body"),
        parameter = argument.childForFieldName("parameters")?.namedChildren[0];
      if (
        binding?.type !== "identifier" ||
        parameter?.type !== "identifier" ||
        node.parent.parent?.id !== body?.id
      )
        return;
      const final = body!.namedChildren.at(-1);
      if (
        final?.type !== "call_expression" ||
        final.childForFieldName("function")?.text !== binding.text ||
        final.childForFieldName("arguments")?.namedChildren.length !== 1 ||
        final.childForFieldName("arguments")?.namedChildren[0]?.text !==
          parameter.text
      )
        return;
      const conflicting = body!.namedChildren.filter(
        (n) =>
          n?.type === "let_declaration" &&
          n.childForFieldName("pattern")?.text === binding.text,
      );
      if (
        conflicting.length !== 1 ||
        body!.namedChildren.some(
          (n) =>
            n?.type === "let_declaration" &&
            n.childForFieldName("pattern")?.text === parameter.text,
        )
      )
        return;
      let assigned = false;
      walk(body!, (n) => {
        if (
          n.type === "assignment_expression" &&
          [binding.text, parameter.text].includes(
            n.childForFieldName("left")?.text ?? "",
          )
        )
          assigned = true;
      });
      if (assigned) return;
      support.push(
        location(
          file,
          text,
          node.parent.startIndex,
          node.startIndex,
          "tauri-binding",
        ),
        loc(final),
      );
      for (const n of body!.namedChildren)
        if (
          n?.type === "expression_statement" &&
          n.namedChildren[0]?.type === "if_expression"
        )
          support.push(loc(n));
    }
    const token = node.namedChildren.find((n) => n?.type === "token_tree");
    if (!token || !token.text.startsWith("[")) return;
    const entries = token.text
      .slice(1, -1)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (entries.some((s) => !/^(?:[A-Za-z_]\w*::)*[A-Za-z_]\w*$/.test(s)))
      return;
    let offset = token.startIndex + 1;
    for (const name of entries) {
      const at = text.indexOf(name, offset);
      offset = at + name.length;
      contracts.push({
        kind: "registration",
        name,
        location: location(file, text, at, offset, "tauri-registration"),
        support,
        condition:
          argument.type === "closure_expression"
            ? "Registered through a forwarding closure; runtime guards may reject invocation"
            : "Direct Tauri handler registration; runtime permissions may reject invocation",
      });
    }
  });
};
