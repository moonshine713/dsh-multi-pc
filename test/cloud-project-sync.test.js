import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { CloudProjectSync } from '../lib/cloud-project-sync.js';
import { ConfigStore } from '../lib/config-store.js';
import { loadOrCreateIdentity } from '../lib/crypto.js';
import { EnvBootstrapManager } from '../lib/env-bootstrap.js';
import { runGitOrThrow } from '../lib/git-runner.js';
import { resolveMultiPcDir } from '../lib/paths.js';
import { VaultManager } from '../lib/vault-crypto.js';

describe('CloudProjectSync (Origin-Relative Delta, Bundle, Worktrees, Conflicts, Snapshot & Agent Deferral)', () => {
  it('syncs dirty edits, untracked, deletions, unpushed.bundle, conflicts, 2 worktrees, agent deferral & encrypted .env without touching origin', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-proj-sync-'));
    try {
      const originBare = path.join(tmp, 'origin.git');
      const syncBare = path.join(tmp, 'dsh-sync-projects.git');
      await runGitOrThrow(['init', '--bare', '-b', 'main', originBare]);
      await runGitOrThrow(['init', '--bare', syncBare]);

      const homeA = path.join(tmp, 'homeA');
      const homeB = path.join(tmp, 'homeB');
      const homeC = path.join(tmp, 'homeC');
      const projA = path.join(tmp, 'pcA-DokanOS');
      const projAWorktree = path.join(tmp, 'pcA-DokanOS-pr-woo');
      const projB = path.join(tmp, 'pcB-DokanOS');
      const projBWorktree = path.join(tmp, 'pcB-DokanOS-pr-woo');

      // Seed initial commit in projA & push to originBare
      await fs.mkdir(path.join(projA, 'src'), { recursive: true });
      await runGitOrThrow(['init', '-b', 'main'], { cwd: projA });
      await runGitOrThrow(['config', 'core.autocrlf', 'false'], { cwd: projA });
      await runGitOrThrow(['config', 'user.name', 'Dev A'], { cwd: projA });
      await runGitOrThrow(['config', 'user.email', 'a@example.com'], { cwd: projA });
      await fs.writeFile(path.join(projA, '.gitignore'), 'node_modules/\n.env*\n');
      await fs.writeFile(path.join(projA, 'package.json'), '{"name":"dokanos"}\n');
      await fs.writeFile(path.join(projA, 'package-lock.json'), '{"lockfileVersion":3,"v":1}\n');
      await fs.writeFile(path.join(projA, 'src', 'app.ts'), 'export const v = 1;\n');
      await fs.writeFile(path.join(projA, 'src', 'obsolete.ts'), 'delete me\n');
      await runGitOrThrow(['add', '.'], { cwd: projA });
      await runGitOrThrow(['commit', '-m', 'initial'], { cwd: projA });
      await runGitOrThrow(['remote', 'add', 'origin', originBare], { cwd: projA });
      await runGitOrThrow(['push', '-u', 'origin', 'main'], { cwd: projA });

      // Record exact origin refs before ANY cloud sync operations
      const originRefsBefore = (await runGitOrThrow(['ls-remote', originBare])).stdout.trim();

      // Clone projB from originBare & add linked worktree on both PCs
      await runGitOrThrow(['clone', '-c', 'core.autocrlf=false', '-b', 'main', originBare, projB]);
      await runGitOrThrow(['config', 'core.autocrlf', 'false'], { cwd: projB });
      await runGitOrThrow(['config', 'user.name', 'Dev B'], { cwd: projB });
      await runGitOrThrow(['config', 'user.email', 'b@example.com'], { cwd: projB });

      await runGitOrThrow(['worktree', 'add', '-b', 'pr-woo', projAWorktree, 'main'], { cwd: projA });
      await runGitOrThrow(['worktree', 'add', '-b', 'pr-woo', projBWorktree, 'main'], { cwd: projB });

      const wsMainId = 'ws-dokanos-main';
      const wsWtId = 'ws-dokanos-pr-woo';
      const wsSnapId = 'ws-nongit-notes';

      // Configure PC A & PC B workspaces
      const setupPc = async (dshHome, name, wsMap) => {
        await fs.mkdir(path.join(dshHome, 'storages'), { recursive: true });
        await fs.writeFile(path.join(dshHome, 'storages', 'workspace.json'), JSON.stringify({
          unit: { name: 'workspace', version: 2 },
          global: { initialized: true, workspaceIds: Object.keys(wsMap) },
          tables: {
            workspaces: Object.fromEntries(
              Object.entries(wsMap).map(([id, p]) => [id, { path: p, title: path.basename(p), sessionIds: [] }]),
            ),
          },
        }, null, 2));
        const cfg = new ConfigStore({ dshHome });
        await cfg.load();
        await cfg.update((s) => { s.deviceName = name; });
        const identity = await loadOrCreateIdentity(resolveMultiPcDir(dshHome));
        const vault = new VaultManager({ dshHome });
        await vault.load();
        const envBoot = new EnvBootstrapManager({ dshHome });
        await envBoot.load();
        const sync = new CloudProjectSync({
          configStore: cfg,
          identity,
          vaultManager: vault,
          envBootstrap: envBoot,
          remoteUrlOverride: syncBare,
          maxFileBytes: 1024 * 1024, // 1 MiB guardrail for test
        });
        await sync.load();
        return { cfg, vault, envBoot, sync };
      };

      const pcA = await setupPc(homeA, 'PC-ALPHA', {
        [wsMainId]: projA,
        [wsWtId]: projAWorktree,
      });
      const pcB = await setupPc(homeB, 'PC-BETA', {
        [wsMainId]: projB,
        [wsWtId]: projBWorktree,
      });

      // Setup Vault on PC A & unlock on PC B
      const { recoveryKey, meta: vaultMeta } = await pcA.vault.setupNewVault();
      await pcB.vault.unlockWithRecoveryKey(recoveryKey, vaultMeta);
      await pcA.sync.configureProject(wsMainId, { encryptedSecrets: ['.env.local'] });
      await pcB.sync.configureProject(wsMainId, { encryptedSecrets: ['.env.local'] });

      // 1. Make uncommitted edit, untracked file, tracked deletion, ignored node_modules, oversized file, unpushed commit, and .env.local on PC A
      await fs.writeFile(path.join(projA, 'src', 'local-commit.ts'), 'export const committed = true;\n');
      await runGitOrThrow(['add', 'src/local-commit.ts'], { cwd: projA });
      await runGitOrThrow(['commit', '-m', 'unpushed local commit'], { cwd: projA });

      await fs.writeFile(path.join(projA, 'src', 'app.ts'), 'export const v = 2;\n');
      await fs.writeFile(path.join(projA, 'src', 'new-draft.ts'), 'export const draft = 1;\n');
      await fs.rm(path.join(projA, 'src', 'obsolete.ts'));
      await fs.mkdir(path.join(projA, 'node_modules', 'pkg'), { recursive: true });
      await fs.writeFile(path.join(projA, 'node_modules', 'pkg', 'index.js'), 'ignored');
      await fs.writeFile(path.join(projA, 'huge-asset.bin'), Buffer.alloc(1.5 * 1024 * 1024, 65));
      await fs.writeFile(path.join(projA, '.env.local'), 'SECRET_KEY=super-secret-value-999\n');

      // Worktree edit on PC A (distinct from main checkout!)
      await fs.writeFile(path.join(projAWorktree, 'src', 'wt-only.ts'), 'export const wt = "woo";\n');

      const pushA1 = await pcA.sync.syncWorkspaceNow(wsMainId);
      assert.equal(pushA1.pushSummary.pushed, true);
      assert.equal(pushA1.pushSummary.unpushedCommits, 1);
      assert.equal(pushA1.pushSummary.oversizedFiles.length, 1);
      assert.deepEqual(pushA1.pushSummary.encryptedSecrets, ['.env.local']);

      const pushWtA = await pcA.sync.syncWorkspaceNow(wsWtId);
      assert.equal(pushWtA.pushSummary.pushed, true);

      // Verify zero plaintext .env.local secret leaked into dsh-sync-projects cache
      const encSecretRaw = await fs.readFile(
        path.join(homeA, 'cloud-sync', 'projects-cache', wsMainId, 'secrets', '.env.local.enc.json'),
        'utf8',
      );
      assert.equal(encSecretRaw.includes('super-secret-value-999'), false);

      // 2. Test AI agent turn deferral on PC B before pulling wsMainId
      await pcB.sync.handleAgentStatus({ cwd: projB, status: 'running' });
      const deferredRes = await pcB.sync.syncWorkspaceNow(wsMainId, { direction: 'pull' });
      assert.equal(deferredRes.deferred, true);
      assert.equal(deferredRes.reason, 'agent-turn-running');
      assert.equal(await fs.readFile(path.join(projB, 'src', 'app.ts'), 'utf8'), 'export const v = 1;\n');

      // Transition agent to idle -> queued pull drains automatically!
      const drainRes = await pcB.sync.setWorkspaceAgentStatus(wsMainId, 'idle');
      assert.equal(drainRes.drained.length, 1);
      assert.equal(await fs.readFile(path.join(projB, 'src', 'local-commit.ts'), 'utf8'), 'export const committed = true;\n');
      assert.equal(await fs.readFile(path.join(projB, 'src', 'app.ts'), 'utf8'), 'export const v = 2;\n');
      assert.equal(await fs.readFile(path.join(projB, 'src', 'new-draft.ts'), 'utf8'), 'export const draft = 1;\n');
      await assert.rejects(() => fs.stat(path.join(projB, 'src', 'obsolete.ts')));
      await assert.rejects(() => fs.stat(path.join(projB, 'node_modules', 'pkg', 'index.js')));
      await assert.rejects(() => fs.stat(path.join(projB, 'huge-asset.bin')));
      assert.equal(await fs.readFile(path.join(projB, '.env.local'), 'utf8'), 'SECRET_KEY=super-secret-value-999\n');

      // Verify worktree syncs independently on ws/<wsWtId> without polluting projB main checkout!
      await pcB.sync.syncWorkspaceNow(wsWtId);
      assert.equal(await fs.readFile(path.join(projBWorktree, 'src', 'wt-only.ts'), 'utf8'), 'export const wt = "woo";\n');
      await assert.rejects(() => fs.stat(path.join(projB, 'src', 'wt-only.ts')));

      // 3. Test simultaneous conflicting edits on PC A and PC B -> always save conflict copy!
      await fs.writeFile(path.join(projA, 'src', 'app.ts'), 'export const v = "A-CONFLICT";\n');
      await fs.writeFile(path.join(projB, 'src', 'app.ts'), 'export const v = "B-CONFLICT";\n');
      await pcA.sync.syncWorkspaceNow(wsMainId, { direction: 'push' });
      const pullConflictB = await pcB.sync.syncWorkspaceNow(wsMainId);
      assert.equal(pullConflictB.pullSummary.conflicts.length, 1);
      const conflictRel = pullConflictB.pullSummary.conflicts[0].conflictRelPath;
      assert.match(conflictRel, /^src\/app\.conflict-PC-ALPHA-.*\.ts$/);
      assert.equal(await fs.readFile(path.join(projB, 'src', 'app.ts'), 'utf8'), 'export const v = "B-CONFLICT";\n');
      assert.equal(await fs.readFile(path.join(projB, ...conflictRel.split('/')), 'utf8'), 'export const v = "A-CONFLICT";\n');

      // Resolve conflict keeping local on PC B -> syncs resolved B version to PC A
      await pcB.sync.resolveConflict(wsMainId, conflictRel, 'keep-local');
      await assert.rejects(() => fs.stat(path.join(projB, ...conflictRel.split('/'))));

      // 4. Test Clone & Sync Here on fresh PC C (no local repo beforehand!)
      const pcC = await setupPc(homeC, 'PC-GAMMA', {});
      await pcC.vault.unlockWithRecoveryKey(recoveryKey, vaultMeta);
      await pcC.sync.configureProject(wsMainId, { encryptedSecrets: ['.env.local'] });
      const discoveredC = await pcC.sync.discoverCloudWorkspaces();
      assert.ok(discoveredC.some(p => p.workspaceId === wsMainId && p.hasCloudBranch && !p.hydratedLocally));

      const cloneTargetC = path.join(tmp, 'pcC-cloned-DokanOS');
      const clonedRes = await pcC.sync.cloneAndSyncWorkspace(wsMainId, { targetDir: cloneTargetC });
      assert.equal(clonedRes.ok, true);
      assert.equal(await fs.readFile(path.join(cloneTargetC, 'src', 'local-commit.ts'), 'utf8'), 'export const committed = true;\n');
      assert.equal(await fs.readFile(path.join(cloneTargetC, '.env.local'), 'utf8'), 'SECRET_KEY=super-secret-value-999\n');
      assert.ok(clonedRes.bootstrap.packageManagers.some(pm => pm.lockfile === 'package-lock.json'));

      // 5. Non-Git Snapshot mode sync PC A -> PC B
      const snapDirA = path.join(tmp, 'pcA-notes');
      const snapDirB = path.join(tmp, 'pcB-notes');
      await fs.mkdir(snapDirA, { recursive: true });
      await fs.mkdir(snapDirB, { recursive: true });
      await fs.writeFile(path.join(snapDirA, 'todo.md'), '- ship v2\n');
      await pcA.cfg.setWorkspaceMapping(wsSnapId, snapDirA);
      await pcA.sync.configureProject(wsSnapId, { mode: 'snapshot' });
      await pcA.sync.syncWorkspaceNow(wsSnapId, { mode: 'snapshot' });

      await pcB.cfg.setWorkspaceMapping(wsSnapId, snapDirB);
      await pcB.sync.configureProject(wsSnapId, { mode: 'snapshot' });
      await pcB.sync.syncWorkspaceNow(wsSnapId, { mode: 'snapshot' });
      assert.equal(await fs.readFile(path.join(snapDirB, 'todo.md'), 'utf8'), '- ship v2\n');

      // 6. CRITICAL ASSERTION: project origin.git refs NEVER touched by auto-sync!
      const originRefsAfter = (await runGitOrThrow(['ls-remote', originBare])).stdout.trim();
      assert.equal(originRefsAfter, originRefsBefore);

      pcA.sync.dispose();
      pcB.sync.dispose();
      pcC.sync.dispose();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
