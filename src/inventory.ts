import { promises as fs } from "node:fs";
import path from "node:path";
import ignore from "ignore";

import { classifyFile, skippedDirectories } from "./file-policy.js";
export const analyzerSkipped = skippedDirectories;
export const briefSkipped = skippedDirectories;
export const relativePath = (value: string) => value.split(path.sep).join("/");
export const under = (file: string, base: string) => !base || file === base || file.startsWith(base + "/");
export const trackingExcluded = (name: string) => !classifyFile(name).capture;

export interface Inventory {
  files: string[];
  references: string[];
  excluded: string[];
  unavailable: string[];
  warnings: string[];
  limited: boolean;
}

/** One walker, with compatibility profiles for the existing analysis consumers.
 * Deeper ignore rules override ancestor file rules; excluded directories are not traversed.
 */
export async function inventoryProject(
  root: string,
  options: {
    profile: "analyzer" | "brief" | "tracking" | "retrieval";
    maxFiles?: number;
    maxIgnoreBytes?: number;
    /** Observe ignore inputs already read by this walk; no extra filesystem pass. */
    onIgnoreFile?: (file: string, content: string | null) => void;
    exclude?: string[];
    /** Narrow traversal while retaining ancestor ignore rules. */
    paths?: string[];
  },
): Promise<Inventory> {
  const result: Inventory = {
    files: [],
    references: [],
    excluded: [],
    unavailable: [],
    warnings: [],
    limited: false,
  };
  const rules: { base: string; matcher: ReturnType<typeof ignore> }[] = [];
  
  async function walk(dir: string): Promise<void> {
    const base = relativePath(path.relative(root, dir));
    try {
      const filename = path.join(dir, ".gitignore");
      {
        const stat = await fs.lstat(filename);
        if (!stat.isFile() || stat.size > (options.maxIgnoreBytes ?? 2_000_000))
          throw Object.assign(new Error("Invalid ignore file"), {
            code: "IGNORE_INVALID",
          });
      }
      const content = await fs.readFile(filename, "utf8");
      options.onIgnoreFile?.(base ? `${base}/.gitignore` : ".gitignore", content);
      rules.push({ base, matcher: ignore().add(content) });
    } catch (error: any) {
      if (error.code === "ENOENT")
        options.onIgnoreFile?.(base ? `${base}/.gitignore` : ".gitignore", null);
      if (error.code !== "ENOENT") {
        result.unavailable.push(base);
        result.warnings.push(
          `Cannot load ignore rules: ${base || "."} (${error.code})`,
        );
        return;
      }
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error: any) {
      result.unavailable.push(base);
      result.warnings.push(`Cannot enumerate: ${base || "."} (${error.code})`);
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (result.files.length >= (options.maxFiles ?? Infinity)) {
        result.limited = true;
        return;
      }
      const file = base ? `${base}/${entry.name}` : entry.name;
      if (
        options.paths &&
        !options.paths.some((p) => under(file, p) || under(p, file))
      )
        continue;
      let bytes: number | undefined;
      try { if(entry.isFile()) bytes=(await fs.lstat(path.join(root,file))).size; }
      catch(error:any) {
        result.unavailable.push(file);
        result.warnings.push(`Cannot inspect: ${file} (${error.code})`);
        continue;
      }
      const policy = classifyFile(file, entry.isDirectory(), bytes);
      let ignored=false;
      for(const rule of rules) if(under(file,rule.base)) {
        const match=rule.matcher.test(file.slice(rule.base?rule.base.length+1:0)+(entry.isDirectory()?'/':''));
        if(match.ignored) ignored=true;
        else if(match.unignored) ignored=false;
      }
      const excluded=entry.isSymbolicLink() || policy.kind==='excluded' || options.exclude?.some(p=>under(file,p)) || ignored;
      if(!excluded && policy.kind==='reference') result.references.push(file);
      if (
        excluded || (!entry.isDirectory() && !(options.profile==='retrieval'?policy.retrieve:policy.capture))
      ) {
        result.excluded.push(file);
        continue;
      }
      if (entry.isDirectory()) await walk(path.join(root, file));
      else if (entry.isFile())
        result.files.push(file);
      else result.excluded.push(file);
    }
  }
  await walk(root);
  return result;
}
