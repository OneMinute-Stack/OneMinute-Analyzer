import {packageFile} from '../runtime-paths.js';
import {readFile} from 'node:fs/promises';
/** Package version plus installer revision; development fixes also invalidate old receipts. */
export async function setupVersion(){
 const pkg=JSON.parse(await readFile(packageFile('package.json'),'utf8'));
 return `${pkg.version}:setup-2`;
}
