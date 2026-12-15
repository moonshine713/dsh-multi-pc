import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { ConfigStore } from '../lib/config-store.js';
import { RemoteFsService } from '../lib/remote-fs.js';

describe('RemoteFsService', () => {
  it('supports browse, read, write, edit, search, rename, delete, read-only, and conflict checks', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-rfs-'));
    try {
      const dshHome = path.join(tmp, 'dsh');
      const projDir = path.join(tmp, 'my-proj');
      await fs.mkdir(path.join(dshHome, 'storages'), { recursive: true });
      await fs.mkdir(path.join(projDir, 'src'), { recursive: true });
      await fs.writeFile(path.join(projDir, 'src', 'app.js'), 'const a = 1;\nconst b = 2;\nconst c = 1;\n');
      await fs.writeFile(
        path.join(dshHome, 'storages', 'workspace.json'),
        JSON.stringify({
          tables: {
            workspaces: {
              'ws-abcdef': { path: projDir, title: 'MyProj', sessionIds: [] },
            },
          },
        }),
      );

      const store = new ConfigStore({ dshHome });
      await store.load();
      const rfs = new RemoteFsService({ configStore: store });

      const projects = await rfs.listProjects();
      assert.equal(projects.length, 1);
      const pid = projects[0].id;

      const list = await rfs.listDir({ projectId: pid, depth: 2 });
      assert.ok(list.entries.some(e => e.relPath === 'src/app.js'));

      const read = await rfs.readFile({ projectId: pid, relPath: 'src/app.js', offset: 2, limit: 1 });
      assert.equal(read.content, 'const b = 2;');
      assert.equal(read.lineCount, 4);

      // Optimistic conflict guard
      await assert.rejects(
        () => rfs.writeFile({ projectId: pid, relPath: 'src/app.js', content: 'x', expectedSha256: 'deadbeef' }),
        /changed on disk/,
      );

      // Edit single match vs ambiguous match
      await assert.rejects(
        () => rfs.editFile({ projectId: pid, relPath: 'src/app.js', oldText: '= 1', newText: '= 9' }),
        /matched 2 times/,
      );
      const edited = await rfs.editFile({
        projectId: pid,
        relPath: 'src/app.js',
        oldText: 'const b = 2;',
        newText: 'const b = 42;',
        expectedSha256: read.sha256,
      });
      assert.equal(edited.replacements, 1);

      const search = await rfs.searchFiles({ projectId: pid, query: '42' });
      assert.equal(search.matches.length, 1);
      assert.equal(search.matches[0].relPath, 'src/app.js');

      await rfs.mkdir({ projectId: pid, relPath: 'docs' });
      await rfs.writeFile({ projectId: pid, relPath: 'docs/a.md', content: 'hi' });
      await rfs.renamePath({ projectId: pid, fromPath: 'docs/a.md', toPath: 'docs/b.md' });
      const st = await rfs.stat({ projectId: pid, relPath: 'docs/b.md' });
      assert.equal(st.exists, true);

      // Read-only enforcement
      await store.setProjectReadOnly(pid, true);
      await assert.rejects(
        () => rfs.writeFile({ projectId: pid, relPath: 'docs/b.md', content: 'nope' }),
        /read-only/,
      );
      await store.setProjectReadOnly(pid, false);

      await rfs.deletePath({ projectId: pid, relPath: 'docs', recursive: true });
      const stAfter = await rfs.stat({ projectId: pid, relPath: 'docs/b.md' });
      assert.equal(stAfter.exists, false);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
