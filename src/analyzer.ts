import { captureFile } from "./changes/capture.js";
import { sourceExtension } from "./file-policy.js";
import {
  discoverPackages,
  findPackageOwner,
  readWorkspacePatterns,
  type Manifest,
  type WorkspaceDeclaration,
} from "./packages.js";
import ts from "typescript";
import type { SourceParser } from "./project-engine/parse-cache.js";
import { SourceSnapshot } from "./source-snapshot.js";
import { inventoryProject } from "./inventory.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  Analysis,
  SourceFile,
  Layer,
  Module,
  Connection,
} from "./types.js";

const posix = (p: string) => p.split(path.sep).join("/");
function classify(id: string, text: string): { layer: Layer; role: string } {
  const p = id.toLowerCase();
  const backend =
    /(^|\/)(server|backend|api|controllers?|models?|middleware)(\/|\.)/.test(
      p,
    ) || /\bfrom\s*['"](?:express|mongoose|mongodb)['"]/.test(text);
  const frontend =
    /(^|\/)(client|frontend|components?|pages|app|hooks?)(\/|\.)/.test(p) ||
    /\.[jt]sx$/.test(p);
  const layer: Layer = backend ? "Backend" : frontend ? "Frontend" : "Shared";
  let role = "Source";
  if (/\.(test|spec)\./.test(p) || /(^|\/)__tests__\//.test(p)) role = "Tests";
  else if (/\.d\.[cm]?ts$/.test(p) || /(^|\/)types?\//.test(p)) role = "Types";
  else if (/(^|\/)(models?|schemas?)\//.test(p)) role = "Models";
  else if (/(^|\/)(services?|repositories)\//.test(p)) role = "Services";
  else if (/(^|\/)hooks?\//.test(p)) role = "Hooks";
  else if (
    /(^|\/)(routes?|pages|api)\//.test(p) ||
    /(^|\/)(page|route)\.[jt]sx?$/.test(p)
  )
    role = "Routes";
  else if (/(^|\/)controllers?\//.test(p)) role = "Controllers";
  else if (/(^|\/)middleware/.test(p)) role = "Middleware";
  else if (/(^|\/)components?\//.test(p) || /\.[jt]sx$/.test(p))
    role = "Components";
  else if (/(^|\/)(utils?|lib|helpers?)\//.test(p)) role = "Utilities";
  else if (/config\.[cm]?[jt]s$/.test(p)) role = "Config";
  return { layer, role };
}
export async function analyzeProject(directory: string, parse?: SourceParser): Promise<Analysis> {
  return analyzeInput(directory, undefined, parse);
}
export async function analyzeSnapshot(
  input: SourceSnapshot,
): Promise<Analysis> {
  return analyzeInput(input.root, input);
}
async function analyzeInput(
  directory: string,
  input?: SourceSnapshot,
  parse?: SourceParser,
): Promise<Analysis> {
  const io = input
    ? {
        realpath: async (file: string) => path.resolve(file),
        stat: async (file: string) => ({
          isDirectory: () => file === input.root,
          size: Buffer.byteLength(input.read(file) ?? ""),
        }),
        readFile: async (file: string, _encoding: string) => {
          const text = input.read(file);
          if (text === undefined) throw Error("Missing historical input");
          return text;
        },
      }
    : fs;
  const system = input?.system ?? ts.sys;
  const root = await io.realpath(directory);
  if (!(await io.stat(root)).isDirectory())
    throw new Error("Project path must be a directory.");
  const warnings: string[] = [],
    paths: string[] = [],
    manifests: Manifest[] = [],
    workspaces: WorkspaceDeclaration[] = [],
    configs = new Map<string, ts.CompilerOptions>();
  const inventory = input
    ? { files: [...input.files.keys()].sort() }
    : await inventoryProject(root, { profile: "analyzer" });
  if('warnings' in inventory)warnings.push(...inventory.warnings);
  for (const id of inventory.files) {
    const full = path.join(root, id),
      dir = path.dirname(full);
    const entry = { name: path.basename(full) };
    if (entry.name === "package.json") {
      try {
        const data = JSON.parse(await io.readFile(full, "utf8"));
        if (!data || typeof data !== "object" || Array.isArray(data))
          throw new Error("Invalid manifest");
        manifests.push({ path: id, data });
      } catch {
        warnings.push(`Could not parse ${id}`);
      }
    }
    if (entry.name === "pnpm-workspace.yaml") {
      try {
        const patterns = readWorkspacePatterns(await io.readFile(full, "utf8"));
        if (patterns)
          workspaces.push({ directory: posix(path.dirname(id)), patterns });
      } catch {
        warnings.push(`Invalid workspace declaration: ${id}`);
      }
    }
    if (entry.name === "tsconfig.json" || entry.name === "jsconfig.json") {
      const read = ts.readConfigFile(full, system.readFile);
      if (!read.error)
        configs.set(
          dir,
          ts.parseJsonConfigFileContent(read.config, system, dir).options,
        );
      else warnings.push(`Could not parse ${id}`);
    }
    if (sourceExtension(entry.name)) paths.push(full);
  }
  const packages = discoverPackages(manifests, workspaces, warnings);
  const known = new Set(paths),
    files: SourceFile[] = [];
  for (const full of paths) {
    const id = posix(path.relative(root, full));
    let text: string;
    try {
      if(input){
        if((await io.stat(full)).size>2_000_000){warnings.push(`Skipped large file: ${id}`);continue;}
        text=await io.readFile(full,"utf8");
      }else text=(await captureFile(root,id,2_000_000)).bytes.toString('utf8');
    } catch {
      warnings.push(`Could not read ${id}`);
      continue;
    }
    const source = input
      ? input.parse(full, text)
      : parse ? parse(full, text) : ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true);
    const { layer, role } = classify(id, text),
      directory = posix(path.dirname(id));
    const file: SourceFile = {
      id,
      moduleId: `${layer}:${directory}:${role}`,
      packageId: findPackageOwner(id, packages),
      layer,
      role,
      exports: [],
      imports: [],
    };
    let parent = path.dirname(full),
      options: ts.CompilerOptions = {
        allowJs: true,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        jsx: ts.JsxEmit.ReactJSX,
        resolveJsonModule: true,
      };
    while (parent.startsWith(root)) {
      if (configs.has(parent)) {
        options = { ...options, ...configs.get(parent) };
        break;
      }
      if (parent === root) break;
      parent = path.dirname(parent);
    }
    const add = (specifier: string, line: number) => {
      const resolved = ts.resolveModuleName(
        specifier,
        full,
        options,
        system,
      ).resolvedModule;
      let target = resolved?.resolvedFileName;
      if (!target && specifier.startsWith(".")) {
        const base = path.resolve(path.dirname(full), specifier);
        target = [
          base,
          ...[
            ".ts",
            ".tsx",
            ".js",
            ".jsx",
            ".mts",
            ".cts",
            ".mjs",
            ".cjs",
            "/index.ts",
            "/index.tsx",
            "/index.js",
            "/index.jsx",
          ].map((e) => base + e),
        ].find((p) => known.has(p));
      }
      const local = target && known.has(path.resolve(target));
      const alias = Object.keys(options.paths ?? {}).some((p) =>
        specifier.startsWith(p.split("*")[0]),
      );
      const kind = local
        ? "local"
        : specifier.startsWith(".") ||
            specifier.startsWith("/") ||
            alias ||
            (target && !resolved?.isExternalLibraryImport)
          ? "unresolved"
          : "external";
      file.imports.push({
        specifier,
        line,
        kind,
        ...(local ? { target: posix(path.relative(root, target!)) } : {}),
      });
    };
    type FileFacts = { imports: { specifier: string; line: number }[]; exports: string[]; warnings: string[] };
    const cachedFacts = parse?.facts?.get(full, "analysis-v1") as FileFacts | undefined;
    const imports: FileFacts["imports"] = [];
    const recordImport = (specifier: string, node: ts.Node) => imports.push({ specifier,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
    function visit(node: ts.Node) {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        recordImport(node.moduleSpecifier.text, node);
      if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        ts.isStringLiteral(node.moduleReference.expression)
      )
        recordImport(node.moduleReference.expression.text, node);
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) &&
            node.expression.text === "require"))
      ) {
        if (node.arguments[0] && ts.isStringLiteral(node.arguments[0]))
          recordImport(node.arguments[0].text, node);
        else
          warnings.push(
            `Dynamic dependency not resolved: ${id}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`,
          );
      }
      if (
        ts.canHaveModifiers(node) &&
        ts
          .getModifiers(node)
          ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        if (
          ts
            .getModifiers(node)
            ?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
        )
          file.exports.push("default");
        else if (ts.isVariableStatement(node))
          node.declarationList.declarations.forEach((d) =>
            file.exports.push(d.name.getText(source)),
          );
        else if (
          "name" in node &&
          node.name &&
          ts.isIdentifier(node.name as ts.Node)
        )
          file.exports.push((node.name as ts.Identifier).text);
      }
      if (ts.isExportAssignment(node)) file.exports.push("default");
      if (
        ts.isExportDeclaration(node) &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause)
      )
        node.exportClause.elements.forEach((e) =>
          file.exports.push(e.name.text),
        );
      ts.forEachChild(node, visit);
    }
    if (cachedFacts) {
      file.exports = [...cachedFacts.exports];
      warnings.push(...cachedFacts.warnings);
      imports.push(...cachedFacts.imports);
    } else {
      const warningStart = warnings.length;
      visit(source);
      file.exports = [...new Set(file.exports)];
      parse?.facts?.set(full, "analysis-v1", { imports, exports: file.exports, warnings: warnings.slice(warningStart) });
    }
    for (const item of imports) add(item.specifier, item.line);
    files.push(file);
  }
  const byId = new Map(files.map((f) => [f.id, f]));
  for (const f of files)
    for (const i of f.imports)
      if (i.target && !byId.has(i.target)) {
        i.kind = "unresolved";
        delete i.target;
      }
  const modules = new Map<string, Module>(),
    connections = new Map<string, Connection>();
  for (const f of files) {
    if (!modules.has(f.moduleId)) {
      const directory = posix(path.dirname(f.id));
      modules.set(f.moduleId, {
        id: f.moduleId,
        packageId: f.packageId,
        name: directory === "." ? "root" : path.basename(directory),
        directory,
        layer: f.layer,
        role: f.role,
        files: [],
      });
    }
    modules.get(f.moduleId)!.files.push(f.id);
    for (const i of f.imports)
      if (i.target) {
        const target = byId.get(i.target)!.moduleId;
        if (target === f.moduleId) continue;
        const key = JSON.stringify([f.moduleId, target]);
        if (!connections.has(key))
          connections.set(key, {
            source: f.moduleId,
            target,
            count: 0,
            files: [],
          });
        const c = connections.get(key)!;
        c.count++;
        c.files.push({ source: f.id, target: i.target, line: i.line });
      }
  }
  for (const pkg of packages) {
    pkg.files = files.filter((f) => f.packageId === pkg.id).map((f) => f.id);
    pkg.modules = [...modules.values()]
      .filter((m) => m.packageId === pkg.id)
      .map((m) => m.id);
  }
  const framework =
    packages.length > 1 ? "Monorepo" : (packages[0]?.framework ?? "Unknown");
  const evidence = packages.flatMap((p) =>
    p.frameworkEvidence.map(
      (e) => `${e.manifest}: ${e.dependency} (${e.section})`,
    ),
  );
  const imports = files.flatMap((f) => f.imports);
  return {
    name:
      packages.find((p) => p.directory === ".")?.name ?? path.basename(root),
    packages,
    repositoryFiles: files.filter((f) => f.packageId === null).map((f) => f.id),
    framework,
    frameworkEvidence: evidence,
    analyzedAt: new Date().toISOString(),
    files,
    modules: [...modules.values()],
    connections: [...connections.values()],
    warnings: [...warnings, ...(input?.warnings ?? [])],
    stats: {
      imports: imports.length,
      resolved: imports.filter((i) => i.kind === "local").length,
      external: imports.filter((i) => i.kind === "external").length,
      unresolved: imports.filter((i) => i.kind === "unresolved").length,
    },
  };
}
