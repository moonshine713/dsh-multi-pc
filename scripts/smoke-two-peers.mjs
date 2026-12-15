/**
 * End-to-end 2-PC Live Smoke Test:
 * Spawns two completely isolated DSH homes & Multi-PC runtimes (PC-A and PC-B)
 * over real loopback WebSockets with full E2EE handshake, then exercises:
 *   1. Pairing invite creation & mutual E2EE pairing
 *   2. Syncing sessions, plugins, skills, settings, and credentials
 *   3. Browsing, reading, editing, searching, and writing remote project files
 *   4. Running a shell command on PC-B from PC-A
 *   5. Two-way project mirror sync with conflict preservation
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createMultiPcRuntime } from '../lib/index.js';

async function setupMockDshHome(baseDir, label, projectDir) {
  await fs.mkdir(path.join(baseDir, 'sessions', '--demo--'), { recursive: true });
  await fs.mkdir(path.join(baseDir, 'skills', `${label}-skill`), { recursive: true });
  await fs.mkdir(path.join(baseDir, 'profiles', 'desktop'), { recursive: true });
  await fs.mkdir(path.join(baseDir, 'storages'), { recursive: true });
  await fs.mkdir(projectDir, { recursive: true });

  await fs.writeFile(
    path.join(baseDir, 'profiles', 'desktop', 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-desktop',
      private: true,
      dependencies: { [`${label}-plugin`]: '1.0.0' },
      dsh: { profile: { bundles: [`${label}-plugin`] } },
    }, null, 2),
  );
  await fs.writeFile(
    path.join(baseDir, 'profiles', 'desktop', 'cordis.patch.yml'),
    `- insert:\n    - id: ${label}-plugin\n      name: ${label}-plugin\n`,
  );
  await fs.writeFile(path.join(baseDir, 'skills', `${label}-skill`, 'SKILL.md'), `# ${label} skill\n`);
  await fs.writeFile(path.join(baseDir, 'desktop-theme.json'), JSON.stringify({ theme: label }));
  await fs.writeFile(
    path.join(baseDir, 'storages', 'workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { workspaceIds: ['ws-111111'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: {
        workspaces: {
          'ws-111111': { path: projectDir, title: `${label}-project`, sessionIds: [] },
        },
      },
    }),
  );
}

async function main() {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-multi-pc-smoke-'));
  const homeA = path.join(tmpRoot, 'pc-a-dsh');
  const homeB = path.join(tmpRoot, 'pc-b-dsh');
  const projA = path.join(tmpRoot, 'proj-a');
  const projB = path.join(tmpRoot, 'proj-b');

  await setupMockDshHome(homeA, 'alpha', projA);
  await setupMockDshHome(homeB, 'beta', projB);

  // Add session & credential on PC-A, and source files in PC-B's project
  await fs.writeFile(path.join(homeA, 'sessions', '--demo--', 'session-1.jsonl'), '{"type":"init"}\n');
  await fs.writeFile(path.join(homeA, '.credentials.yaml'), 'deepseek:\n  apiKey: sk-smoke-secret\n');
  await fs.writeFile(path.join(projB, 'hello.js'), 'export const msg = "hello from PC-B";\n');

  const rtA = await createMultiPcRuntime({ dshHome: homeA, listenPort: 0, lanDiscovery: false });
  const rtB = await createMultiPcRuntime({ dshHome: homeB, listenPort: 0, lanDiscovery: false });

  try {
    await rtA.configStore.update(s => { s.deviceName = 'PC-Alpha'; });
    await rtB.configStore.update(s => { s.deviceName = 'PC-Beta'; });

    // 1. Pair PC-A -> PC-B using invite token over loopback
    const inviteB = rtB.peerServer.createInvite();
    const peerBUrl = `ws://127.0.0.1:${rtB.peerServer.getPort()}/ws`;
    const paired = await rtA.peerServer.pairWithInvite(inviteB.token, peerBUrl);
    assert.equal(paired.online, true);
    assert.equal(paired.deviceName, 'PC-Beta');
    console.log('1. Paired PC-Alpha <-> PC-Beta over E2EE WebSocket');

    // 2. Sync everything two-way (with installPlugins=false for smoke test)
    const syncRes = await rtA.syncEngine.syncWithPeer(rtA.peerServer, rtB.identity.deviceId, {
      direction: 'both',
      installPlugins: false,
    });
    assert.equal(syncRes.results.errors.length, 0);
    const credOnB = await fs.readFile(path.join(homeB, '.credentials.yaml'), 'utf8');
    assert.match(credOnB, /sk-smoke-secret/);
    const skillOnA = await fs.readFile(path.join(homeA, 'skills', 'beta-skill', 'SKILL.md'), 'utf8');
    assert.match(skillOnA, /beta skill/);
    console.log('2. Synced sessions, plugins, skills, settings & credentials between PC-Alpha & PC-Beta');

    // 3. Remote project browse, read, edit & search from PC-A on PC-B
    const remoteProjects = await rtA.peerServer.callPeer(rtB.identity.deviceId, 'fs.listProjects', {});
    assert.equal(remoteProjects.length, 1);
    const bProjId = remoteProjects[0].id;

    const readRes = await rtA.peerServer.callPeer(rtB.identity.deviceId, 'fs.readFile', {
      projectId: bProjId,
      relPath: 'hello.js',
    });
    assert.match(readRes.content, /hello from PC-B/);

    await rtA.peerServer.callPeer(rtB.identity.deviceId, 'fs.editFile', {
      projectId: bProjId,
      relPath: 'hello.js',
      oldText: 'hello from PC-B',
      newText: 'edited from PC-Alpha',
    });
    const updatedB = await fs.readFile(path.join(projB, 'hello.js'), 'utf8');
    assert.match(updatedB, /edited from PC-Alpha/);

    const searchRes = await rtA.peerServer.callPeer(rtB.identity.deviceId, 'fs.searchFiles', {
      projectId: bProjId,
      query: 'edited from PC-Alpha',
    });
    assert.equal(searchRes.matches.length, 1);
    console.log('3. Remote file read, edit, and search on PC-Beta succeeded');

    // 4. Run a command on PC-Beta in projB
    const cmdRes = await rtA.peerServer.callPeer(rtB.identity.deviceId, 'term.run', {
      projectId: bProjId,
      command: 'node -e "console.log(process.cwd())"',
    });
    assert.equal(cmdRes.exitCode, 0);
    console.log('4. Remote command execution on PC-Beta succeeded');

    // 5. Two-way project mirror sync + conflict test
    const mirror = await rtA.configStore.upsertMirror({
      peerId: rtB.identity.deviceId,
      remoteProjectId: bProjId,
      remoteProjectName: 'beta-project',
      localPath: projA,
      mode: 'manual',
    });
    await rtA.mirrorSync.sync(mirror.id, { direction: 'both' });
    const mirroredFile = await fs.readFile(path.join(projA, 'hello.js'), 'utf8');
    assert.match(mirroredFile, /edited from PC-Alpha/);

    // Induce conflict on both sides
    await fs.writeFile(path.join(projA, 'hello.js'), 'local edit A\n');
    await fs.writeFile(path.join(projB, 'hello.js'), 'remote edit B\n');
    const conflictRes = await rtA.mirrorSync.sync(mirror.id, { direction: 'both' });
    assert.equal(conflictRes.summary.conflicts.length, 1);
    const conflictCopy = path.join(projA, conflictRes.summary.conflicts[0].conflictCopy);
    assert.equal(await fs.readFile(conflictCopy, 'utf8'), 'remote edit B\n');
    console.log('5. Bidirectional mirror sync & conflict preservation succeeded');

    console.log('\nALL SMOKE CHECKS PASSED!');
  } finally {
    await rtA.dispose();
    await rtB.dispose();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
