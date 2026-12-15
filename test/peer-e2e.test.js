import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { WebSocket } from 'ws';
import { createMultiPcRuntime } from '../lib/index.js';

describe('2-PC E2EE WebSocket peer integration', () => {
  it('rejects unauthenticated peers and allows paired E2EE RPC & terminal streaming', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-e2e-'));
    const homeA = path.join(tmp, 'a');
    const homeB = path.join(tmp, 'b');
    const projB = path.join(tmp, 'proj-b');
    await fs.mkdir(projB, { recursive: true });
    await fs.writeFile(path.join(projB, 'index.txt'), 'hello-e2ee');

    const rtA = await createMultiPcRuntime({ dshHome: homeA, listenPort: 0, lanDiscovery: false });
    const rtB = await createMultiPcRuntime({ dshHome: homeB, listenPort: 0, lanDiscovery: false });

    try {
      const urlB = `ws://127.0.0.1:${rtB.peerServer.getPort()}/ws`;
      await rtB.configStore.addSharedProject({ name: 'ProjB', path: projB });

      // Unpaired connection with wrong/missing hello must fail
      await assert.rejects(async () => {
        const ws = new WebSocket(urlB);
        await new Promise((resolve, reject) => {
          ws.once('open', () => {
            ws.send(JSON.stringify({ t: 'hello', v: 1, deviceId: 'fake', pubKey: 'bad' }));
          });
          ws.once('close', (code) => reject(new Error(`closed:${code}`)));
          ws.once('error', reject);
        });
      });

      // Pair with valid invite
      const inv = rtB.peerServer.createInvite();
      const peer = await rtA.peerServer.pairWithInvite(inv.token, urlB);
      assert.equal(peer.online, true);

      // Verify remote FS read over E2EE
      const projects = await rtA.peerServer.callPeer(rtB.identity.deviceId, 'fs.listProjects', {});
      assert.equal(projects.length, 1);
      const file = await rtA.peerServer.callPeer(rtB.identity.deviceId, 'fs.readFile', {
        projectId: projects[0].id,
        relPath: 'index.txt',
      });
      assert.equal(file.content, 'hello-e2ee');

      // Verify interactive terminal create + write + stream event + kill
      const events = [];
      const off = rtA.peerServer.onPeerEvent((_pid, topic, payload) => {
        events.push({ topic, payload });
      });
      const term = await rtA.peerServer.callPeer(rtB.identity.deviceId, 'term.create', {
        projectId: projects[0].id,
      });
      assert.ok(term.termId);
      await rtA.peerServer.callPeer(rtB.identity.deviceId, 'term.write', {
        termId: term.termId,
        input: 'echo DSH_TERM_OK\n',
      });
      await new Promise((resolve) => {
        const start = Date.now();
        const check = setInterval(() => {
          const all = events.filter(e => e.topic === 'terminal/data').map(e => e.payload.data).join('');
          if (all.includes('DSH_TERM_OK') || Date.now() - start > 5000) {
            clearInterval(check);
            resolve();
          }
        }, 50);
      });
      const joined = events.filter(e => e.topic === 'terminal/data').map(e => e.payload.data).join('');
      assert.ok(joined.includes('DSH_TERM_OK'), `Expected terminal stream output, got: ${joined}`);
      await rtA.peerServer.callPeer(rtB.identity.deviceId, 'term.kill', { termId: term.termId });
      off();
    } finally {
      await rtA.dispose();
      await rtB.dispose();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
