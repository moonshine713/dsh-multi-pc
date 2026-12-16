import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  EnvBootstrapManager,
  applyPortableDotfiles,
  collectPortableDotfiles,
  detectLockfileDrift,
  detectProjectBootstrap,
  installSelectedToolchainItems,
  normalizeToolchainJson,
  resolveInstallCommand,
  runPreflightDoctor,
  runProjectBootstrapInstall,
} from '../lib/env-bootstrap.js';

describe('EnvBootstrap (3-Layer Dependency & Toolchain Engine)', () => {
  it('detects root & nested multi-lockfiles (.opencode) with packageManager priority and lockfile drift', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-boot-l1-'));
    try {
      const proj = path.join(tmp, 'shohozbiz');
      const nested = path.join(proj, '.opencode');
      await fs.mkdir(nested, { recursive: true });
      await fs.mkdir(path.join(proj, 'node_modules', 'ignored-pkg'), { recursive: true });

      await fs.writeFile(path.join(proj, 'package.json'), JSON.stringify({
        name: 'shohozbiz',
        packageManager: 'pnpm@9.15.0',
      }));
      await fs.writeFile(path.join(proj, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
      await fs.writeFile(path.join(proj, 'package-lock.json'), '{"lockfileVersion":3}\n');
      await fs.writeFile(path.join(proj, 'bun.lock'), '{"lockfileVersion":0}\n');

      await fs.writeFile(path.join(nested, 'package.json'), '{"name":"opencode-tools"}\n');
      await fs.writeFile(path.join(nested, 'package-lock.json'), '{"lockfileVersion":3,"v":1}\n');
      await fs.writeFile(path.join(proj, 'node_modules', 'ignored-pkg', 'package-lock.json'), '{}');

      const detected = await detectProjectBootstrap(proj);
      assert.equal(detected.packageManagers.length, 4);
      const rootPnpm = detected.packageManagers.find(p => p.subdir === '.' && p.manager === 'pnpm');
      const rootNpm = detected.packageManagers.find(p => p.subdir === '.' && p.manager === 'npm');
      const nestedNpm = detected.packageManagers.find(p => p.subdir === '.opencode' && p.manager === 'npm');
      assert.equal(rootPnpm.primary, true);
      assert.equal(rootNpm.primary, false);
      assert.equal(nestedNpm.primary, true);
      assert.ok(detected.requiredClis.includes('node'));
      assert.ok(detected.requiredClis.includes('pnpm'));
      assert.ok(detected.requiredClis.includes('bun'));

      const mgr = new EnvBootstrapManager({ dshHome: path.join(tmp, 'dsh') });
      await mgr.load();
      await mgr.recordProjectBootstrap('ws-shohozbiz', detected);

      let driftRes = await mgr.checkProjectDrift('ws-shohozbiz', proj);
      assert.equal(driftRes.drift.hasDrift, false);

      // Update nested lockfile -> lockfile drift detected
      await fs.writeFile(path.join(nested, 'package-lock.json'), '{"lockfileVersion":3,"v":2}\n');
      driftRes = await mgr.checkProjectDrift('ws-shohozbiz', proj);
      assert.equal(driftRes.drift.hasDrift, true);
      assert.equal(driftRes.drift.drifted.length, 1);
      assert.equal(driftRes.drift.drifted[0].subdir, '.opencode');
      assert.equal(driftRes.drift.drifted[0].reason, 'lockfile-changed');

      const directDrift = detectLockfileDrift(detected, { installedLockfiles: { '.:pnpm-lock.yaml': 'stale' } });
      assert.equal(directDrift.hasDrift, true);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('normalizes toolchain.json, maps cross-OS installers, classifies Preflight Doctor, and blocks unapproved execution', async () => {
    const tc = normalizeToolchainJson({
      preferredToolManager: 'mise',
      runtimes: { node: '22.14.0', pnpm: '9.15.0' },
      globalNpm: [{ pkg: 'vercel', version: '^41.0.0', manager: 'npm' }],
      globalUvTools: ['ruff'],
      systemTools: [{ id: 'gh' }, { id: 'docker' }],
    });

    assert.equal(tc.schemaVersion, 1);
    assert.equal(tc.runtimes.node, '22.14.0');

    // Cross-OS installer mapping
    const ghWin = resolveInstallCommand({ id: 'gh', category: 'systemTool', winget: 'GitHub.cli', brew: 'gh', apt: 'gh' }, { platform: 'win32', availableManagers: ['winget'] });
    const ghMac = resolveInstallCommand({ id: 'gh', category: 'systemTool', winget: 'GitHub.cli', brew: 'gh', apt: 'gh' }, { platform: 'darwin', availableManagers: ['brew'] });
    const ghLin = resolveInstallCommand({ id: 'gh', category: 'systemTool', winget: 'GitHub.cli', brew: 'gh', apt: 'gh' }, { platform: 'linux', availableManagers: ['apt'] });
    assert.match(ghWin.commandText, /winget install/);
    assert.match(ghMac.commandText, /brew install gh/);
    assert.match(ghLin.commandText, /apt-get install -y gh/);

    // Preflight Doctor mock probe
    const report = await runPreflightDoctor(tc, {
      platform: 'win32',
      availableManagers: ['winget', 'mise'],
      probeImpl: async (bin) => {
        if (bin === 'node') return { installed: true, version: '22.14.0' };
        return { installed: false, version: null };
      },
    });
    assert.equal(report.summary.ok, 1);
    assert.ok(report.summary.installable >= 3);
    assert.equal(report.summary.manual, 1);
    const dockerItem = report.items.find(i => i.id === 'docker');
    assert.equal(dockerItem.status, 'manual');

    // Security rules: never silently run installs without explicit approval
    await assert.rejects(
      () => runProjectBootstrapInstall(process.cwd(), [{ subdir: '.', manager: 'pnpm', lockfile: 'pnpm-lock.yaml' }], {}),
      /approval/i,
    );
    await assert.rejects(
      () => runProjectBootstrapInstall(process.cwd(), [], { trustedLockfileOnly: true, postBootstrap: ['echo pwned'] }),
      /approval/i,
    );
    await assert.rejects(
      () => installSelectedToolchainItems(['gh'], report, { approved: false }),
      /approval/i,
    );
    await assert.rejects(
      () => installSelectedToolchainItems(['docker'], report, { approved: true }),
      /manual/i,
    );

    const executed = [];
    const execRes = await installSelectedToolchainItems(['gh'], report, {
      approved: true,
      execImpl: async (bin, args) => {
        executed.push([bin, ...args]);
        return { ok: true, exitCode: 0 };
      },
    });
    assert.equal(execRes.ok, true);
    assert.equal(executed.length, 1);
  });

  it('collects/applies portable dotfiles while stripping credentials and rejecting .ssh / .npmrc', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-dotfiles-'));
    try {
      const homeSrc = path.join(tmp, 'homeA');
      const homeDst = path.join(tmp, 'homeB');
      await fs.mkdir(path.join(homeSrc, '.ssh'), { recursive: true });
      await fs.mkdir(homeDst, { recursive: true });

      await fs.writeFile(path.join(homeSrc, '.gitconfig'), '[user]\n\tname = Dev\n[credential]\n\thelper = store\n[alias]\n\tst = status\n');
      await fs.writeFile(path.join(homeSrc, '.ssh', 'id_ed25519'), 'PRIVATE KEY');

      const collected = await collectPortableDotfiles(homeSrc);
      assert.ok(collected['.gitconfig']);
      assert.equal(collected['.gitconfig'].includes('[credential]'), false);
      assert.match(collected['.gitconfig'], /\[alias\]/);
      assert.equal(collected['.ssh/id_ed25519'], undefined);

      const applied = await applyPortableDotfiles(homeDst, {
        ...collected,
        '.ssh/id_ed25519': 'SECRET',
        '.npmrc': '//registry.npmjs.org/:_authToken=secret',
      });
      assert.deepEqual(applied.applied, ['.gitconfig']);
      assert.deepEqual(applied.rejected.sort(), ['.npmrc', '.ssh/id_ed25519']);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
