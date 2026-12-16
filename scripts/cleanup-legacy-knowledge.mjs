import {lstat, realpath, unlink} from 'node:fs/promises';
import path from 'node:path';

// These are the only automatically managed semantic files shipped before 0.1.7.
// Never recursively remove .oneminute: it also owns the graph and dashboard data.
export const legacyKnowledgeFiles = ['knowledge.sqlite', 'knowledge.sqlite-wal',
  'knowledge.sqlite-shm', 'knowledge.sqlite-journal'];

export async function removeLegacyKnowledge(projectRoot) {
  const root = await realpath(projectRoot);
  const directory = path.join(root, '.oneminute');
  let stat;
  try { stat = await lstat(directory); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw Error('Legacy knowledge cleanup refuses a symlink or non-directory .oneminute');
  const removed = [];
  for (const name of legacyKnowledgeFiles) {
    const file = path.join(directory, name);
    try {
      const entry = await lstat(file);
      // unlink removes a symlink itself without following it to another project.
      if (!entry.isFile() && !entry.isSymbolicLink())
        throw Error(`Legacy knowledge cleanup expected a file: ${name}`);
      await unlink(file);
      removed.push(name);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return removed;
}
