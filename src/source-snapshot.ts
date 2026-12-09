import path from "node:path";
import ts from "typescript";
/** Immutable inputs owned by one analysis invocation. No filesystem fallback. */
export class SourceSnapshot {
  readonly root = path.resolve("/__oma_historical_snapshot__");
  readonly files: ReadonlyMap<string, string>;
  readonly warnings: string[] = [];
  private readonly ast = new Map<string, ts.SourceFile>();
  constructor(files: ReadonlyMap<string, string>) {
    const copy = new Map<string, string>();
    for (const [file, text] of files) {
      if (
        path.isAbsolute(file) ||
        file.includes("\\") ||
        file.split("/").some((x) => !x || x === ".." || x === ".")
      )
        throw Error("Invalid snapshot path");
      copy.set(file, text);
    }
    this.files = copy;
  }
  relative(file: string) {
    return path
      .relative(this.root, path.resolve(this.root, file))
      .split(path.sep)
      .join("/");
  }
  read(file: string) {
    return this.files.get(this.relative(file));
  }
  parse(file: string, text: string) {
    const full = path.resolve(this.root, file);
    let source = this.ast.get(full);
    if (!source) {
      source = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true);
      this.ast.set(full, source);
    }
    return source;
  }
  readonly system: ts.ParseConfigHost & ts.ModuleResolutionHost = {
    useCaseSensitiveFileNames: true,
    fileExists: (file) => this.read(file) !== undefined,
    readFile: (file) => {
      const value = this.read(file);
      if (value === undefined)
        this.warnings.push(
          `Historical input unavailable: ${this.relative(file)}`,
        );
      return value;
    },
    readDirectory: (dir, extensions) =>
      [...this.files.keys()]
        .map((f) => path.join(this.root, f))
        .filter(
          (f) =>
            f.startsWith(path.resolve(dir) + path.sep) &&
            (!extensions || extensions.some((e) => f.endsWith(e))),
        ),
    directoryExists: (dir) => {
      const base = this.relative(dir);
      return (
        !base || [...this.files.keys()].some((f) => f.startsWith(base + "/"))
      );
    },
    realpath: (file) => path.resolve(file),
  };
}
