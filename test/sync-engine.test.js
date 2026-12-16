import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promises as fs } from 'node:fs';
import { ConfigStore } from '../lib/config-store.js';
import { createMultiPcRuntime } from '../lib/index.js';
import { encodeSessionSlug } from '../lib/paths.js';
import {
  buildSessionProjCacheRecord,
  hasZstdSupport,
  isEventPrefix,
  parseSessionLogBuffer,
  parseSessionSyncRelPath,
  rewriteSessionHeaderCwd,
} from '../lib/session-codec.js';
import {
  SyncEngine,
  exportPortableCredentialsYaml,
  mergeCredentialsYaml,
  mergePnpmWorkspaceYaml,
  resolvePnpmInvocation,
} from '../lib/sync-engine.js';

function makeZstdSession(sessionId, cwd, events = []) {
  const header = {
    type: 'session',
    version: 4,
    id: sessionId,
    createdAt: 1797300000000,
    cwd,
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: 'standard',
  };
  const lines = [JSON.stringify(header), ...events.map(e => JSON.stringify(e))];
  return zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8'));
}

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

  it('parses .v4.jsonl.zstd logs, preserves contentSha256 across CWD rewrites, and builds v7 projcache records', () => {
    assert.equal(hasZstdSupport(), true);
    assert.equal(parseSessionSyncRelPath('sessions/--p1--/s.jsonl'), null);
    const relParsed = parseSessionSyncRelPath('sessions/--E-Work-DSH--/session-abc/session.v4.jsonl.zstd');
    assert.deepEqual(relParsed, {
      slug: '--E-Work-DSH--',
      sessionId: 'session-abc',
      fileName: 'session.v4.jsonl.zstd',
      matchKey: 'session:session-abc/session.v4.jsonl.zstd',
    });

    const origCwd = 'E:\\Work\\Remote\\Proj';
    const nextCwd = 'C:\\Users\\PeerB\\.dsh\\multi-pc\\remote-workspaces\\peer\\ws\\Proj';
    const buf = makeZstdSession('session-abc', origCwd, [
      { type: 'turn/start', seq: 1, time: 1797300001000, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 2,
        time: 1797300005000,
        data: { source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: 'hi' }] },
      },
      {
        type: 'session/title',
        seq: 3,
        time: 1797300006000,
        data: {
          title: 'My Real Title',
          messageSeqs: [2],
          source: { kind: 'provider', provider: 'session-title-first-prompt-llm' },
        },
      },
      { type: 'turn/end', seq: 4, time: 1797300007000, data: { turn: 1, reason: { kind: 'completed' } } },
    ]);

    const parsed = parseSessionLogBuffer(buf, 'session.v4.jsonl.zstd');
    assert.ok(parsed);
    assert.equal(parsed.header.id, 'session-abc');
    assert.equal(parsed.header.cwd, origCwd);
    assert.equal(parsed.eventCount, 4);
    assert.equal(parsed.lastSeq, 4);
    assert.equal(parsed.blank, false);
    assert.equal(parsed.lastPromptAt, 1797300005000);
    assert.equal(parsed.lastTitleEvent?.data?.title, 'My Real Title');

    const rewritten = rewriteSessionHeaderCwd(buf, 'session.v4.jsonl.zstd', nextCwd);
    assert.equal(rewritten.changed, true);
    const reparsed = parseSessionLogBuffer(rewritten.buffer, 'session.v4.jsonl.zstd');
    assert.equal(reparsed.header.cwd, nextCwd);
    assert.deepEqual(reparsed.rawEventLines, parsed.rawEventLines);
    assert.equal(reparsed.contentSha256, parsed.contentSha256);

    assert.equal(isEventPrefix(parsed.rawEventLines.slice(0, 2), parsed.rawEventLines), true);
    assert.equal(isEventPrefix(parsed.rawEventLines, parsed.rawEventLines), false);
    assert.equal(isEventPrefix(['{"diff":1}'], parsed.rawEventLines), false);

    const cache = buildSessionProjCacheRecord(reparsed, nextCwd);
    assert.equal(cache.version, 7);
    assert.equal(cache.record.identity.formatVersion, 4);
    assert.equal(cache.record.identity.cwd, nextCwd);
    assert.equal(cache.record.identity.inheritedEventCount, 0);
    assert.equal(cache.record.rows.title.val, 'My Real Title');
    assert.equal(cache.record.rows.titleSnapshot.val.title, 'My Real Title');
    assert.equal(cache.record.rows.sessionListMetadata.val.blank, false);
    assert.equal(cache.record.rows.sessionListMetadata.val.lastPromptAt, 1797300005000);
    assert.equal(cache.record.rows.workingDirectory.val, nextCwd);
    assert.equal(cache.record.rows.workingDirectoryHost.val, null);
  });

  it('syncs remote workspaces as local proxies with titles, unifies default workspace, avoids sync loops, and translates round-trips', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-ws-sync-'));
    const homeA = path.join(tmp, 'homeA');
    const homeB = path.join(tmp, 'homeB');
    const homeC = path.join(tmp, 'homeC');
    const remoteOnlyPath = process.platform === 'win32'
      ? '/Users/dev/remote-only-dsh'
      : 'Z:\\NonExistent\\DSH';
    const defPathA = process.platform === 'win32'
      ? 'C:\\Users\\OtherOwner\\Documents\\deepseek-harness\\default-workspace'
      : '/Users/other/Documents/deepseek-harness/default-workspace';
    const defPathB = path.join(tmp, 'b-home', 'Documents', 'deepseek-harness', 'default-workspace');
    const realProjC = path.join(tmp, 'real-proj-c');

    await fs.mkdir(path.join(homeA, 'sessions', encodeSessionSlug(remoteOnlyPath), 'sess-dsh-1'), { recursive: true });
    await fs.mkdir(path.join(homeA, 'sessions', encodeSessionSlug(defPathA), 'sess-def-1'), { recursive: true });
    await fs.mkdir(path.join(homeA, 'storages'), { recursive: true });
    await fs.mkdir(path.join(homeB, 'storages'), { recursive: true });
    await fs.mkdir(defPathB, { recursive: true });
    await fs.mkdir(path.join(homeC, 'storages'), { recursive: true });
    await fs.mkdir(realProjC, { recursive: true });

    const sessDshBuf = makeZstdSession('sess-dsh-1', remoteOnlyPath, [
      { type: 'turn/start', seq: 1, time: 1797300001000, data: { turn: 1 } },
      { type: 'user/message', seq: 2, time: 1797300002000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
      { type: 'session/title', seq: 3, time: 1797300003000, data: { title: 'Multi-PC Workspace Test', messageSeqs: [2], source: { kind: 'fallback' } } },
      { type: 'turn/end', seq: 4, time: 1797300004000, data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    const sessDefBuf = makeZstdSession('sess-def-1', defPathA, [
      { type: 'turn/start', seq: 1, time: 1797300010000, data: { turn: 1 } },
      { type: 'user/message', seq: 2, time: 1797300011000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'default chat' }] } },
      { type: 'session/title', seq: 3, time: 1797300012000, data: { title: 'Default Chat', messageSeqs: [2], source: { kind: 'fallback' } } },
      { type: 'turn/end', seq: 4, time: 1797300013000, data: { turn: 1, reason: { kind: 'completed' } } },
    ]);

    await fs.writeFile(
      path.join(homeA, 'sessions', encodeSessionSlug(remoteOnlyPath), 'sess-dsh-1', 'session.v4.jsonl.zstd'),
      sessDshBuf,
    );
    await fs.writeFile(
      path.join(homeA, 'sessions', encodeSessionSlug(defPathA), 'sess-def-1', 'session.v4.jsonl.zstd'),
      sessDefBuf,
    );
    await fs.writeFile(
      path.join(homeA, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: {
          initialized: true,
          defaultWorkspaceId: 'ws-a-def',
          workspaceIds: ['ws-a-dsh', 'ws-a-def'],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
        tables: {
          workspaces: {
            'ws-a-dsh': { path: remoteOnlyPath, title: 'DSH', sessionIds: ['sess-dsh-1'] },
            'ws-a-def': { path: defPathA, title: 'default-workspace', sessionIds: ['sess-def-1'] },
          },
        },
      }, null, 2),
    );
    await fs.writeFile(
      path.join(homeB, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: {
          initialized: true,
          defaultWorkspaceId: 'ws-b-def',
          workspaceIds: ['ws-b-def'],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
        tables: {
          workspaces: {
            'ws-b-def': { path: defPathB, title: 'default-workspace', sessionIds: [] },
          },
        },
      }, null, 2),
    );
    await fs.writeFile(
      path.join(homeC, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: {
          initialized: true,
          workspaceIds: ['ws-c-real'],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
        tables: {
          workspaces: {
            'ws-c-real': { path: realProjC, title: 'RealC', sessionIds: [] },
          },
        },
      }, null, 2),
    );

    const rtA = await createMultiPcRuntime({ dshHome: homeA, listenPort: 0, lanDiscovery: false });
    const rtB = await createMultiPcRuntime({ dshHome: homeB, listenPort: 0, lanDiscovery: false });
    const rtC = await createMultiPcRuntime({ dshHome: homeC, listenPort: 0, lanDiscovery: false });

    try {
      await rtA.configStore.update((s) => {
        s.deviceName = 'PC-Alpha';
        s.sharedProjects.push({
          id: 'dsh-ws-a',
          workspaceId: 'ws-a-dsh',
          name: 'DSH',
          path: remoteOnlyPath,
          readOnly: false,
          autoDiscovered: false,
        });
      });
      await rtB.configStore.update(s => { s.deviceName = 'PC-Beta'; });
      await rtC.configStore.update(s => { s.deviceName = 'PC-Gamma'; });

      const invA = rtA.peerServer.createInvite();
      await rtB.peerServer.pairWithInvite(invA.token, `ws://127.0.0.1:${rtA.peerServer.getPort()}/ws`);

      // 1. PC-B pulls settings + sessions from PC-A
      const pullRes = await rtB.syncEngine.syncWithPeer(rtB.peerServer, rtA.identity.deviceId, {
        direction: 'pull',
        categories: ['settings', 'sessions'],
        installPlugins: false,
      });
      assert.equal(pullRes.results.errors.length, 0);

      // Verify remote workspace was materialized as a real proxy dir and NOT dropped
      const rwList = rtB.configStore.getRemoteWorkspaces();
      assert.equal(rwList.length, 1);
      const proxyDir = rwList[0].localPath;
      assert.equal((await fs.stat(proxyDir)).isDirectory(), true);
      assert.equal(rtB.configStore.isRemoteWorkspaceStubPath(proxyDir), true);

      const wsB = JSON.parse(await fs.readFile(path.join(homeB, 'storages', 'workspace.json'), 'utf8'));
      const proxyWsEntry = Object.values(wsB.tables.workspaces).find(w => w.path.toLowerCase() === proxyDir.toLowerCase());
      assert.ok(proxyWsEntry, 'Remote proxy workspace must be in workspace.json');
      assert.ok(proxyWsEntry.sessionIds.includes('sess-dsh-1'));
      assert.match(proxyWsEntry.title, /DSH \(PC-Alpha\)/);

      // Verify session file moved to proxy slug, header.cwd rewritten, and projcache hydrated
      const syncedDshPath = path.join(homeB, 'sessions', encodeSessionSlug(proxyDir), 'sess-dsh-1', 'session.v4.jsonl.zstd');
      const parsedB = parseSessionLogBuffer(await fs.readFile(syncedDshPath), 'session.v4.jsonl.zstd');
      assert.equal(parsedB.header.cwd, proxyDir);

      const cacheB = JSON.parse(await fs.readFile(path.join(homeB, 'storages', 'session_projcache', 'sessions', 'sess-dsh-1.json'), 'utf8'));
      assert.equal(cacheB.version, 7);
      assert.equal(cacheB.record.identity.cwd, proxyDir);
      assert.equal(cacheB.record.rows.title.val, 'Multi-PC Workspace Test');

      // Verify proxy stub is NOT auto-shared in PC-B's sharedProjects
      const sharedB = await rtB.configStore.refreshDiscoveredProjects();
      assert.equal(sharedB.some(p => p.path.toLowerCase() === proxyDir.toLowerCase()), false);

      // Verify default-workspace session unified into PC-B's existing default-workspace
      assert.equal(Object.keys(wsB.tables.workspaces).length, 2); // default-workspace + DSH proxy
      assert.ok(wsB.tables.workspaces['ws-b-def'].sessionIds.includes('sess-def-1'));
      const syncedDefPath = path.join(homeB, 'sessions', encodeSessionSlug(defPathB), 'sess-def-1', 'session.v4.jsonl.zstd');
      const parsedDefB = parseSessionLogBuffer(await fs.readFile(syncedDefPath), 'session.v4.jsonl.zstd');
      assert.equal(parsedDefB.header.cwd, defPathB);
      const cacheDefB = JSON.parse(await fs.readFile(path.join(homeB, 'storages', 'session_projcache', 'sessions', 'sess-def-1.json'), 'utf8'));
      assert.equal(cacheDefB.record.rows.title.val, 'Default Chat');

      // 2. Immediate second Two-Way Sync must find ZERO session diffs (no sync loop!)
      const secondDry = await rtB.syncEngine.syncWithPeer(rtB.peerServer, rtA.identity.deviceId, {
        direction: 'both',
        categories: ['sessions'],
        dryRun: true,
      });
      assert.equal(secondDry.diff.pull.length, 0);
      assert.equal(secondDry.diff.push.length, 0);

      // 3. Round-trip push from a remote proxy on PC-B back to PC-C's real native directory realProjC
      const proxyForC = await rtB.syncEngine.ensureLocalWorkspaceForRemote({
        peerId: rtC.identity.deviceId,
        peerName: 'PC-Gamma',
        remotePath: realProjC,
        remoteWorkspaceId: 'ws-c-real',
        title: 'RealC',
      });
      // Since realProjC exists on disk in this single-host test, test stub push explicitly via upsertRemoteWorkspace + stub folder
      const stubDirForC = path.join(rtB.configStore.getRemoteWorkspacesDir(), 'gamma', 'ws-c-real', 'RealC');
      await fs.mkdir(stubDirForC, { recursive: true });
      const realStubDirForC = await fs.realpath(stubDirForC);
      await rtB.configStore.upsertRemoteWorkspace({
        localPath: realStubDirForC,
        peerId: rtC.identity.deviceId,
        peerName: 'PC-Gamma',
        remoteWorkspaceId: 'ws-c-real',
        remoteProjectId: 'realc-ws-c-re',
        remotePath: realProjC,
        title: 'RealC',
        displayTitle: 'RealC (PC-Gamma)',
        isStub: true,
      });
      assert.ok(proxyForC);
      const newSessOnB = makeZstdSession('sess-from-b', realStubDirForC, [
        { type: 'turn/start', seq: 1, time: 1797300020000, data: { turn: 1 } },
        { type: 'user/message', seq: 2, time: 1797300021000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'from B' }] } },
        { type: 'session/title', seq: 3, time: 1797300022000, data: { title: 'Created On PC-B', messageSeqs: [2], source: { kind: 'fallback' } } },
        { type: 'turn/end', seq: 4, time: 1797300023000, data: { turn: 1, reason: { kind: 'completed' } } },
      ]);
      await fs.mkdir(path.join(homeB, 'sessions', encodeSessionSlug(realStubDirForC), 'sess-from-b'), { recursive: true });
      await fs.writeFile(
        path.join(homeB, 'sessions', encodeSessionSlug(realStubDirForC), 'sess-from-b', 'session.v4.jsonl.zstd'),
        newSessOnB,
      );

      const invC = rtC.peerServer.createInvite();
      await rtB.peerServer.pairWithInvite(invC.token, `ws://127.0.0.1:${rtC.peerServer.getPort()}/ws`);
      const pushRes = await rtB.syncEngine.syncWithPeer(rtB.peerServer, rtC.identity.deviceId, {
        direction: 'push',
        categories: ['settings', 'sessions'],
        installPlugins: false,
      });
      assert.equal(pushRes.results.errors.length, 0);

      const realRealProjC = await fs.realpath(realProjC);
      const cSessPath = path.join(homeC, 'sessions', encodeSessionSlug(realRealProjC), 'sess-from-b', 'session.v4.jsonl.zstd');
      const parsedC = parseSessionLogBuffer(await fs.readFile(cSessPath), 'session.v4.jsonl.zstd');
      assert.equal(parsedC.header.cwd, realRealProjC);
      const cacheC = JSON.parse(await fs.readFile(path.join(homeC, 'storages', 'session_projcache', 'sessions', 'sess-from-b.json'), 'utf8'));
      assert.equal(cacheC.record.identity.cwd, realRealProjC);
      assert.equal(cacheC.record.rows.title.val, 'Created On PC-B');
      assert.equal(rtC.configStore.findRemoteWorkspaceByLocalPath(realRealProjC), null);
      assert.equal(rtC.configStore.getRemoteWorkspaces().some(r => r.remotePath === realProjC), false);

      // 4. Append a turn to sess-from-b on PC-B and Two-Way Sync to PC-C -> eventCount wins & CWD stays realRealProjC
      const extendedOnB = makeZstdSession('sess-from-b', realStubDirForC, [
        { type: 'turn/start', seq: 1, time: 1797300020000, data: { turn: 1 } },
        { type: 'user/message', seq: 2, time: 1797300021000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'from B' }] } },
        { type: 'session/title', seq: 3, time: 1797300022000, data: { title: 'Created On PC-B', messageSeqs: [2], source: { kind: 'fallback' } } },
        { type: 'turn/end', seq: 4, time: 1797300023000, data: { turn: 1, reason: { kind: 'completed' } } },
        { type: 'turn/start', seq: 5, time: 1797300030000, data: { turn: 2 } },
        { type: 'turn/end', seq: 6, time: 1797300031000, data: { turn: 2, reason: { kind: 'completed' } } },
      ]);
      await fs.writeFile(
        path.join(homeB, 'sessions', encodeSessionSlug(realStubDirForC), 'sess-from-b', 'session.v4.jsonl.zstd'),
        extendedOnB,
      );
      const twoWayRes = await rtB.syncEngine.syncWithPeer(rtB.peerServer, rtC.identity.deviceId, {
        direction: 'both',
        categories: ['sessions'],
        installPlugins: false,
      });
      assert.equal(twoWayRes.results.errors.length, 0);
      const parsedCAfter = parseSessionLogBuffer(await fs.readFile(cSessPath), 'session.v4.jsonl.zstd');
      assert.equal(parsedCAfter.eventCount, 6);
      assert.equal(parsedCAfter.header.cwd, realRealProjC);
    } finally {
      await rtA.dispose();
      await rtB.dispose();
      await rtC.dispose();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('repairs pre-existing v1.0.1 broken orphan sessions via reconcileSyncedWorkspaces', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-repair-'));
    try {
      const dshHome = path.join(tmp, 'dsh');
      const defDir = path.join(tmp, 'user', 'Documents', 'deepseek-harness', 'default-workspace');
      await fs.mkdir(defDir, { recursive: true });
      await fs.mkdir(path.join(dshHome, 'storages'), { recursive: true });
      await fs.writeFile(
        path.join(dshHome, 'storages', 'workspace.json'),
        JSON.stringify({
          unit: { name: 'workspace', version: 2 },
          global: { initialized: true, defaultWorkspaceId: 'ws-local-def', workspaceIds: ['ws-local-def'], archivedSessionIds: [], pinnedSessionIds: [] },
          tables: { workspaces: { 'ws-local-def': { path: defDir, title: 'default-workspace', sessionIds: [] } } },
        }),
      );

      const orphanProjPath = process.platform === 'win32'
        ? '/Users/orphan/dev/orphan-app'
        : 'Z:\\Missing\\OrphanApp';
      const orphanDefPath = process.platform === 'win32'
        ? 'C:\\Users\\Shaikat\\Documents\\deepseek-harness\\default-workspace'
        : '/Users/Shaikat/Documents/deepseek-harness/default-workspace';

      const orphanSlug1 = encodeSessionSlug(orphanProjPath);
      const orphanSlug2 = encodeSessionSlug(orphanDefPath);
      await fs.mkdir(path.join(dshHome, 'sessions', orphanSlug1, 'sess-orphan-1'), { recursive: true });
      await fs.mkdir(path.join(dshHome, 'sessions', orphanSlug2, 'sess-def-orphan'), { recursive: true });

      await fs.writeFile(
        path.join(dshHome, 'sessions', orphanSlug1, 'sess-orphan-1', 'session.v4.jsonl.zstd'),
        makeZstdSession('sess-orphan-1', orphanProjPath, [
          { type: 'turn/start', seq: 1, time: 1797300001000, data: { turn: 1 } },
          { type: 'session/title', seq: 2, time: 1797300002000, data: { title: 'Orphan Session Title', messageSeqs: [], source: { kind: 'fallback' } } },
        ]),
      );
      await fs.writeFile(
        path.join(dshHome, 'sessions', orphanSlug2, 'sess-def-orphan', 'session.v4.jsonl.zstd'),
        makeZstdSession('sess-def-orphan', orphanDefPath, [
          { type: 'turn/start', seq: 1, time: 1797300003000, data: { turn: 1 } },
          { type: 'session/title', seq: 2, time: 1797300004000, data: { title: 'Orphan Default Chat', messageSeqs: [], source: { kind: 'fallback' } } },
        ]),
      );

      const store = new ConfigStore({ dshHome });
      await store.load();
      const engine = new SyncEngine({ configStore: store });
      const report = await engine.reconcileSyncedWorkspaces();

      assert.equal(report.scannedSessions, 2);
      assert.equal(report.sessionsMigrated, 2);
      assert.equal(report.titlesHydrated, 2);
      assert.equal(report.workspacesRegistered, 1);

      // Stale directories removed
      await assert.rejects(fs.stat(path.join(dshHome, 'sessions', orphanSlug1)));
      await assert.rejects(fs.stat(path.join(dshHome, 'sessions', orphanSlug2)));

      // Both projcache files exist with real titles & matching cwd
      const rw = store.getRemoteWorkspaces()[0];
      assert.ok(rw);
      const cache1 = JSON.parse(await fs.readFile(path.join(dshHome, 'storages', 'session_projcache', 'sessions', 'sess-orphan-1.json'), 'utf8'));
      assert.equal(cache1.record.rows.title.val, 'Orphan Session Title');
      assert.equal(cache1.record.identity.cwd, rw.localPath);

      const realDefDir = await fs.realpath(defDir);
      const cache2 = JSON.parse(await fs.readFile(path.join(dshHome, 'storages', 'session_projcache', 'sessions', 'sess-def-orphan.json'), 'utf8'));
      assert.equal(cache2.record.rows.title.val, 'Orphan Default Chat');
      assert.equal(cache2.record.identity.cwd, realDefDir);

      const wsJson = JSON.parse(await fs.readFile(path.join(dshHome, 'storages', 'workspace.json'), 'utf8'));
      assert.ok(wsJson.tables.workspaces['ws-local-def'].sessionIds.includes('sess-def-orphan'));
      const orphanWs = Object.values(wsJson.tables.workspaces).find(w => w.path === rw.localPath);
      assert.ok(orphanWs && orphanWs.sessionIds.includes('sess-orphan-1'));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
