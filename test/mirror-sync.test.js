import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { ConfigStore } from '../lib/config-store.js';
import { MirrorSyncService, scanDirectoryTree } from '../lib/mirror-sync.js';

describe('MirrorSyncService', () => {
  it('respects .gitignore and computes accurate 3-way diff plans', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-mir-'));
    try {
      const dshHome = path.join(tmp, 'dsh');
      const dir = path.join(tmp, 'proj');
      await fs.mkdir(path.join(dir, 'node_modules', 'x'), { recursive: true });
      await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
      await fs.mkdir(path.join(dir, 'src'), { recursive: true });
      await fs.writeFile(path.join(dir, '.gitignore'), 'dist/\n*.log\n');
      await fs.writeFile(path.join(dir, 'node_modules', 'x', 'a.js'), 'ignored');
      await fs.writeFile(path.join(dir, 'dist', 'bundle.js'), 'ignored');
      await fs.writeFile(path.join(dir, 'debug.log'), 'ignored');
      await fs.writeFile(path.join(dir, 'src', 'index.js'), 'ok');

      const scanned = await scanDirectoryTree(dir);
      assert.deepEqual(Object.keys(scanned).sort(), ['.gitignore', 'src/index.js']);

      const store = new ConfigStore({ dshHome });
      await store.load();
      const mirror = new MirrorSyncService({ configStore: store, peerServer: null });

      const plan = mirror.computePlan({
        snapshot: {
          'a.txt': { sha256: '1', size: 1, mtimeMs: 1 },
          'b.txt': { sha256: '2', size: 1, mtimeMs: 1 },
          'c.txt': { sha256: '3', size: 1, mtimeMs: 1 },
          'd.txt': { sha256: '4', size: 1, mtimeMs: 1 },
        },
        localFiles: {
          'a.txt': { sha256: '1-local-edit', size: 2, mtimeMs: 2 }, // push
          'b.txt': { sha256: '2', size: 1, mtimeMs: 1 }, // unchanged locally
          // c.txt deleted locally -> deleteRemote
          'd.txt': { sha256: '4-local', size: 2, mtimeMs: 2 }, // conflict
          'local-new.txt': { sha256: '9', size: 1, mtimeMs: 2 }, // push
        },
        remoteFiles: {
          'a.txt': { sha256: '1', size: 1, mtimeMs: 1 },
          'b.txt': { sha256: '2-remote-edit', size: 2, mtimeMs: 2 }, // pull
          'c.txt': { sha256: '3', size: 1, mtimeMs: 1 },
          'd.txt': { sha256: '4-remote', size: 2, mtimeMs: 2 }, // conflict
          'remote-new.txt': { sha256: '8', size: 1, mtimeMs: 2 }, // pull
        },
        direction: 'both',
      });

      assert.deepEqual(plan.push.map(x => x.relPath).sort(), ['a.txt', 'local-new.txt']);
      assert.deepEqual(plan.pull.map(x => x.relPath).sort(), ['b.txt', 'remote-new.txt']);
      assert.deepEqual(plan.deleteRemote.map(x => x.relPath), ['c.txt']);
      assert.deepEqual(plan.conflicts.map(x => x.relPath), ['d.txt']);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
