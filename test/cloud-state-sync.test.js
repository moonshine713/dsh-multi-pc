import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promises as fs } from 'node:fs';
import { CloudStateSync } from '../lib/cloud-state-sync.js';
import { ConfigStore } from '../lib/config-store.js';
import { loadOrCreateIdentity } from '../lib/crypto.js';
import { runGitOrThrow } from '../lib/git-runner.js';
import { encodeSessionSlug, resolveCloudSyncDir, resolveMultiPcDir, resolveProfileDir } from '../lib/paths.js';
import { hasZstdSupport, parseSessionLogBuffer } from '../lib/session-codec.js';
import { VaultManager } from '../lib/vault-crypto.js';

function makeSessionBuffer(sessionId, cwd, events = []) {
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
  const text = `${lines.join('\n')}\n`;
  if (hasZstdSupport()) {
    return {
      fileName: 'session.v4.jsonl.zstd',
      buffer: zlib.zstdCompressSync(Buffer.from(text, 'utf8')),
    };
  }
  return {
    fileName: 'session.v4.jsonl',
    buffer: Buffer.from(text, 'utf8'),
  };
}

function makeTurnEvents(startSeq, label) {
  return [
    { seq: startSeq, time: 1797300001000 + startSeq, type: 'session/title', data: { title: `Thread ${label}` } },
    { seq: startSeq + 1, time: 1797300002000 + startSeq, type: 'turn/start', data: { id: `t-${startSeq}` } },
    { seq: startSeq + 2, time: 1797300003000 + startSeq, type: 'user/message', data: { source: { kind: 'user' }, text: `msg ${label}` } },
  ];
}

describe('CloudStateSync ("Chrome Sync" Engine)', () => {
  it('syncs settings, plugins/tarballs, skills, workspaces, portable sessions (append + conflict-fork), and encrypted vault via bare Git repo', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cloud-state-'));
    try {
      const bareStateRepo = path.join(tmp, 'dsh-sync-state.git');
      await runGitOrThrow(['init', '--bare', '-b', 'main', bareStateRepo]);

      const homeA = path.join(tmp, 'pcA-dsh');
      const homeB = path.join(tmp, 'pcB-dsh');
      const wsDirA = path.join(tmp, 'pcA-workspace', 'AppRepo');
      const wsDirB = path.join(tmp, 'pcB-workspace', 'app-repo');
      const defDirA = path.join(homeA, 'default-workspace');
      const defDirB = path.join(homeB, 'default-workspace');
      await fs.mkdir(wsDirA, { recursive: true });
      await fs.mkdir(wsDirB, { recursive: true });
      await fs.mkdir(defDirA, { recursive: true });
      await fs.mkdir(defDirB, { recursive: true });

      const wsId = 'ws-app-001';
      const defWsIdA = 'ws-default-a';
      const defWsIdB = 'ws-default-b';

      // Seed PC A files
      const profileA = resolveProfileDir(homeA, 'desktop');
      const profileB = resolveProfileDir(homeB, 'desktop');
      await fs.mkdir(profileA, { recursive: true });
      await fs.mkdir(profileB, { recursive: true });

      const tarballSrcA = path.join(tmp, 'custom-plugin-1.0.0.tgz');
      await fs.writeFile(tarballSrcA, Buffer.from('fake-tgz-bytes-v1'));
      await fs.writeFile(path.join(profileA, 'package.json'), JSON.stringify({
        name: 'dsh-profile-desktop',
        private: true,
        dependencies: { 'custom-plugin': `file:${tarballSrcA.replace(/\\/g, '/')}` },
        dsh: { profile: { bundles: ['custom-plugin'] } },
      }, null, 2));
      await fs.writeFile(path.join(profileA, 'cordis.patch.yml'), '- id: llm-deepseek\n  model: deepseek-reasoner\n');

      // Excluded files on PC A that MUST NEVER be synced
      await fs.writeFile(path.join(profileA, 'desktop-next.cordis.patch.json'), '{"local":true}');
      await fs.mkdir(path.join(homeA, 'logs'), { recursive: true });
      await fs.writeFile(path.join(homeA, 'logs', 'app.log'), 'secret log');
      await fs.mkdir(path.join(homeA, 'dsh-config-manager'), { recursive: true });
      await fs.writeFile(path.join(homeA, 'dsh-config-manager', 'sync.json'), '{}');
      await fs.writeFile(path.join(homeA, 'desktop-window-state.json'), '{"x":100}');
      await fs.writeFile(path.join(homeA, 'free-search-activity.json'), '{"q":"test"}');
      await fs.writeFile(path.join(homeA, 'config-sync-gh.json'), '{"token":"never"}');

      // Included settings + skill
      await fs.writeFile(path.join(homeA, 'desktop-theme.json'), '{"theme":"dark-neon"}\n');
      await fs.mkdir(path.join(homeA, 'skills', 'my-skill'), { recursive: true });
      await fs.writeFile(path.join(homeA, 'skills', 'my-skill', 'SKILL.md'), '# Skill v1\n');

      // PC A workspace.json & session
      const sessId = 'sess-cloud-01';
      await fs.mkdir(path.join(homeA, 'storages'), { recursive: true });
      await fs.writeFile(path.join(homeA, 'storages', 'workspace.json'), JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: { initialized: true, defaultWorkspaceId: defWsIdA, workspaceIds: [defWsIdA, wsId], archivedSessionIds: [], pinnedSessionIds: [] },
        tables: {
          workspaces: {
            [defWsIdA]: { path: defDirA, title: 'Main', sessionIds: [] },
            [wsId]: { path: wsDirA, title: 'AppRepo', sessionIds: [sessId] },
          },
        },
      }, null, 2));

      const slugA = encodeSessionSlug(wsDirA);
      const s1 = makeSessionBuffer(sessId, wsDirA, makeTurnEvents(1, 'A1'));
      await fs.mkdir(path.join(homeA, 'sessions', slugA, sessId), { recursive: true });
      await fs.writeFile(path.join(homeA, 'sessions', slugA, sessId, s1.fileName), s1.buffer);

      // PC A credentials (contains machine-local device record + portable secret key)
      await fs.writeFile(path.join(homeA, '.credentials.yaml'), [
        'version: 1',
        'records:',
        '  deepseek-account-platform/device: "MACHINE-A-ONLY"',
        '  deepseek-account-platform/default: "PORTABLE-ACCOUNT-A"',
        'refs:',
        '  openai/api-key: "sk-plaintext-secret-must-be-encrypted"',
        '',
      ].join('\n'));
      await fs.writeFile(path.join(homeA, 'storages', 'agy-next-oauth.json'), JSON.stringify({ refresh_token: 'oauth-secret-123' }));

      // Seed PC B initial state (including its own machine-local credential & old theme)
      await fs.mkdir(path.join(homeB, 'storages'), { recursive: true });
      await fs.writeFile(path.join(homeB, 'desktop-theme.json'), '{"theme":"light-default"}\n');
      await fs.writeFile(path.join(homeB, 'storages', 'workspace.json'), JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: { initialized: true, defaultWorkspaceId: defWsIdB, workspaceIds: [defWsIdB, wsId], archivedSessionIds: [], pinnedSessionIds: [] },
        tables: {
          workspaces: {
            [defWsIdB]: { path: defDirB, title: 'Main', sessionIds: [] },
            [wsId]: { path: wsDirB, title: 'AppRepo', sessionIds: [] },
          },
        },
      }, null, 2));
      await fs.writeFile(path.join(homeB, '.credentials.yaml'), [
        'version: 1',
        'records:',
        '  deepseek-account-platform/device: "MACHINE-B-ONLY"',
        '',
      ].join('\n'));

      const cfgA = new ConfigStore({ dshHome: homeA });
      await cfgA.load();
      await cfgA.update((s) => { s.deviceName = 'PC-ALPHA'; });
      const idA = await loadOrCreateIdentity(resolveMultiPcDir(homeA));
      const vaultA = new VaultManager({ dshHome: homeA });
      await vaultA.load();
      const { recoveryKey } = await vaultA.setupNewVault();

      const syncA = new CloudStateSync({
        configStore: cfgA,
        identity: idA,
        vaultManager: vaultA,
        remoteUrlOverride: bareStateRepo,
      });
      await syncA.load();

      const pushReportA = await syncA.syncNow({ reason: 'initial-push' });
      assert.equal(pushReportA.pushed, true);
      assert.ok(pushReportA.exported.includes('sessions/sess-cloud-01/session.v4.jsonl'));

      // Inspect state-repo tree in PC A: verify plain-text session with workspace:<id> CWD,
      // zero plaintext secrets, and zero excluded files!
      const stateRepoSessPath = path.join(resolveCloudSyncDir(homeA), 'state-repo', 'sessions', sessId, 'session.v4.jsonl');
      const repoSessParsed = parseSessionLogBuffer(await fs.readFile(stateRepoSessPath), 'session.v4.jsonl');
      assert.equal(repoSessParsed.header.cwd, `workspace:${wsId}`);

      const repoFilesTree = await runGitOrThrow(['ls-tree', '-r', '--name-only', 'HEAD'], {
        cwd: path.join(resolveCloudSyncDir(homeA), 'state-repo'),
      });
      const committedPaths = repoFilesTree.stdout.trim().split(/\r?\n/);
      assert.ok(!committedPaths.some(p => p.includes('desktop-window-state') || p.includes('logs/') || p.includes('dsh-config-manager') || p.includes('free-search-activity') || p.includes('desktop-next.cordis.patch') || p.includes('config-sync-gh')));
      assert.ok(committedPaths.includes('vault/credentials.yaml.enc.json'));

      const encCredRaw = await fs.readFile(path.join(resolveCloudSyncDir(homeA), 'state-repo', 'vault', 'credentials.yaml.enc.json'), 'utf8');
      assert.equal(encCredRaw.includes('sk-plaintext-secret-must-be-encrypted'), false);
      assert.equal(encCredRaw.includes('MACHINE-A-ONLY'), false);

      // PC B: first sync while vault is locked -> non-vault categories sync & vaultNeedsUnlock=true
      const cfgB = new ConfigStore({ dshHome: homeB });
      await cfgB.load();
      await cfgB.update((s) => { s.deviceName = 'PC-BETA'; });
      const idB = await loadOrCreateIdentity(resolveMultiPcDir(homeB));
      const vaultB = new VaultManager({ dshHome: homeB });
      await vaultB.load();

      const syncB = new CloudStateSync({
        configStore: cfgB,
        identity: idB,
        vaultManager: vaultB,
        remoteUrlOverride: bareStateRepo,
      });
      await syncB.load();

      const pullLockedB = await syncB.syncNow({ reason: 'pcB-first-pull-locked' });
      assert.equal(pullLockedB.vaultNeedsUnlock, true);
      assert.equal(pullLockedB.restartRequired, true);
      assert.ok(pullLockedB.restartReasons.includes('electron-preferences'));
      assert.ok(pullLockedB.restartReasons.includes('plugins'));

      assert.equal(await fs.readFile(path.join(homeB, 'desktop-theme.json'), 'utf8'), '{"theme":"dark-neon"}\n');
      assert.equal(await fs.readFile(path.join(homeB, 'skills', 'my-skill', 'SKILL.md'), 'utf8'), '# Skill v1\n');
      assert.match(await fs.readFile(path.join(profileB, 'cordis.patch.yml'), 'utf8'), /deepseek-reasoner/);

      const hydratedTarball = path.join(resolveCloudSyncDir(homeB), 'synced-plugins', 'custom-plugin-1.0.0.tgz');
      assert.equal(await fs.readFile(hydratedTarball, 'utf8'), 'fake-tgz-bytes-v1');

      // Verify PC B received session rewritten to wsDirB + projcache created + backup saved for desktop-theme.json
      const slugB = encodeSessionSlug(wsDirB);
      const sessFileB = path.join(homeB, 'sessions', slugB, sessId, s1.fileName);
      const parsedSessB = parseSessionLogBuffer(await fs.readFile(sessFileB), s1.fileName);
      assert.equal(parsedSessB.header.cwd, wsDirB);
      const projCacheB = JSON.parse(await fs.readFile(path.join(homeB, 'storages', 'session_projcache', 'sessions', `${sessId}.json`), 'utf8'));
      assert.equal(projCacheB.record.rows.workingDirectory.val, wsDirB);

      const backupsB = await syncB.listBackups();
      assert.ok(backupsB.length >= 1);

      // Unlock Vault on PC B with Recovery Key (reject invalid key first)
      await assert.rejects(() => vaultB.unlockWithRecoveryKey('DSH1-00000000-00000000-00000000-00000000-00000000-00000000-00000000-00000000'));
      await vaultB.unlockWithRecoveryKey(recoveryKey);

      const pullUnlockedB = await syncB.syncNow({ categories: ['vault'], reason: 'pcB-vault-unlock' });
      assert.equal(pullUnlockedB.vaultNeedsUnlock, false);
      const credB = await fs.readFile(path.join(homeB, '.credentials.yaml'), 'utf8');
      assert.match(credB, /sk-plaintext-secret-must-be-encrypted/);
      assert.match(credB, /MACHINE-B-ONLY/);
      assert.equal(credB.includes('MACHINE-A-ONLY'), false);
      assert.match(await fs.readFile(path.join(homeB, 'storages', 'agy-next-oauth.json'), 'utf8'), /oauth-secret-123/);

      // Append-only fast-forward: PC B appends turn 2, syncs, PC A pulls cleanly
      const sBAppend = makeSessionBuffer(sessId, wsDirB, [
        ...makeTurnEvents(1, 'A1'),
        ...makeTurnEvents(10, 'B2'),
      ]);
      await fs.writeFile(sessFileB, sBAppend.buffer);
      await syncB.syncNow({ categories: ['sessions'], reason: 'pcB-append' });

      const pullAppendA = await syncA.syncNow({ categories: ['sessions'], reason: 'pcA-pull-append' });
      assert.equal(pullAppendA.forkedSessions.length, 0);
      const parsedSessA2 = parseSessionLogBuffer(
        await fs.readFile(path.join(homeA, 'sessions', slugA, sessId, s1.fileName)),
        s1.fileName,
      );
      assert.equal(parsedSessA2.rawEventLines.length, 6);

      // Divergent offline turns: A and B append different turns offline -> conflict fork created
      const sADiv = makeSessionBuffer(sessId, wsDirA, [
        ...makeTurnEvents(1, 'A1'),
        ...makeTurnEvents(10, 'B2'),
        ...makeTurnEvents(20, 'A-OFFLINE'),
      ]);
      const sBDiv = makeSessionBuffer(sessId, wsDirB, [
        ...makeTurnEvents(1, 'A1'),
        ...makeTurnEvents(10, 'B2'),
        ...makeTurnEvents(20, 'B-OFFLINE'),
      ]);
      await fs.writeFile(path.join(homeA, 'sessions', slugA, sessId, s1.fileName), sADiv.buffer);
      await fs.writeFile(sessFileB, sBDiv.buffer);

      await syncA.syncNow({ categories: ['sessions'], reason: 'pcA-diverge' });
      const pullDivB = await syncB.syncNow({ categories: ['sessions'], reason: 'pcB-diverge' });
      assert.equal(pullDivB.forkedSessions.length, 1);

      // Local PC B session must remain untouched with B-OFFLINE
      const localAfterDivB = parseSessionLogBuffer(await fs.readFile(sessFileB), s1.fileName);
      assert.ok(localAfterDivB.rawEventLines.some(l => l.includes('B-OFFLINE')));
      // Forked sibling session on PC B must contain A-OFFLINE
      const forkedParsed = parseSessionLogBuffer(
        await fs.readFile(pullDivB.forkedSessions[0].path),
        path.basename(pullDivB.forkedSessions[0].path),
      );
      assert.ok(forkedParsed.rawEventLines.some(l => l.includes('A-OFFLINE')));
      assert.ok(pullDivB.forkedSessions[0].forkedSessionId.startsWith(`${sessId}-conflict-`));

      // Verify backup restore works on PC B
      await syncB.restoreBackup(backupsB[0].id);
      assert.equal(await fs.readFile(path.join(homeB, 'desktop-theme.json'), 'utf8'), '{"theme":"light-default"}\n');

      syncA.dispose();
      syncB.dispose();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
