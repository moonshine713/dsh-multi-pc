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
import { encodeSessionSlug, resolveCloudSyncDir, resolveMultiPcDir } from '../lib/paths.js';
import { hasZstdSupport, parseSessionLogBuffer } from '../lib/session-codec.js';
import { VaultManager } from '../lib/vault-crypto.js';

function makeLocalSession(sessionId, cwd, title) {
  const header = {
    type: 'session', version: 4, id: sessionId, createdAt: 1797300000000,
    cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard',
  };
  const event = { seq: 1, time: 1797300001000, type: 'session/title', data: { title } };
  const text = `${JSON.stringify(header)}\n${JSON.stringify(event)}\n`;
  return {
    fileName: 'session.v4.jsonl.zstd',
    buffer: hasZstdSupport() ? zlib.zstdCompressSync(Buffer.from(text, 'utf8')) : Buffer.from(text, 'utf8'),
  };
}

async function makeWorkspaceDoc(entries) {
  const [defId, ...rest] = Object.keys(entries);
  return {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      defaultWorkspaceId: defId,
      workspaceIds: Object.keys(entries),
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: { workspaces: entries },
  };
}

async function makeSync(home) {
  const cfg = new ConfigStore({ dshHome: home });
  await cfg.load();
  const identity = await loadOrCreateIdentity(resolveMultiPcDir(home));
  const vault = new VaultManager({ dshHome: home });
  await vault.load();
  const sync = new CloudStateSync({ configStore: cfg, identity, vaultManager: vault, remoteUrlOverride: undefined });
  return { cfg, identity, vault, sync };
}

describe('workspace identity and portable session ownership', () => {
  it('adopts the remote workspace id for a path alias and keeps the session in that workspace', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ws-identity-'));
    try {
      const bare = path.join(tmp, 'state.git');
      await runGitOrThrow(['init', '--bare', '-b', 'main', bare]);
      const homeA = path.join(tmp, 'homeA');
      const homeB = path.join(tmp, 'homeB');
      const wsDirA = path.join(tmp, 'A', 'Project');
      const wsDirB = path.join(tmp, 'B', 'Project');
      const defDirA = path.join(homeA, 'default-workspace');
      const defDirB = path.join(homeB, 'default-workspace');
      for (const d of [wsDirA, wsDirB, defDirA, defDirB]) await fs.mkdir(d, { recursive: true });

      const wsReal = 'ws-canonical';
      const wsAliasB = 'ws-fresh-local-alias';
      const defA = 'ws-default-a';
      const defB = 'ws-default-b';
      const sessionId = 'sess-identity-01';

      await fs.mkdir(path.join(homeA, 'storages'), { recursive: true });
      await fs.writeFile(path.join(homeA, 'storages', 'workspace.json'), JSON.stringify(await makeWorkspaceDoc({
        [defA]: { path: defDirA, title: 'Main', sessionIds: [] },
        [wsReal]: { path: wsDirA, title: 'Project', sessionIds: [sessionId] },
      }), null, 2));
      const s = makeLocalSession(sessionId, wsDirA, 'original');
      await fs.mkdir(path.join(homeA, 'sessions', encodeSessionSlug(wsDirA), sessionId), { recursive: true });
      await fs.writeFile(path.join(homeA, 'sessions', encodeSessionSlug(wsDirA), sessionId, s.fileName), s.buffer);

      const pcA = await makeSync(homeA);
      pcA.sync.remoteUrlOverride = bare;
      await pcA.sync.load();
      await pcA.sync.syncNow({ categories: ['sessions', 'workspaces'], reason: 'seed' });

      // PC B already registered the checkout under a freshly generated local id,
      // and project sync hydrated its path, but it has no entry for wsReal yet.
      await fs.mkdir(path.join(homeB, 'storages'), { recursive: true });
      await fs.writeFile(path.join(homeB, 'storages', 'workspace.json'), JSON.stringify(await makeWorkspaceDoc({
        [defB]: { path: defDirB, title: 'Main', sessionIds: [] },
        [wsAliasB]: { path: wsDirB, title: 'Project', sessionIds: [] },
      }), null, 2));
      await fs.mkdir(resolveCloudSyncDir(homeB), { recursive: true });
      await fs.writeFile(path.join(resolveCloudSyncDir(homeB), 'projects-meta.json'), JSON.stringify({
        version: 1,
        workspaces: { [wsReal]: { workspaceId: wsReal, title: 'Project', localPath: wsDirB } },
      }, null, 2));

      const pcB = await makeSync(homeB);
      pcB.sync.remoteUrlOverride = bare;
      await pcB.sync.load();
      await pcB.sync.syncNow({ categories: ['sessions', 'workspaces'], reason: 'first-pull' });

      const docB = JSON.parse(await fs.readFile(path.join(homeB, 'storages', 'workspace.json'), 'utf8'));
      assert.ok(docB.tables.workspaces[wsReal], 'canonical workspace id must be adopted');
      assert.equal(docB.tables.workspaces[wsAliasB], undefined, 'fresh local alias must not linger');
      assert.ok(docB.global.workspaceIds.includes(wsReal));
      assert.ok(!docB.global.workspaceIds.includes(wsAliasB));
      assert.ok(docB.tables.workspaces[wsReal].sessionIds.includes(sessionId));

      const targetFile = path.join(homeB, 'sessions', encodeSessionSlug(wsDirB), sessionId, s.fileName);
      const parsedB = parseSessionLogBuffer(await fs.readFile(targetFile), s.fileName);
      assert.equal(parsedB.header.cwd, wsDirB, 'session must stay in the project, not the default workspace');
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('skips a non-default session when its workspace path is unknown instead of rewriting its cwd to default', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ws-identity-skip-'));
    try {
      const bare = path.join(tmp, 'state.git');
      await runGitOrThrow(['init', '--bare', '-b', 'main', bare]);
      const homeA = path.join(tmp, 'homeA');
      const homeC = path.join(tmp, 'homeC');
      const wsDirA = path.join(tmp, 'A', 'Project');
      const defDirA = path.join(homeA, 'default-workspace');
      const defDirC = path.join(homeC, 'default-workspace');
      for (const d of [wsDirA, defDirA, defDirC]) await fs.mkdir(d, { recursive: true });

      const wsReal = 'ws-canonical';
      const defA = 'ws-default-a';
      const defC = 'ws-default-c';
      const sessionId = 'sess-identity-02';
      await fs.mkdir(path.join(homeA, 'storages'), { recursive: true });
      await fs.writeFile(path.join(homeA, 'storages', 'workspace.json'), JSON.stringify(await makeWorkspaceDoc({
        [defA]: { path: defDirA, title: 'Main', sessionIds: [] },
        [wsReal]: { path: wsDirA, title: 'Project', sessionIds: [sessionId] },
      }), null, 2));
      const s = makeLocalSession(sessionId, wsDirA, 'original');
      await fs.mkdir(path.join(homeA, 'sessions', encodeSessionSlug(wsDirA), sessionId), { recursive: true });
      await fs.writeFile(path.join(homeA, 'sessions', encodeSessionSlug(wsDirA), sessionId, s.fileName), s.buffer);

      const pcA = await makeSync(homeA);
      pcA.sync.remoteUrlOverride = bare;
      await pcA.sync.load();
      await pcA.sync.syncNow({ categories: ['sessions', 'workspaces'], reason: 'seed' });

      await fs.mkdir(path.join(homeC, 'storages'), { recursive: true });
      await fs.writeFile(path.join(homeC, 'storages', 'workspace.json'), JSON.stringify(await makeWorkspaceDoc({
        [defC]: { path: defDirC, title: 'Main', sessionIds: [] },
      }), null, 2));
      const pcC = await makeSync(homeC);
      pcC.sync.remoteUrlOverride = bare;
      await pcC.sync.load();
      const reportC = await pcC.sync.syncNow({ categories: ['sessions', 'workspaces'], reason: 'unresolved-pull' });

      assert.equal(reportC.skipped.length, 1);
      assert.match(reportC.skipped[0].reason, /unresolved portable workspace/);
      const slugC = encodeSessionSlug(defDirC);
      await assert.rejects(() => fs.access(path.join(homeC, 'sessions', slugC, sessionId, s.fileName)));
      const docC = JSON.parse(await fs.readFile(path.join(homeC, 'storages', 'workspace.json'), 'utf8'));
      assert.ok(!(docC.tables.workspaces[defC].sessionIds || []).includes(sessionId));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
