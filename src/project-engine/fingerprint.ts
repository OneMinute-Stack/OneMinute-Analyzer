import {extractionRevision,type ExtractionOptions} from '../extraction/pipeline.js';
import {registryRevision} from '../extraction/registry.js';
import { captureFile } from "../changes/capture.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { classifyFile } from "../file-policy.js";
import { inventoryProject } from "../inventory.js";
const hash = (s: Buffer) => createHash("sha256").update(s).digest("hex");

// Fingerprint the same inventory scopes used by the navigator, plus ignore rules.
// Checking contents detects edits even when file timestamps are preserved.
export async function fingerprint(root: string, options:ExtractionOptions={}) {
  const inventory = await inventoryProject(root, {profile:'analyzer',maxFiles:20001});
  if(inventory.limited || inventory.unavailable.length) throw Error('Freshness inventory incomplete');
  const inputs=new Set((options.semanticResolvers??[]).flatMap(r=>[...(r.inputs??[])]));
  const files = new Set(inventory.files.filter(file=>classifyFile(file).fingerprint||inputs.has(file)));
  const directories = new Set([""]);
  for (const file of inventory.files) {
    let dir = path.posix.dirname(file);
    while (dir !== ".") {
      directories.add(dir);
      dir = path.posix.dirname(dir);
    }
  }
  for (const dir of directories) files.add(path.posix.join(dir, ".gitignore"));
  const result = new Map<string, string>([["@oma:providers",registryRevision()],["@oma:resolvers",extractionRevision(options)]]);
  let bytes = 0;
  for (const file of [...files].sort()) {
    try {
      const captured=await captureFile(root,file,64*1024*1024-bytes,file.endsWith('.gitignore')?'internal':'capture');
      bytes+=captured.bytes.length;
      result.set(file, hash(captured.bytes));
    } catch (error: any) {
      if (error.code === "FILE_EXCLUDED") result.set(file,"excluded:binary");
      else if (error.code === "ENOENT") result.set(file, "missing");
      else throw error;
    }
  }
  return result;
}
export const differences = (a: Map<string, string>, b: Map<string, string>) =>
  [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k));
