/**
 * Run `node --check` on every .js and .mjs file in lib/, scripts/, and test/.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = ['lib', 'scripts', 'test'];
let checked = 0;

for (const d of dirs) {
  const fullDir = path.join(rootDir, d);
  let entries;
  try {
    entries = readdirSync(fullDir, { withFileTypes: true });
  } catch {
    continue;
  }
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    if (!ent.name.endsWith('.js') && !ent.name.endsWith('.mjs')) continue;
    const target = path.join(fullDir, ent.name);
    execFileSync(process.execPath, ['--check', target], { stdio: 'inherit' });
    checked += 1;
  }
}

console.log(`Syntax check passed for ${checked} files.`);
