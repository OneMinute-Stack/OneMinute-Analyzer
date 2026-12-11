import { createHash } from "node:crypto";
import path from "node:path";
import packs from "./packs.json" with { type: "json" };

/** Installed, declarative packs only. Never load executable project configuration. */
export interface LanguagePack {
  id: string;
  extensions: string[];
  version: string;
  wasm: string;
  sha256: string;
  query: string;
}
const installed = new Map<string, Readonly<LanguagePack>>();
export const typescriptExtension = (file: string) =>
  /\.[cm]?[jt]sx?$/.test(file);
export function registerLanguagePack(pack: LanguagePack) {
  if (
    !/^[a-z][\w-]*$/.test(pack.id) ||
    !pack.version ||
    !pack.extensions.length ||
    !pack.extensions.every(
      (e) => /^\.[\w+-]+$/.test(e) && !typescriptExtension("file" + e),
    ) ||
    !/^[a-f0-9]{64}$/.test(pack.sha256) ||
    !pack.query ||
    pack.query.length > 64000
  )
    throw Error("Invalid language pack");
  for (const other of installed.values())
    if (
      other.id !== pack.id &&
      other.extensions.some((e) => pack.extensions.includes(e))
    )
      throw Error("Ambiguous language pack extension");
  installed.set(
    pack.id,
    Object.freeze({
      ...pack,
      extensions: Object.freeze([...pack.extensions]) as unknown as string[],
    }),
  );
}
for (const pack of packs) registerLanguagePack(pack);
export const languagePacks = () => [...installed.values()];
export const languageForFile = (file: string) =>
  languagePacks().find((p) => p.extensions.includes(path.extname(file)));
export const providerRevision = (pack: Readonly<LanguagePack>) =>
  "syntax-1:tree-sitter-0.25.10:" +
  createHash("sha256").update(JSON.stringify(pack)).digest("hex");
export const registryRevision = () =>
  createHash("sha256")
    .update(languagePacks().map(providerRevision).sort().join("\n"))
    .digest("hex");
