/**
 * Install `dsh-multi-pc` into a local DeepSeek Harness profile safely.
 *
 * Usage:
 *   node scripts/install-local.mjs [--profile desktop] [--dsh-home <dir>] [--tgz <file>] [--link] [--dry-run] [--skip-install]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePnpmInvocation } from '../lib/sync-engine.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = {
    profile: process.env.DSH_PROFILE || 'desktop',
    dshHome: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
    tgz: '',
    link: false,
    dryRun: false,
    skipInstall: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--profile' && argv[i + 1]) opts.profile = argv[++i];
    else if (a === '--dsh-home' && argv[i + 1]) opts.dshHome = argv[++i];
    else if (a === '--tgz' && argv[i + 1]) opts.tgz = argv[++i];
    else if (a === '--link') opts.link = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--skip-install') opts.skipInstall = true;
  }
  return opts;
}

function findPackagedTgz() {
  try {
    const files = readdirSync(repoRoot)
      .filter(f => f.startsWith('dsh-multi-pc-') && f.endsWith('.tgz'))
      .sort();
    if (files.length > 0) return path.join(repoRoot, files[files.length - 1]);
  } catch {
    // ignore
  }
  return null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const profileDir = path.join(path.resolve(opts.dshHome), 'profiles', opts.profile);
  const pkgPath = path.join(profileDir, 'package.json');

  if (!existsSync(pkgPath)) {
    throw new Error(`Profile package.json not found at: ${pkgPath}`);
  }

  let depTarget;
  if (opts.link) {
    depTarget = `file:${repoRoot.replace(/\\/g, '/')}`;
  } else {
    const tgzPath = opts.tgz ? path.resolve(opts.tgz) : findPackagedTgz();
    if (tgzPath && existsSync(tgzPath)) {
      depTarget = `file:${tgzPath.replace(/\\/g, '/')}`;
    } else {
      depTarget = `file:${repoRoot.replace(/\\/g, '/')}`;
    }
  }

  const raw = readFileSync(pkgPath, 'utf8');
  const pkg = JSON.parse(raw);
  pkg.dependencies = pkg.dependencies || {};
  pkg.dependencies['dsh-multi-pc'] = depTarget;
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
  if (!pkg.dsh.profile.bundles.includes('dsh-multi-pc')) {
    pkg.dsh.profile.bundles.push('dsh-multi-pc');
  }

  const nextJson = JSON.stringify(pkg, null, 2) + '\n';
  console.log(`Target profile: ${profileDir}`);
  console.log(`Dependency spec: "dsh-multi-pc": "${depTarget}"`);

  if (opts.dryRun) {
    console.log('[dry-run] Would backup package.json and update bundles list.');
    console.log('[dry-run] Would run pnpm install in profile directory.');
    return;
  }

  const backupPath = `${pkgPath}.bak-${Date.now()}`;
  await mkdir(profileDir, { recursive: true });
  await writeFile(backupPath, raw, 'utf8');
  await writeFile(pkgPath, nextJson, 'utf8');
  console.log(`Backed up original package.json to ${backupPath}`);

  if (!opts.skipInstall) {
    const inv = await resolvePnpmInvocation(opts.dshHome);
    console.log(`Running pnpm install (${inv.source}) in ${profileDir}...`);
    execFileSync(inv.command, [...inv.argsPrefix, 'install', '--no-frozen-lockfile'], {
      cwd: profileDir,
      stdio: 'inherit',
      shell: inv.shell,
      env: { ...process.env, ...inv.envPatch },
    });
  }

  console.log('Successfully installed dsh-multi-pc! Restart DeepSeek Harness Desktop to activate.');
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
