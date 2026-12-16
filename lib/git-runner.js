/**
 * Safe child-process Git runner for DSH Cloud Sync.
 *
 * - Always uses `execFile('git', ...)` with `shell: false`, `windowsHide: true`, and `GIT_TERMINAL_PROMPT=0`
 * - Enforces cross-OS shadow repo hygiene (`core.autocrlf=false`, `core.filemode=false`, `core.longpaths=true`)
 * - Detects linked worktrees, merge/rebase/index.lock busy states, dirty/untracked/deleted files
 * - Handles `git bundle` creation/fast-forward, safety backup refs, and orphan history compaction
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { toPosixRel } from './paths.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Redact tokens and URL passwords from Git stderr/stdout error strings.
 * @param {string} text
 * @param {string[]} [secrets]
 * @returns {string}
 */
export function redactSecrets(text, secrets = []) {
  let out = String(text || '');
  for (const s of secrets) {
    if (s && typeof s === 'string' && s.length >= 6) {
      out = out.split(s).join('***');
    }
  }
  out = out.replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1***:***@');
  out = out.replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '***');
  return out;
}

/**
 * Execute `git` without a shell.
 * @param {string[]} args
 * @param {{
 *   cwd?: string,
 *   env?: Record<string, string>,
 *   timeoutMs?: number,
 *   maxBuffer?: number,
 *   encoding?: 'utf8' | 'buffer',
 *   secrets?: string[],
 * }} [opts]
 */
export function runGit(args, opts = {}) {
  const encoding = opts.encoding === 'buffer' ? 'buffer' : 'utf8';
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    ...(opts.env || {}),
  };
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd: opts.cwd,
        env,
        timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
        windowsHide: true,
        encoding,
      },
      (err, stdout, stderr) => {
        const secrets = [
          ...(opts.secrets || []),
          ...(env.DSH_GIT_TOKEN ? [env.DSH_GIT_TOKEN] : []),
        ];
        const stderrStr = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || '');
        const stdoutVal = encoding === 'buffer'
          ? (Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout || ''), 'utf8'))
          : String(stdout || '');
        resolve({
          ok: !err,
          exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: stdoutVal,
          stderr: redactSecrets(stderrStr, secrets),
          error: err ? redactSecrets(err.message || String(err), secrets) : null,
        });
      },
    );
  });
}

export async function runGitOrThrow(args, opts = {}) {
  const res = await runGit(args, opts);
  if (!res.ok) {
    const detail = (res.stderr || res.error || `exit ${res.exitCode}`).trim();
    throw new Error(`git ${args[0] || ''} failed: ${detail}`);
  }
  return res;
}

function normPathCompare(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Detect active merge/rebase/cherry-pick/bisect/index.lock state in a Git directory.
 * @param {string} gitDir
 */
export async function detectGitBusyState(gitDir) {
  if (!gitDir) return { busy: false, reasons: [] };
  const markers = [
    ['MERGE_HEAD', 'merge-in-progress'],
    ['REBASE_HEAD', 'rebase-in-progress'],
    ['rebase-merge', 'rebase-merge-in-progress'],
    ['rebase-apply', 'rebase-apply-in-progress'],
    ['CHERRY_PICK_HEAD', 'cherry-pick-in-progress'],
    ['BISECT_LOG', 'bisect-in-progress'],
    ['index.lock', 'index-locked'],
  ];
  const reasons = [];
  for (const [file, reason] of markers) {
    if (existsSync(path.join(gitDir, file))) {
      reasons.push(reason);
    }
  }
  return { busy: reasons.length > 0, reasons };
}

/**
 * Inspect a local directory to detect Git repo metadata, worktree status, origin URL,
 * current branch, HEAD, origin merge-base, unpushed commit count, and busy state.
 * @param {string} dirPath
 */
export async function inspectGitWorkspace(dirPath) {
  const inside = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd: dirPath });
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return { isGitRepo: false };
  }

  const pathsRes = await runGit(['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'], { cwd: dirPath });
  if (!pathsRes.ok) {
    return { isGitRepo: false };
  }
  const [rawTop = '', rawGitDir = '', rawCommonDir = ''] = pathsRes.stdout.trim().split(/\r?\n/);
  const gitTopLevel = path.resolve(dirPath, rawTop.trim());
  const gitDir = path.resolve(dirPath, rawGitDir.trim());
  const gitCommonDir = path.resolve(dirPath, rawCommonDir.trim());
  const isWorktree = normPathCompare(gitDir) !== normPathCompare(gitCommonDir);

  const originRes = await runGit(['remote', 'get-url', 'origin'], { cwd: gitTopLevel });
  const originUrl = originRes.ok ? originRes.stdout.trim() : null;

  let branch = null;
  const branchRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: gitTopLevel });
  if (branchRes.ok) {
    branch = branchRes.stdout.trim();
  } else {
    const symRes = await runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: gitTopLevel });
    if (symRes.ok) branch = symRes.stdout.trim();
  }

  const headRes = await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: gitTopLevel });
  const headSha = headRes.ok ? headRes.stdout.trim() : null;

  let originBaseSha = null;
  let unpushedCount = 0;

  if (headSha && originUrl) {
    if (branch && branch !== 'HEAD') {
      const mb = await runGit(['merge-base', 'HEAD', `refs/remotes/origin/${branch}`], { cwd: gitTopLevel });
      if (mb.ok && mb.stdout.trim()) {
        originBaseSha = mb.stdout.trim();
      }
    }
    if (!originBaseSha) {
      const mbHead = await runGit(['merge-base', 'HEAD', 'refs/remotes/origin/HEAD'], { cwd: gitTopLevel });
      if (mbHead.ok && mbHead.stdout.trim()) {
        originBaseSha = mbHead.stdout.trim();
      }
    }
    if (!originBaseSha) {
      const refsRes = await runGit(['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'], { cwd: gitTopLevel });
      const remoteRefs = refsRes.ok
        ? refsRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
        : [];
      for (const r of remoteRefs) {
        const mb = await runGit(['merge-base', 'HEAD', r], { cwd: gitTopLevel });
        if (mb.ok && mb.stdout.trim()) {
          originBaseSha = mb.stdout.trim();
          break;
        }
      }
    }

    const cntRes = await runGit(['rev-list', '--count', 'HEAD', '--not', '--remotes=origin'], { cwd: gitTopLevel });
    if (cntRes.ok) {
      const n = Number(cntRes.stdout.trim());
      if (Number.isFinite(n)) unpushedCount = n;
    }
  }

  const busyState = await detectGitBusyState(gitDir);

  return {
    isGitRepo: true,
    gitTopLevel,
    gitDir,
    gitCommonDir,
    isWorktree,
    originUrl,
    branch,
    headSha,
    originBaseSha,
    unpushedCount,
    busy: busyState.busy,
    busyReasons: busyState.reasons,
  };
}

/**
 * List modified, untracked (respecting .gitignore), staged, and deleted tracked files.
 * @param {string} projectDir
 * @returns {Promise<{ modifiedOrAdded: string[], untracked: string[], deletedTracked: string[], staged: string[] }>}
 */
export async function listDirtyAndUntracked(projectDir) {
  const statusRes = await runGitOrThrow(
    ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'],
    { cwd: projectDir, encoding: 'buffer' },
  );
  const deletedRes = await runGitOrThrow(
    ['-c', 'core.quotepath=false', 'ls-files', '--deleted', '-z'],
    { cwd: projectDir, encoding: 'buffer' },
  );

  const modifiedOrAdded = new Set();
  const untracked = new Set();
  const deletedTracked = new Set();
  const staged = new Set();

  const rawDeleted = deletedRes.stdout.toString('utf8');
  for (const rel of rawDeleted.split('\0')) {
    const clean = toPosixRel(rel);
    if (clean) deletedTracked.add(clean);
  }

  const tokens = statusRes.stdout.toString('utf8').split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const rel = toPosixRel(entry.slice(3));
    if (!rel) continue;

    let origRel = '';
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origRel = toPosixRel(tokens[i + 1] || '');
      i += 1;
    }

    if (x === '?' && y === '?') {
      untracked.add(rel);
      continue;
    }

    if (x !== ' ' && x !== '?') {
      staged.add(rel);
    }

    if (origRel && x === 'R' && !existsSync(path.join(projectDir, origRel))) {
      deletedTracked.add(origRel);
    }

    const absTarget = path.join(projectDir, rel);
    if (y === 'D' || (x === 'D' && !existsSync(absTarget))) {
      deletedTracked.add(rel);
    } else if (existsSync(absTarget)) {
      modifiedOrAdded.add(rel);
    }
  }

  return {
    modifiedOrAdded: Array.from(modifiedOrAdded).sort(),
    untracked: Array.from(untracked).sort(),
    deletedTracked: Array.from(deletedTracked).sort(),
    staged: Array.from(staged).sort(),
  };
}

/**
 * Initialize or verify a local shadow Git repository with cross-OS line-ending safety.
 * Never embeds credentials in `.git/config`.
 * @param {string} repoDir
 * @param {string} remoteUrl
 * @param {{ branch?: string }} [opts]
 */
export async function ensureShadowRepo(repoDir, remoteUrl, opts = {}) {
  const branch = opts.branch || 'main';
  await fs.mkdir(repoDir, { recursive: true });
  const gitMarker = path.join(repoDir, '.git');
  if (!existsSync(gitMarker)) {
    await runGitOrThrow(['init'], { cwd: repoDir });
    await runGit(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], { cwd: repoDir });
  }

  await runGitOrThrow(['config', 'core.autocrlf', 'false'], { cwd: repoDir });
  await runGitOrThrow(['config', 'core.filemode', 'false'], { cwd: repoDir });
  await runGitOrThrow(['config', 'core.longpaths', 'true'], { cwd: repoDir });
  await runGitOrThrow(['config', 'user.name', 'DSH Cloud Sync'], { cwd: repoDir });
  await runGitOrThrow(['config', 'user.email', 'dsh-cloud-sync@local'], { cwd: repoDir });

  if (remoteUrl) {
    const existingRemote = await runGit(['remote', 'get-url', 'origin'], { cwd: repoDir });
    if (!existingRemote.ok) {
      await runGitOrThrow(['remote', 'add', 'origin', remoteUrl], { cwd: repoDir });
    } else if (existingRemote.stdout.trim() !== remoteUrl) {
      await runGitOrThrow(['remote', 'set-url', 'origin', remoteUrl], { cwd: repoDir });
    }
  }

  return { repoDir, branch };
}

/**
 * Fetch a branch from `remoteName`, returning `{ remoteExists: false }` when remote branch is unborn/missing.
 * @param {string} repoDir
 * @param {string} [remoteName]
 * @param {string} [branch]
 * @param {{ env?: Record<string, string> }} [opts]
 */
export async function fetchBranch(repoDir, remoteName = 'origin', branch = 'main', opts = {}) {
  const lsRes = await runGitOrThrow(
    ['ls-remote', '--heads', remoteName, `refs/heads/${branch}`],
    { cwd: repoDir, env: opts.env },
  );
  const firstLine = lsRes.stdout.trim().split(/\r?\n/).find(Boolean);
  if (!firstLine) {
    return { fetched: false, remoteExists: false, remoteHeadSha: null };
  }
  const remoteHeadSha = firstLine.split(/\s+/)[0] || null;
  await runGitOrThrow(
    ['fetch', '--no-tags', remoteName, `+refs/heads/${branch}:refs/remotes/${remoteName}/${branch}`],
    { cwd: repoDir, env: opts.env },
  );
  return { fetched: true, remoteExists: true, remoteHeadSha };
}

/**
 * Checkout an existing branch, reset to `startPoint`, or start an orphan branch.
 * @param {string} repoDir
 * @param {string} branch
 * @param {{ orphan?: boolean, startPoint?: string }} [opts]
 */
export async function checkoutOrCreateBranch(repoDir, branch, opts = {}) {
  const hasLocal = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repoDir });
  if (opts.startPoint) {
    await runGitOrThrow(['checkout', '-B', branch, opts.startPoint], { cwd: repoDir });
    return { branch, mode: 'reset-to-start-point' };
  }
  if (hasLocal.ok) {
    await runGitOrThrow(['checkout', branch], { cwd: repoDir });
    return { branch, mode: 'existing' };
  }
  if (opts.orphan) {
    await runGitOrThrow(['checkout', '--orphan', branch], { cwd: repoDir });
    return { branch, mode: 'orphan' };
  }
  const hasHead = await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: repoDir });
  if (!hasHead.ok) {
    await runGitOrThrow(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], { cwd: repoDir });
    return { branch, mode: 'unborn' };
  }
  await runGitOrThrow(['checkout', '-b', branch], { cwd: repoDir });
  return { branch, mode: 'new' };
}

/**
 * Stage all changes in `repoDir`, commit if dirty, and push to `origin` `refs/heads/<branch>`.
 * @param {string} repoDir
 * @param {string} branch
 * @param {string} message
 * @param {{ env?: Record<string, string>, force?: boolean }} [opts]
 */
export async function commitAndPush(repoDir, branch, message, opts = {}) {
  const curBranch = await runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: repoDir });
  if (!curBranch.ok || curBranch.stdout.trim() !== branch) {
    const hasBranch = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repoDir });
    if (hasBranch.ok) {
      await runGitOrThrow(['checkout', branch], { cwd: repoDir });
    } else {
      await runGitOrThrow(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], { cwd: repoDir });
    }
  }

  await runGitOrThrow(['add', '-A'], { cwd: repoDir });
  const statusRes = await runGitOrThrow(['status', '--porcelain'], { cwd: repoDir });
  const hasChanges = Boolean(statusRes.stdout.trim());
  const headBefore = await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: repoDir });

  let committed = false;
  if (hasChanges) {
    await runGitOrThrow(
      ['-c', 'user.name=DSH Cloud Sync', '-c', 'user.email=dsh-cloud-sync@local', 'commit', '-m', message],
      { cwd: repoDir },
    );
    committed = true;
  } else if (!headBefore.ok) {
    return { committed: false, pushed: false, headSha: null };
  }

  const headAfter = await runGitOrThrow(['rev-parse', 'HEAD'], { cwd: repoDir });
  const headSha = headAfter.stdout.trim();

  const remoteRef = await runGit(['rev-parse', '--verify', `refs/remotes/origin/${branch}`], { cwd: repoDir });
  if (!committed && remoteRef.ok && remoteRef.stdout.trim() === headSha && !opts.force) {
    return { committed: false, pushed: false, headSha };
  }

  const pushArgs = ['push'];
  if (opts.force) pushArgs.push('--force');
  pushArgs.push('origin', `HEAD:refs/heads/${branch}`);
  await runGitOrThrow(pushArgs, { cwd: repoDir, env: opts.env });
  await runGit(['update-ref', `refs/remotes/origin/${branch}`, headSha], { cwd: repoDir });

  return { committed, pushed: true, headSha };
}

/**
 * Shallow-compact an orphan branch when commit count exceeds `maxCommits`,
 * preserving the exact current working tree as a single root commit.
 * @param {string} repoDir
 * @param {string} branch
 * @param {number} [maxCommits]
 * @param {{ env?: Record<string, string>, push?: boolean }} [opts]
 */
export async function compactOrphanHistory(repoDir, branch, maxCommits = 20, opts = {}) {
  const headCheck = await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: repoDir });
  if (!headCheck.ok) {
    return { compacted: false, commitCount: 0, headSha: null };
  }
  const cntRes = await runGitOrThrow(['rev-list', '--count', 'HEAD'], { cwd: repoDir });
  const commitCount = Number(cntRes.stdout.trim()) || 0;
  if (commitCount <= maxCommits) {
    return { compacted: false, commitCount, headSha: headCheck.stdout.trim() };
  }

  const squashRes = await runGitOrThrow(
    [
      '-c', 'user.name=DSH Cloud Sync',
      '-c', 'user.email=dsh-cloud-sync@local',
      'commit-tree', 'HEAD^{tree}',
      '-m', `Compact snapshot history (${commitCount} -> 1)`,
    ],
    { cwd: repoDir },
  );
  const squashedSha = squashRes.stdout.trim();
  await runGitOrThrow(['update-ref', `refs/heads/${branch}`, squashedSha], { cwd: repoDir });
  await runGitOrThrow(['reset', '--hard', squashedSha], { cwd: repoDir });

  if (opts.push !== false) {
    await runGitOrThrow(['push', '--force', 'origin', `HEAD:refs/heads/${branch}`], {
      cwd: repoDir,
      env: opts.env,
    });
    await runGit(['update-ref', `refs/remotes/origin/${branch}`, squashedSha], { cwd: repoDir });
  }

  return { compacted: true, previousCount: commitCount, headSha: squashedSha };
}

/**
 * Create a Git bundle containing local commits on HEAD not yet on `origin/*`.
 * @param {string} projectDir
 * @param {string} bundlePath
 */
export async function createUnpushedBundle(projectDir, bundlePath) {
  const info = await inspectGitWorkspace(projectDir);
  if (!info.isGitRepo || !info.headSha || !info.unpushedCount) {
    return { created: false, count: 0, bundlePath: null };
  }
  await fs.mkdir(path.dirname(bundlePath), { recursive: true });
  await runGitOrThrow(['bundle', 'create', bundlePath, 'HEAD', '--not', '--remotes=origin'], {
    cwd: info.gitTopLevel,
  });
  return { created: true, count: info.unpushedCount, bundlePath };
}

/**
 * Capture staged index diff as a binary patch Buffer (empty buffer if nothing staged).
 * @param {string} projectDir
 * @returns {Promise<Buffer>}
 */
export async function createStagedPatch(projectDir) {
  const res = await runGit(['diff', '--cached', '--binary'], {
    cwd: projectDir,
    encoding: 'buffer',
  });
  if (!res.ok) return Buffer.alloc(0);
  return Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(String(res.stdout || ''), 'utf8');
}

/**
 * Record a local safety ref (`refs/dsh-sync-backup/<stamp>`) pointing at HEAD before advancing.
 * @param {string} projectDir
 */
export async function saveSafetyBackupRef(projectDir) {
  const headRes = await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: projectDir });
  if (!headRes.ok || !headRes.stdout.trim()) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const refName = `refs/dsh-sync-backup/${stamp}`;
  await runGitOrThrow(['update-ref', refName, headRes.stdout.trim()], { cwd: projectDir });
  return refName;
}

/**
 * Fetch an incoming `unpushed.bundle` and fast-forward HEAD safely if clean and non-diverged.
 * @param {string} projectDir
 * @param {string} bundlePath
 * @param {string} branch
 */
export async function fetchAndFastForwardBundle(projectDir, bundlePath, branch = 'main') {
  const safeBranch = String(branch || 'HEAD').replace(/[^a-zA-Z0-9._/-]+/g, '-');
  const incomingRef = `refs/dsh-sync-incoming/${safeBranch}`;
  const backupRef = await saveSafetyBackupRef(projectDir);

  await runGitOrThrow(['fetch', bundlePath, `HEAD:${incomingRef}`], { cwd: projectDir });
  const incomingSha = (await runGitOrThrow(['rev-parse', incomingRef], { cwd: projectDir })).stdout.trim();

  const headRes = await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: projectDir });
  if (!headRes.ok) {
    const wtDirty = await listDirtyAndUntracked(projectDir);
    if (wtDirty.modifiedOrAdded.length > 0 || wtDirty.staged.length > 0) {
      return { status: 'dirty-tree', localSha: null, incomingSha, incomingRef, backupRef };
    }
    await runGitOrThrow(['reset', '--hard', incomingSha], { cwd: projectDir });
    return { status: 'fast-forwarded', localSha: null, incomingSha, incomingRef, backupRef };
  }

  const localSha = headRes.stdout.trim();
  if (localSha === incomingSha) {
    return { status: 'up-to-date', localSha, incomingSha, incomingRef, backupRef };
  }

  const incomingIsAncestor = (await runGit(['merge-base', '--is-ancestor', incomingSha, localSha], { cwd: projectDir })).ok;
  if (incomingIsAncestor) {
    return { status: 'local-ahead', localSha, incomingSha, incomingRef, backupRef };
  }

  const localIsAncestor = (await runGit(['merge-base', '--is-ancestor', localSha, incomingSha], { cwd: projectDir })).ok;
  if (!localIsAncestor) {
    return { status: 'diverged', localSha, incomingSha, incomingRef, backupRef };
  }

  const unstagedClean = (await runGit(['diff', '--quiet'], { cwd: projectDir })).ok;
  const stagedClean = (await runGit(['diff', '--cached', '--quiet'], { cwd: projectDir })).ok;
  if (!unstagedClean || !stagedClean) {
    return { status: 'dirty-tree', localSha, incomingSha, incomingRef, backupRef };
  }

  const ffRes = await runGit(['merge', '--ff-only', incomingSha], { cwd: projectDir });
  if (!ffRes.ok) {
    return { status: 'dirty-tree', localSha, incomingSha, incomingRef, backupRef, error: ffRes.stderr };
  }
  return { status: 'fast-forwarded', localSha, incomingSha, incomingRef, backupRef };
}

/**
 * Clone a project from `repoUrl` or attach a linked worktree from `existingPrimaryRepoDir`.
 * @param {{
 *   repoUrl: string,
 *   targetDir: string,
 *   branch?: string,
 *   existingPrimaryRepoDir?: string,
 *   env?: Record<string, string>,
 * }} opts
 */
export async function cloneOrAddWorktree(opts) {
  const { repoUrl, targetDir, branch, existingPrimaryRepoDir, env } = opts;
  await fs.mkdir(path.dirname(targetDir), { recursive: true });

  if (existingPrimaryRepoDir && existsSync(existingPrimaryRepoDir)) {
    await runGit(['fetch', 'origin'], { cwd: existingPrimaryRepoDir, env });
    const wtArgs = ['worktree', 'add'];
    if (branch) {
      const localHasBranch = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
        cwd: existingPrimaryRepoDir,
      });
      if (localHasBranch.ok) {
        wtArgs.push(targetDir, branch);
      } else {
        const remoteHasBranch = await runGit(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`], {
          cwd: existingPrimaryRepoDir,
        });
        if (remoteHasBranch.ok) {
          wtArgs.push('-b', branch, targetDir, `origin/${branch}`);
        } else {
          wtArgs.push('--detach', targetDir);
        }
      }
    } else {
      wtArgs.push('--detach', targetDir);
    }
    await runGitOrThrow(wtArgs, { cwd: existingPrimaryRepoDir, env });
    return { mode: 'worktree', targetDir };
  }

  const cloneArgs = [
    'clone',
    '-c', 'core.autocrlf=false',
    '-c', 'core.filemode=false',
    '-c', 'core.longpaths=true',
  ];
  if (branch) {
    cloneArgs.push('--branch', branch);
  }
  cloneArgs.push(repoUrl, targetDir);

  const cloneRes = await runGit(cloneArgs, { env });
  if (!cloneRes.ok && branch) {
    // Fallback if branch was local-only before bundle hydration
    await runGitOrThrow([
      'clone',
      '-c', 'core.autocrlf=false',
      '-c', 'core.filemode=false',
      '-c', 'core.longpaths=true',
      repoUrl,
      targetDir,
    ], { env });
  } else if (!cloneRes.ok) {
    throw new Error(`git clone failed: ${cloneRes.stderr || cloneRes.error}`);
  }
  return { mode: 'clone', targetDir };
}
