import {removeLegacyKnowledge} from './cleanup-legacy-knowledge.mjs';

// npm runs lifecycle scripts in the package directory; INIT_CWD is the project
// where installation was requested. Other projects migrate when opened in OMA.
const project = process.env.INIT_CWD;
if (project) {
  const removed = await removeLegacyKnowledge(project);
  if (removed.length) console.log('OneMinute Analyzer 0.1.7: removed legacy project semantic knowledge.');
}
