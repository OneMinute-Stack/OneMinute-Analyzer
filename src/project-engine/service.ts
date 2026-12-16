import {removeLegacyKnowledge} from '../../scripts/cleanup-legacy-knowledge.mjs';
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { ChangeJournal } from "../changes/store.js";
import { NativeProjectIndex } from "./store.js";

export async function openProjectIndex(root: string, database = path.join(root, ".oneminute", "changes.sqlite")) {
  root = await realpath(root);
  await removeLegacyKnowledge(root);
  await mkdir(path.dirname(database), { recursive: true });
  const journal = new ChangeJournal(database, false);
  try {
    const owner = journal.metadata("root");
    if (owner && owner !== root) throw Error("Journal belongs to a different project");
    if (!owner) journal.setMetadata("root", root);
    const index = new NativeProjectIndex(journal, root);
    return { index, close() { index.close(); journal.close(); } };
  } catch (error) { journal.close(); throw error; }
}
