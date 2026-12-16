import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  checkoutOrCreateBranch,
  commitAndPush,
  compactOrphanHistory,
  createUnpushedBundle,
  detectGitBusyState,
  ensureShadowRepo,
  fetchAndFastForwardBundle,
  fetchBranch,
  inspectGitWorkspace,
  listDirtyAndUntracked,
  redactSecrets,
  runGitOrThrow,
  saveSafetyBackupRef,
} from '../lib/git-runner.js';

describe('git-runner', () => {
  it('redacts tokens and embedded URL credentials from error messages', () => {
    const raw = 'fatal: https://x-access-token:ghp_SuperSecretToken999@github.com/u/r.git failed ghp_Another12345';
    const clean = redactSecrets(raw, ['ghp_SuperSecretToken999']);
    assert.equal(clean.includes('ghp_SuperSecretToken999'), false);
    assert.equal(clean.includes('ghp_Another12345'), false);
  });

  it('detects worktrees, dirty/untracked/deleted files, busy markers, bundles, and shadow hygiene', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-git-runner-'));
    try {
      const originBare = path.join(tmp, 'origin.git');
      const syncBare = path.join(tmp, 'dsh-sync-projects.git');
      const pcA = path.join(tmp, 'pcA-main');
      const pcAWorktree = path.join(tmp, 'pcA-wt');
      const pcB = path.join(tmp, 'pcB-main');
      const shadowDir = path.join(tmp, 'shadow-repo');

      await runGitOrThrow(['init', '--bare', '-b', 'main', originBare]);
      await runGitOrThrow(['init', '--bare', syncBare]);

      // Create initial commit in pcA and push to originBare
      await fs.mkdir(pcA, { recursive: true });
      await runGitOrThrow(['init', '-b', 'main'], { cwd: pcA });
      await runGitOrThrow(['config', 'user.name', 'Test User'], { cwd: pcA });
      await runGitOrThrow(['config', 'user.email', 'test@example.com'], { cwd: pcA });
      await fs.writeFile(path.join(pcA, 'README.md'), 'hello\n');
      await fs.writeFile(path.join(pcA, 'old.txt'), 'remove me\n');
      await runGitOrThrow(['add', '.'], { cwd: pcA });
      await runGitOrThrow(['commit', '-m', 'init'], { cwd: pcA });
      await runGitOrThrow(['remote', 'add', 'origin', originBare], { cwd: pcA });
      await runGitOrThrow(['push', '-u', 'origin', 'main'], { cwd: pcA });

      // Clone pcB from originBare
      await runGitOrThrow(['clone', '-c', 'core.autocrlf=false', '-b', 'main', originBare, pcB]);
      await runGitOrThrow(['config', 'core.autocrlf', 'false'], { cwd: pcB });
      await runGitOrThrow(['config', 'user.name', 'Test User'], { cwd: pcB });
      await runGitOrThrow(['config', 'user.email', 'test@example.com'], { cwd: pcB });

      // Create linked worktree in pcA
      await runGitOrThrow(['worktree', 'add', '-b', 'feat-wt', pcAWorktree], { cwd: pcA });
      const wtInfo = await inspectGitWorkspace(pcAWorktree);
      assert.equal(wtInfo.isGitRepo, true);
      assert.equal(wtInfo.isWorktree, true);
      assert.equal(wtInfo.branch, 'feat-wt');

      const mainInfo = await inspectGitWorkspace(pcA);
      assert.equal(mainInfo.isGitRepo, true);
      assert.equal(mainInfo.isWorktree, false);
      assert.equal(mainInfo.unpushedCount, 0);

      // Non-git folder
      const nonGit = path.join(tmp, 'plain-folder');
      await fs.mkdir(nonGit, { recursive: true });
      assert.deepEqual(await inspectGitWorkspace(nonGit), { isGitRepo: false });

      // Busy state detection
      await fs.writeFile(path.join(mainInfo.gitDir, 'MERGE_HEAD'), 'deadbeef\n');
      const busyRes = await detectGitBusyState(mainInfo.gitDir);
      assert.equal(busyRes.busy, true);
      assert.ok(busyRes.reasons.includes('merge-in-progress'));
      await fs.rm(path.join(mainInfo.gitDir, 'MERGE_HEAD'));

      // Unpushed commit + bundle round-trip
      await fs.writeFile(path.join(pcA, 'committed.txt'), 'local commit\n');
      await runGitOrThrow(['add', 'committed.txt'], { cwd: pcA });
      await runGitOrThrow(['commit', '-m', 'unpushed commit'], { cwd: pcA });

      const afterCommitInfo = await inspectGitWorkspace(pcA);
      assert.equal(afterCommitInfo.unpushedCount, 1);

      const bundlePath = path.join(tmp, 'unpushed.bundle');
      const bundleRes = await createUnpushedBundle(pcA, bundlePath);
      assert.equal(bundleRes.created, true);
      assert.equal(bundleRes.count, 1);

      const ffRes = await fetchAndFastForwardBundle(pcB, bundlePath, 'main');
      assert.equal(ffRes.status, 'fast-forwarded');
      assert.ok(ffRes.backupRef?.startsWith('refs/dsh-sync-backup/'));
      assert.equal(await fs.readFile(path.join(pcB, 'committed.txt'), 'utf8'), 'local commit\n');

      // Diverged bundle detection
      await fs.writeFile(path.join(pcB, 'pcB-only.txt'), 'diverge\n');
      await runGitOrThrow(['add', 'pcB-only.txt'], { cwd: pcB });
      await runGitOrThrow(['commit', '-m', 'pcB diverge'], { cwd: pcB });
      const divRes = await fetchAndFastForwardBundle(pcB, bundlePath, 'main');
      assert.equal(divRes.status, 'local-ahead');

      await fs.writeFile(path.join(pcA, 'pcA-only.txt'), 'diverge A\n');
      await runGitOrThrow(['add', 'pcA-only.txt'], { cwd: pcA });
      await runGitOrThrow(['commit', '-m', 'pcA diverge'], { cwd: pcA });
      const bundlePath2 = path.join(tmp, 'unpushed2.bundle');
      await createUnpushedBundle(pcA, bundlePath2);
      const trueDiv = await fetchAndFastForwardBundle(pcB, bundlePath2, 'main');
      assert.equal(trueDiv.status, 'diverged');

      // Dirty/untracked/deleted detection
      await fs.writeFile(path.join(pcA, 'README.md'), 'edited\n');
      await fs.writeFile(path.join(pcA, 'untracked-draft.txt'), 'draft\n');
      await fs.rm(path.join(pcA, 'old.txt'));
      const dirty = await listDirtyAndUntracked(pcA);
      assert.deepEqual(dirty.modifiedOrAdded, ['README.md']);
      assert.deepEqual(dirty.untracked, ['untracked-draft.txt']);
      assert.deepEqual(dirty.deletedTracked, ['old.txt']);

      // Shadow repo hygiene + empty remote fetch + orphan commits + compaction
      await ensureShadowRepo(shadowDir, syncBare, { branch: 'main' });
      const autocrlf = (await runGitOrThrow(['config', '--get', 'core.autocrlf'], { cwd: shadowDir })).stdout.trim();
      const filemode = (await runGitOrThrow(['config', '--get', 'core.filemode'], { cwd: shadowDir })).stdout.trim();
      const longpaths = (await runGitOrThrow(['config', '--get', 'core.longpaths'], { cwd: shadowDir })).stdout.trim();
      assert.equal(autocrlf, 'false');
      assert.equal(filemode, 'false');
      assert.equal(longpaths, 'true');

      const emptyFetch = await fetchBranch(shadowDir, 'origin', 'ws/ws-1');
      assert.equal(emptyFetch.remoteExists, false);

      await checkoutOrCreateBranch(shadowDir, 'ws/ws-1', { orphan: true });
      for (let i = 1; i <= 5; i++) {
        await fs.writeFile(path.join(shadowDir, 'state.json'), JSON.stringify({ step: i }));
        await commitAndPush(shadowDir, 'ws/ws-1', `step ${i}`);
      }
      const fetched = await fetchBranch(shadowDir, 'origin', 'ws/ws-1');
      assert.equal(fetched.remoteExists, true);

      const compact = await compactOrphanHistory(shadowDir, 'ws/ws-1', 3);
      assert.equal(compact.compacted, true);
      assert.equal(compact.previousCount, 5);
      const cnt = (await runGitOrThrow(['rev-list', '--count', 'HEAD'], { cwd: shadowDir })).stdout.trim();
      assert.equal(cnt, '1');
      const stateAfter = JSON.parse(await fs.readFile(path.join(shadowDir, 'state.json'), 'utf8'));
      assert.equal(stateAfter.step, 5);

      const backupRef = await saveSafetyBackupRef(pcA);
      assert.ok(backupRef?.startsWith('refs/dsh-sync-backup/'));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
