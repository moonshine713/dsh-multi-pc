import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { ConfigStore } from '../lib/config-store.js';
import { SyncEngine } from '../lib/sync-engine.js';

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
});
