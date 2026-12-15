import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { ConfigStore } from '../lib/config-store.js';
import { createMultiPcRuntime } from '../lib/index.js';
import {
  SyncEngine,
  exportPortableCredentialsYaml,
  mergeCredentialsYaml,
  mergePnpmWorkspaceYaml,
  resolvePnpmInvocation,
} from '../lib/sync-engine.js';

describe('SyncEngine', () => {
  it('builds manifest across all 5 categories while excluding private & runtime files', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-sync-'));
    try {
      const dshHome = path.join(tmp, 'dsh');
      const profileDir = path.join(dshHome, 'profiles', 'desktop');
      await fs.mkdir(path.join(dshHome, 'sessions', '--p1--'), { recursive: true });
      await fs.mkdir(path.join(dshHome, 'skills', 's1'), { recursive: true });
      await fs.mkdir(path.join(dshHome, 'storages', 'session_projcache'), { recursive: true });
      await fs.mkdir(path.join(dshHome, 'logs'), { recursive: true });
      await fs.mkdir(path.join(dshHome, 'multi-pc'), { recursive: true });
      await fs.mkdir(path.join(profileDir, 'node_modules', 'foo'), { recursive: true });

      // Included files
      await fs.writeFile(path.join(dshHome, 'sessions', '--p1--', 's.jsonl'), '{"a":1}\n');
      await fs.writeFile(path.join(dshHome, 'skills', 's1', 'SKILL.md'), '# skill');
      await fs.writeFile(path.join(dshHome, 'desktop-theme.json'), '{"theme":"dark"}');
      await fs.writeFile(path.join(dshHome, '.credentials.yaml'), 'key: secret');
      await fs.writeFile(path.join(tmp, 'custom-plugin-1.0.0.tgz'), 'fake-tgz');
      await fs.writeFile(
        path.join(profileDir, 'package.json'),
        JSON.stringify({
          name: 'dsh-profile-desktop',
          dependencies: {
            'dsh-plugin': '2.4.4',
            'custom-plugin': `file:${path.join(tmp, 'custom-plugin-1.0.0.tgz')}`,
          },
          dsh: { profile: { bundles: ['dsh-plugin', 'custom-plugin'] } },
        }),
      );
      await fs.writeFile(path.join(profileDir, 'cordis.patch.yml'), '- insert:\n    - id: dsh-plugin\n      name: dsh-plugin\n');

      // Strictly excluded files
      await fs.mkdir(path.join(dshHome, 'agy-accounts'), { recursive: true });
      await fs.writeFile(path.join(dshHome, 'agy-accounts', '.link-endpoint.json'), '{"port":9999}');
      await fs.writeFile(path.join(dshHome, 'agy-accounts', '.last-installed-fingerprint.json'), '{"fp":"abc"}');
      await fs.writeFile(path.join(dshHome, 'agy-accounts', '.primary-credential.json'), '{"token":"portable"}');
      await fs.writeFile(path.join(dshHome, 'multi-pc', 'identity.json'), '{"privateKeyPem":"PRIVATE"}');
      await fs.writeFile(path.join(dshHome, 'logs', 'desktop.log'), 'log');
      await fs.writeFile(path.join(dshHome, 'desktop-window-state.json'), '{}');
      await fs.writeFile(path.join(dshHome, 'storages', 'session_projcache', 'c.json'), '{}');
      await fs.writeFile(path.join(profileDir, 'desktop-next.runtime.patch.json'), '[]');
      await fs.writeFile(path.join(profileDir, 'node_modules', 'foo', 'x.js'), 'x');

      const store = new ConfigStore({ dshHome });
      await store.load();
      const engine = new SyncEngine({ configStore: store });
      const manifest = await engine.buildManifest();
      const keys = manifest.items.map(i => i.key);

      assert.ok(keys.includes('sessions/--p1--/s.jsonl'));
      assert.ok(keys.includes('skills/s1/SKILL.md'));
      assert.ok(keys.includes('settings/desktop-theme.json'));
      assert.ok(keys.includes('credentials/.credentials.yaml'));
      assert.ok(keys.includes('credentials/agy-accounts/.primary-credential.json'));
      assert.ok(keys.includes('plugins/package.json'));
      assert.ok(keys.includes('plugins/local-tarballs/custom-plugin-1.0.0.tgz'));
      assert.ok(keys.includes('plugins/cordis.patch.yml'));

      for (const forbidden of [
        'identity.json',
        'logs',
        'desktop-window-state',
        'session_projcache',
        'runtime.patch',
        'node_modules',
        '.link-endpoint.json',
        '.last-installed-fingerprint.json',
      ]) {
        assert.equal(keys.some(k => k.includes(forbidden)), false, `Forbidden file leaked: ${forbidden}`);
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('backs up overwritten items, supports restore, and protects append-only session logs', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-bk-'));
    try {
      const dshHome = path.join(tmp, 'dsh');
      await fs.mkdir(path.join(dshHome, 'sessions', '--p1--'), { recursive: true });
      await fs.writeFile(path.join(dshHome, 'desktop-theme.json'), '{"theme":"original"}');
      await fs.writeFile(path.join(dshHome, 'sessions', '--p1--', 's.jsonl'), 'line1\nline2\n');

      const store = new ConfigStore({ dshHome });
      await store.load();
      const engine = new SyncEngine({ configStore: store });

      // Smaller prefix session should NOT overwrite larger superset
      const sRes = await engine.applyIncomingItem({
        key: 'sessions/--p1--/s.jsonl',
        buffer: Buffer.from('line1\n', 'utf8'),
        backupId: 'bk-test-1',
      });
      assert.equal(sRes.applied, false);
      assert.equal(sRes.reason, 'local-superset');

      // Theme update creates backup & applies
      const tRes = await engine.applyIncomingItem({
        key: 'settings/desktop-theme.json',
        buffer: Buffer.from('{"theme":"new"}', 'utf8'),
        backupId: 'bk-test-1',
      });
      assert.equal(tRes.applied, true);
      assert.equal(await fs.readFile(path.join(dshHome, 'desktop-theme.json'), 'utf8'), '{"theme":"new"}');

      const backups = await engine.listBackups();
      assert.equal(backups.length, 1);
      await engine.restoreBackup('bk-test-1');
      assert.equal(await fs.readFile(path.join(dshHome, 'desktop-theme.json'), 'utf8'), '{"theme":"original"}');
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('merges top-level - id: cordis.patch.yml rows without dropping local plugins', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-patch-'));
    try {
      const dshHome = path.join(tmp, 'dsh');
      const profileDir = path.join(dshHome, 'profiles', 'desktop');
      await fs.mkdir(profileDir, { recursive: true });
      const localYaml = [
        '# desktop patch',
        '- id: local-only',
        '  name: local-pkg',
        '- id: shared-row',
        '  name: shared-pkg',
        '  config:',
        '    value: old',
        '',
      ].join('\n');
      const remoteYaml = [
        '- id: shared-row',
        '  name: shared-pkg',
        '  config:',
        '    value: new',
        '- id: remote-only',
        '  name: remote-pkg',
        '',
      ].join('\n');
      await fs.writeFile(path.join(profileDir, 'cordis.patch.yml'), localYaml, 'utf8');

      const store = new ConfigStore({ dshHome });
      await store.load();
      const engine = new SyncEngine({ configStore: store });
      await engine.applyIncomingItem({
        key: 'plugins/cordis.patch.yml',
        buffer: Buffer.from(remoteYaml, 'utf8'),
        backupId: 'bk-patch-1',
      });

      const merged = await fs.readFile(path.join(profileDir, 'cordis.patch.yml'), 'utf8');
      assert.match(merged, /- id: local-only/);
      assert.match(merged, /value: new/);
      assert.match(merged, /- id: remote-only/);
      assert.doesNotMatch(merged, /value: old/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('exports portable credentials without machine-local records and merges refs safely', () => {
    const pcA = [
      'version: 1',
      'records:',
      '  client-connection/browser-session:',
      '    kind: secret',
      '    payload:',
      '      secret: pc-a-browser',
      '  client-remote-connection/browser-session:',
      '    kind: secret',
      '    payload:',
      '      secret: pc-a-remote',
      '  deepseek-account-platform/device:',
      '    kind: id',
      '    payload:',
      '      id: device-a',
      '  deepseek-account-platform/default:',
      '    kind: token',
      '    payload:',
      '      token: portable-account-token',
      '  host-authentication-token/abc123:',
      '    kind: host',
      '    payload:',
      '      version: 1',
      'refs:',
      '  TOKENHARBOR_API_KEY: th-secret-1',
      '  CROWLLM_API_KEY: cl-secret-2',
      '',
    ].join('\n');

    const portable = exportPortableCredentialsYaml(pcA);
    assert.doesNotMatch(portable, /browser-session/);
    assert.doesNotMatch(portable, /deepseek-account-platform\/device/);
    assert.doesNotMatch(portable, /host-authentication-token/);
    assert.match(portable, /deepseek-account-platform\/default/);
    assert.match(portable, /TOKENHARBOR_API_KEY: th-secret-1/);
    assert.match(portable, /CROWLLM_API_KEY: cl-secret-2/);

    const freshPcB = [
      'version: 1',
      'records:',
      '  client-connection/browser-session:',
      '    kind: secret',
      '    payload:',
      '      secret: pc-b-browser',
      '  host-authentication-token/xyz999:',
      '    kind: host',
      '    payload:',
      '      version: 1',
      'refs: {}',
      '',
    ].join('\n');

    // Even when freshPcB has preferLocal=false, PC-A keeps its keys and local tokens
    const mergedA = mergeCredentialsYaml(pcA, exportPortableCredentialsYaml(freshPcB), { preferLocal: false });
    assert.match(mergedA, /pc-a-browser/);
    assert.match(mergedA, /host-authentication-token\/abc123/);
    assert.match(mergedA, /TOKENHARBOR_API_KEY: th-secret-1/);
    assert.match(mergedA, /CROWLLM_API_KEY: cl-secret-2/);
    assert.match(mergedA, /portable-account-token/);

    // When PC-B pulls portable PC-A, PC-B keeps its own browser-session/host-token AND receives keys + account
    const mergedB = mergeCredentialsYaml(freshPcB, portable, { preferLocal: false });
    assert.match(mergedB, /pc-b-browser/);
    assert.match(mergedB, /host-authentication-token\/xyz999/);
    assert.doesNotMatch(mergedB, /pc-a-browser/);
    assert.doesNotMatch(mergedB, /host-authentication-token\/abc123/);
    assert.match(mergedB, /TOKENHARBOR_API_KEY: th-secret-1/);
    assert.match(mergedB, /CROWLLM_API_KEY: cl-secret-2/);
    assert.match(mergedB, /portable-account-token/);
  });

  it('performs symmetric two-way sync even when fresh peer has newer mtimeMs', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-sym-'));
    const homeA = path.join(tmp, 'a');
    const homeB = path.join(tmp, 'b');
    await fs.mkdir(path.join(homeA, 'profiles', 'desktop', 'node_modules', 'dsh-better-sidebar'), { recursive: true });
    await fs.mkdir(path.join(homeB, 'profiles', 'desktop'), { recursive: true });

    await fs.writeFile(
      path.join(homeA, 'profiles', 'desktop', 'node_modules', 'dsh-better-sidebar', 'package.json'),
      JSON.stringify({ name: 'dsh-better-sidebar', version: '0.35.1', dsh: { bundle: { patch: './cordis.patch.yml' } } }),
    );
    await fs.writeFile(
      path.join(homeA, '.credentials.yaml'),
      'version: 1\nrecords:\n  client-connection/browser-session:\n    payload:\n      secret: a-only\nrefs:\n  TOKENHARBOR_API_KEY: key-from-a\n',
    );
    await fs.writeFile(
      path.join(homeA, 'profiles', 'desktop', 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-desktop',
        dependencies: {
          'dsh-better-sidebar': '0.35.1',
          'dsh-multi-pc': 'github:mujahidul1slam/dsh-multi-pc',
        },
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-better-sidebar', 'dsh-multi-pc'] } },
      }, null, 2),
    );

    // Wait briefly or explicitly set newer mtimeMs on Peer B's empty fresh files
    await fs.writeFile(
      path.join(homeB, '.credentials.yaml'),
      'version: 1\nrecords:\n  client-connection/browser-session:\n    payload:\n      secret: b-only\n',
    );
    await fs.writeFile(
      path.join(homeB, 'profiles', 'desktop', 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-desktop',
        dependencies: {
          'dsh-multi-pc': 'https://github.com/mujahidul1slam/dsh-multi-pc/releases/download/v1.0.0/dsh-multi-pc-1.0.0.tgz',
        },
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-multi-pc'] } },
      }, null, 2),
    );
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(path.join(homeB, '.credentials.yaml'), future, future);
    await fs.utimes(path.join(homeB, 'profiles', 'desktop', 'package.json'), future, future);

    const rtA = await createMultiPcRuntime({ dshHome: homeA, listenPort: 0, lanDiscovery: false });
    const rtB = await createMultiPcRuntime({ dshHome: homeB, listenPort: 0, lanDiscovery: false });
    try {
      const urlB = `ws://127.0.0.1:${rtB.peerServer.getPort()}/ws`;
      const inv = rtB.peerServer.createInvite();
      await rtA.peerServer.pairWithInvite(inv.token, urlB);

      const syncRes = await rtA.syncEngine.syncWithPeer(rtA.peerServer, rtB.identity.deviceId, {
        direction: 'both',
        categories: ['credentials', 'plugins'],
        installPlugins: false,
      });
      assert.equal(syncRes.results.errors.length, 0);

      // Peer A must still have its API key & local session token
      const credA = await fs.readFile(path.join(homeA, '.credentials.yaml'), 'utf8');
      assert.match(credA, /TOKENHARBOR_API_KEY: key-from-a/);
      assert.match(credA, /a-only/);

      // Peer B must receive Peer A's API key while keeping Peer B's own session token
      const credB = await fs.readFile(path.join(homeB, '.credentials.yaml'), 'utf8');
      assert.match(credB, /TOKENHARBOR_API_KEY: key-from-a/);
      assert.match(credB, /b-only/);
      assert.doesNotMatch(credB, /a-only/);

      // Peer B must NOT have its .tgz URL overwritten by github:, and uninstalled dsh-better-sidebar is staged safely!
      const pkgB = JSON.parse(await fs.readFile(path.join(homeB, 'profiles', 'desktop', 'package.json'), 'utf8'));
      assert.equal(pkgB.dependencies['dsh-better-sidebar'], '0.35.1');
      assert.match(pkgB.dependencies['dsh-multi-pc'], /dsh-multi-pc-1\.0\.0\.tgz$/);
      assert.equal(pkgB.dsh.profile.bundles.includes('dsh-better-sidebar'), false);
      assert.equal(pkgB.dsh.profile.bundles.includes('dsh-multi-pc'), true);

      const pendingB = JSON.parse(await fs.readFile(path.join(homeB, 'multi-pc', 'pending-bundles.json'), 'utf8'));
      assert.deepEqual(pendingB, ['dsh-better-sidebar']);

      // Once dsh-better-sidebar exists in node_modules, reconcilePendingBundles promotes it!
      await fs.mkdir(path.join(homeB, 'profiles', 'desktop', 'node_modules', 'dsh-better-sidebar'), { recursive: true });
      await fs.writeFile(
        path.join(homeB, 'profiles', 'desktop', 'node_modules', 'dsh-better-sidebar', 'package.json'),
        JSON.stringify({ name: 'dsh-better-sidebar', version: '0.35.1', dsh: { bundle: { patch: './cordis.patch.yml' } } }),
      );
      const rec = await rtB.syncEngine.reconcilePendingBundles();
      assert.deepEqual(rec.activatedBundles, ['dsh-better-sidebar']);
      assert.deepEqual(rec.unresolvedBundles, []);

      const pkgBAfter = JSON.parse(await fs.readFile(path.join(homeB, 'profiles', 'desktop', 'package.json'), 'utf8'));
      assert.equal(pkgBAfter.dsh.profile.bundles.includes('dsh-better-sidebar'), true);
      await assert.rejects(fs.stat(path.join(homeB, 'multi-pc', 'pending-bundles.json')));
    } finally {
      await rtA.dispose();
      await rtB.dispose();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('merges pnpm-workspace.yaml, detects DSH bundled pnpm runtime, and syncs WorkBuddy auth files', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-pnpm-'));
    try {
      const dshHome = path.join(tmp, 'dsh');
      const rtDir = path.join(dshHome, 'dsh-runtimes', 'dsh-next-primary-runtime', 'dependencies');
      const nodeBinDir = path.join(rtDir, 'node', 'bin');
      const pnpmBinDir = path.join(rtDir, 'pnpm', 'bin');
      await fs.mkdir(nodeBinDir, { recursive: true });
      await fs.mkdir(pnpmBinDir, { recursive: true });
      const nodeFile = path.join(nodeBinDir, process.platform === 'win32' ? 'node.exe' : 'node');
      const pnpmFile = path.join(pnpmBinDir, 'pnpm.mjs');
      await fs.writeFile(nodeFile, 'stub-node');
      await fs.writeFile(pnpmFile, 'stub-pnpm');

      const inv = await resolvePnpmInvocation(dshHome);
      assert.equal(inv.source, 'bundled-runtime');
      assert.equal(inv.command, nodeFile);
      assert.deepEqual(inv.argsPrefix, [pnpmFile]);
      assert.ok(inv.envPatch.PATH.startsWith(nodeBinDir));

      const localWs = [
        'packages:',
        '  - .',
        'nodeLinker: hoisted',
        'allowBuilds:',
        '  esbuild: true',
        '',
      ].join('\n');
      const remoteWs = [
        'packages:',
        '  - .',
        'autoInstallPeers: false',
        'minimumReleaseAgeExclude:',
        '  - dsh-config-manager@0.9.0 || 0.13.0',
        'allowBuilds:',
        '  cloudflared: true',
        '',
      ].join('\n');
      const mergedWs = mergePnpmWorkspaceYaml(localWs, remoteWs);
      assert.match(mergedWs, /nodeLinker: hoisted/);
      assert.match(mergedWs, /autoInstallPeers: false/);
      assert.match(mergedWs, /dsh-config-manager@0\.9\.0 \|\| 0\.13\.0/);
      assert.match(mergedWs, /esbuild: true/);
      assert.match(mergedWs, /cloudflared: true/);

      // WorkBuddy auth files sync under credentials
      const profileDir = path.join(dshHome, 'profiles', 'desktop');
      await fs.mkdir(path.join(dshHome, 'workbuddy-vault', 'global'), { recursive: true });
      await fs.mkdir(path.join(profileDir, '.dsh-workbuddy-connect'), { recursive: true });
      await fs.writeFile(path.join(dshHome, 'workbuddy-vault', 'global', 'acct.json'), '{"ok":true}');
      await fs.writeFile(path.join(profileDir, '.dsh-workbuddy-connect', '.workbuddy-ai-auth.json'), '{"auth":"wb"}');

      const store = new ConfigStore({ dshHome });
      await store.load();
      const engine = new SyncEngine({ configStore: store });
      const manifest = await engine.buildManifest(['credentials']);
      const keys = manifest.items.map(i => i.key);
      assert.ok(keys.includes('credentials/workbuddy-vault/global/acct.json'));
      assert.ok(keys.includes('credentials/workbuddy-connect/.workbuddy-ai-auth.json'));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
