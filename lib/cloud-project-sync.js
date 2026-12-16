/**
 * Continuous Cloud Project Sync Engine (`dsh-sync-projects`, orphan branches `ws/<workspaceId>`).
 *
 * - Git-backed mode (`git-delta`): Origin-Relative Delta (`overlay/`, `deletedTracked`) +
 *   optional `unpushed.bundle` (`HEAD --not --remotes=origin`) + optional `staged.patch`.
 *   NEVER pushes or modifies refs on a project's own `origin` remote.
 * - Non-Git folder mode (`snapshot`): 3-way snapshot sync under `files/` with periodic
 *   shallow compaction (`<= 20` commits).
 * - Safety guards: defers incoming pulls during active AI agent turns (`agent/status`),
 *   defers during `.git/MERGE_HEAD`/`REBASE_HEAD`/`index.lock`, checks branch mismatches,
 *   saves `refs/dsh-sync-backup/<ts>` before advancing HEAD, enforces a 50 MiB file guardrail,
 *   always saves conflict copies (`<name>.conflict-<device>-<ts><ext>`), and supports
 *   opt-in AES-256-GCM encrypted `.env` secrets via VaultManager.
 */
import fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Buffer, sha256File } from './crypto.js';
import {
  detectProjectBootstrap,
  detectLockfileDrift,
} from './env-bootstrap.js';
import {
  checkoutOrCreateBranch,
  cloneOrAddWorktree,
  commitAndPush,
  compactOrphanHistory,
  createStagedPatch,
  createUnpushedBundle,
  ensureShadowRepo,
  fetchAndFastForwardBundle,
  fetchBranch,
  inspectGitWorkspace,
  listDirtyAndUntracked,
  runGit,
  runGitOrThrow,
} from './git-runner.js';
import { scanDirectoryTree } from './mirror-sync.js';
import {
  assertSafeRelativePath,
  isCompatibleLocalAbsPath,
  isDefaultWorkspacePath,
  normalizeRemotePathKey,
  resolveCloudSyncDir,
  sanitizeDirSegment,
  toPosixRel,
  writeFileAtomic,
} from './paths.js';
import { formatConflictRelPath } from './sync-helpers.js';

export const DEFAULT_MAX_SYNC_FILE_BYTES = 50 * 1024 * 1024;
const DELETED_SENTINEL = '__DELETED__';
const AGENT_DEFER_POLL_WATCH_SKIP = new Set(['.git', 'node_modules', 'dist', '.next', '.nuxt', 'build', '.venv', 'target']);

function isConflictCopyName(relPath) {
  return /\.conflict-[^/]+$/i.test(toPosixRel(relPath));
}

function existsSyncSafe(p) {
  try {
    return fsSync.existsSync(p);
  } catch {
    return false;
  }
}

async function listFilesUnder(dirPath) {
  const out = new Map();
  const walk = async (cur) => {
    let dirents;
    try {
      dirents = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      const abs = path.join(cur, d.name);
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        await walk(abs);
      } else if (d.isFile()) {
        const rel = toPosixRel(path.relative(dirPath, abs));
        const st = await fs.stat(abs);
        out.set(rel, {
          rel,
          absPath: abs,
          size: st.size,
          sha256: await sha256File(abs),
        });
      }
    }
  };
  await walk(dirPath);
  return out;
}

export class CloudProjectSync {
  /**
   * @param {{
   *   configStore: import('./config-store.js').ConfigStore,
   *   identity: { deviceId: string, fingerprint?: string },
   *   githubAuth: import('./github-auth.js').GitHubAuthManager,
   *   githubApi: import('./github-api.js').GitHubApiClient,
   *   vaultManager: import('./vault-crypto.js').VaultManager,
   *   envBootstrap?: import('./env-bootstrap.js').EnvBootstrapManager,
   *   cloudStateSync?: import('./cloud-state-sync.js').CloudStateSync,
   *   remoteUrlOverride?: string,
   *   maxFileBytes?: number,
   *   logger?: any,
   * }} opts
   */
  constructor(opts) {
    this.configStore = opts.configStore;
    this.identity = opts.identity;
    this.githubAuth = opts.githubAuth;
    this.githubApi = opts.githubApi;
    this.vaultManager = opts.vaultManager;
    this.envBootstrap = opts.envBootstrap || null;
    this.cloudStateSync = opts.cloudStateSync || null;
    this.remoteUrlOverride = opts.remoteUrlOverride || '';
    this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_SYNC_FILE_BYTES;
    this.logger = opts.logger;

    this.dshHome = this.configStore.dshHome;
    this.cloudSyncDir = resolveCloudSyncDir(this.dshHome);
    this.projectsCacheDir = path.join(this.cloudSyncDir, 'projects-cache');
    this.metaPath = path.join(this.cloudSyncDir, 'projects-meta.json');

    this.hostServices = {
      workspaceRegistry: null,
      sessions: null,
    };

    this.meta = {
      version: 1,
      workspaces: {}, // wsId -> state record
    };

    this.agentStatusMap = new Map(); // wsId -> 'running' | 'idle'
    this.deferredPulls = new Set(); // wsId
    this.activeSyncs = new Map(); // wsId -> Promise
    this.watchers = new Map(); // wsId -> { watchers: FSWatcher[], timer: any }
    this.pollTimer = null;
    this.statusListeners = new Set();
    this.progressListeners = new Set();
    this.ensuredRepoOwner = '';
    this.disposed = false;
  }

  attachHostServices(services = {}) {
    if (services.workspaceRegistry !== undefined) this.hostServices.workspaceRegistry = services.workspaceRegistry;
    if (services.sessions !== undefined) this.hostServices.sessions = services.sessions;
  }

  onStatus(fn) {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  onProgress(fn) {
    this.progressListeners.add(fn);
    return () => this.progressListeners.delete(fn);
  }

  #emitStatus() {
    for (const fn of this.statusListeners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  #emitProgress(evt) {
    for (const fn of this.progressListeners) {
      try {
        fn(evt);
      } catch {
        // ignore
      }
    }
  }

  async load() {
    await fs.mkdir(this.projectsCacheDir, { recursive: true });
    try {
      const parsed = JSON.parse(await fs.readFile(this.metaPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.workspaces) {
        this.meta = { version: 1, workspaces: parsed.workspaces };
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        this.logger?.warn?.(`[dsh-multi-pc] Failed to read projects-meta.json: ${err?.message || err}`);
      }
    }
    return this.meta;
  }

  async #saveMeta() {
    await writeFileAtomic(this.metaPath, JSON.stringify(this.meta, null, 2) + '\n');
  }

  #getWsMeta(workspaceId) {
    if (!this.meta.workspaces[workspaceId]) {
      this.meta.workspaces[workspaceId] = {
        workspaceId,
        mode: 'auto',
        title: '',
        repoUrl: null,
        localPath: '',
        isWorktree: false,
        branch: null,
        lastSyncedSha: null,
        lastSyncedBase: {},
        conflicts: [],
        branchDivergence: null,
        branchMismatch: null,
        oversizedFiles: [],
        lockfileDrift: null,
        vaultNeedsUnlock: false,
        lastSyncAt: null,
        status: 'idle',
        lastError: null,
      };
    }
    return this.meta.workspaces[workspaceId];
  }

  async #resolveRemoteAndEnv() {
    if (this.remoteUrlOverride) {
      return {
        owner: 'local-test',
        repoName: 'dsh-sync-projects',
        remoteUrl: this.remoteUrlOverride,
        runWithEnv: fn => fn({}),
      };
    }
    const authStatus = this.githubAuth?.getStatus?.();
    if (!authStatus?.authenticated || !authStatus.login) {
      throw new Error('GitHub authentication required for Cloud Project Sync');
    }
    const cloudCfg = this.configStore.getState().cloud || {};
    const repoName = cloudCfg.projectsRepoName || 'dsh-sync-projects';
    const owner = authStatus.login;
    if (this.ensuredRepoOwner !== `${owner}/${repoName}`) {
      await this.githubApi.ensurePrivateRepo(owner, repoName, {
        description: 'DSH Cloud Sync private workspace deltas & snapshots',
      });
      this.ensuredRepoOwner = `${owner}/${repoName}`;
    }
    return {
      owner,
      repoName,
      remoteUrl: `https://github.com/${owner}/${repoName}.git`,
      runWithEnv: fn => this.githubAuth.withAskPass(fn),
    };
  }

  async #listLocalWorkspaces() {
    const out = new Map(); // wsId -> { workspaceId, localPath, title }
    const mappings = this.configStore.getState().cloud?.workspaceMappings || {};
    const wsJsonPath = path.join(this.dshHome, 'storages', 'workspace.json');

    let defaultId = '';
    try {
      const doc = JSON.parse(await fs.readFile(wsJsonPath, 'utf8'));
      defaultId = doc?.global?.defaultWorkspaceId || '';
      for (const [id, rec] of Object.entries(doc?.tables?.workspaces || {})) {
        if (!rec?.path || !isCompatibleLocalAbsPath(rec.path)) continue;
        if (id === defaultId || isDefaultWorkspacePath(rec.path)) continue;
        if (this.configStore.findRemoteWorkspaceByLocalPath(rec.path)?.isStub) continue;
        out.set(id, {
          workspaceId: id,
          localPath: path.resolve(rec.path),
          title: rec.title || path.basename(rec.path),
        });
      }
    } catch {
      // ignore missing workspace.json
    }

    for (const w of this.hostServices?.workspaceRegistry?.list?.() || []) {
      if (!w?.id || !w?.path || !isCompatibleLocalAbsPath(w.path)) continue;
      if (w.id === defaultId || isDefaultWorkspacePath(w.path)) continue;
      if (!out.has(w.id)) {
        out.set(w.id, {
          workspaceId: w.id,
          localPath: path.resolve(w.path),
          title: w.title || path.basename(w.path),
        });
      }
    }

    for (const [wsId, localPath] of Object.entries(mappings)) {
      if (!localPath || !isCompatibleLocalAbsPath(localPath) || isDefaultWorkspacePath(localPath)) continue;
      if (!out.has(wsId)) {
        out.set(wsId, {
          workspaceId: wsId,
          localPath: path.resolve(localPath),
          title: path.basename(localPath),
        });
      }
    }

    return out;
  }

  async #resolveWorkspaceLocalPath(workspaceId) {
    const localMap = await this.#listLocalWorkspaces();
    const hit = localMap.get(workspaceId);
    if (hit) return hit;
    const mapped = this.configStore.getWorkspaceMapping(workspaceId);
    if (mapped && isCompatibleLocalAbsPath(mapped)) {
      return { workspaceId, localPath: path.resolve(mapped), title: path.basename(mapped) };
    }
    const metaRec = this.meta.workspaces[workspaceId];
    if (metaRec?.localPath && isCompatibleLocalAbsPath(metaRec.localPath)) {
      return { workspaceId, localPath: path.resolve(metaRec.localPath), title: metaRec.title || path.basename(metaRec.localPath) };
    }
    return null;
  }

  /**
   * Track active AI agent turn status for a workspace (`running` | `idle`).
   * Queues incoming pulls while `running` and drains queued pulls automatically when `idle`.
   */
  async setWorkspaceAgentStatus(workspaceKeyOrPath, status) {
    const normStatus = status === 'running' ? 'running' : 'idle';
    const localMap = await this.#listLocalWorkspaces();
    const matchedIds = new Set();

    if (localMap.has(workspaceKeyOrPath) || this.meta.workspaces[workspaceKeyOrPath]) {
      matchedIds.add(workspaceKeyOrPath);
    } else {
      const targetKey = normalizeRemotePathKey(workspaceKeyOrPath);
      for (const [wsId, info] of localMap.entries()) {
        if (normalizeRemotePathKey(info.localPath) === targetKey) {
          matchedIds.add(wsId);
        }
      }
    }

    const drainResults = [];
    for (const wsId of matchedIds) {
      this.agentStatusMap.set(wsId, normStatus);
      if (normStatus === 'idle' && this.deferredPulls.has(wsId)) {
        this.deferredPulls.delete(wsId);
        const res = await this.syncWorkspaceNow(wsId, { direction: 'pull', reason: 'agent-idle-drain' });
        drainResults.push({ workspaceId: wsId, res });
      }
    }
    this.#emitStatus();
    return { matchedIds: Array.from(matchedIds), status: normStatus, drained: drainResults };
  }

  async handleAgentStatus(payload) {
    if (!payload) return;
    const key = payload.workspaceId || payload.cwd || payload.workingDirectory || '';
    if (!key) return;
    const status = payload.status === 'running' || payload.busy === true ? 'running' : 'idle';
    return await this.setWorkspaceAgentStatus(key, status);
  }

  async configureProject(workspaceId, patch = {}) {
    const saved = await this.configStore.upsertProjectCloudConfig(workspaceId, patch);
    const wm = this.#getWsMeta(workspaceId);
    if (patch.mode) wm.mode = patch.mode;
    await this.#saveMeta();
    this.refreshWatchers();
    this.#emitStatus();
    return saved;
  }

  /**
   * Discover all local and cloud workspaces (`workspaces.json` + `ws/*` branches on `dsh-sync-projects`).
   */
  async discoverCloudWorkspaces() {
    const localMap = await this.#listLocalWorkspaces();
    const cloudCfg = this.configStore.getState().cloud || {};
    const projectConfigs = cloudCfg.projectConfigs || {};
    const stateWorkspaces = this.cloudStateSync?.getStatus?.()?.cloudWorkspaces || {};

    const remoteBranches = new Map(); // wsId -> { branch, sha }
    try {
      if (this.remoteUrlOverride) {
        const res = await runGit(['ls-remote', '--heads', this.remoteUrlOverride, 'ws/*'], {});
        if (res.ok) {
          for (const line of res.stdout.split(/\r?\n/)) {
            const m = line.trim().match(/^([0-9a-f]+)\s+refs\/heads\/(ws\/(.+))$/);
            if (m) remoteBranches.set(m[3], { branch: m[2], sha: m[1] });
          }
        }
      } else {
        const authStatus = this.githubAuth?.getStatus?.();
        if (authStatus?.authenticated && authStatus.login) {
          const br = await this.githubApi.listWorkspaceBranches(
            authStatus.login,
            cloudCfg.projectsRepoName || 'dsh-sync-projects',
            'ws/',
          );
          for (const b of br.branches || []) {
            remoteBranches.set(b.workspaceId, { branch: b.branch, sha: b.sha });
          }
        }
      }
    } catch {
      // tolerate offline / unconfigured remote
    }

    const allIds = Array.from(new Set([
      ...localMap.keys(),
      ...Object.keys(this.meta.workspaces || {}),
      ...Object.keys(stateWorkspaces),
      ...remoteBranches.keys(),
    ]));

    const projects = [];
    for (const wsId of allIds) {
      const local = localMap.get(wsId) || null;
      const metaRec = this.meta.workspaces[wsId] || null;
      const stateRec = stateWorkspaces[wsId] || null;
      if (stateRec?.isDefault) continue;

      const cfg = projectConfigs[wsId] || {};
      const remoteBranch = remoteBranches.get(wsId) || null;

      let gitInfo = { isGitRepo: false };
      let dirtyCount = 0;
      let detectedBootstrap = null;
      if (local && existsSyncSafe(local.localPath)) {
        gitInfo = await inspectGitWorkspace(local.localPath).catch(() => ({ isGitRepo: false }));
        if (gitInfo.isGitRepo) {
          const dirty = await listDirtyAndUntracked(local.localPath).catch(() => null);
          if (dirty) {
            dirtyCount = dirty.modifiedOrAdded.length + dirty.untracked.length + dirty.deletedTracked.length;
          }
        }
        detectedBootstrap = await detectProjectBootstrap(local.localPath).catch(() => null);
      }

      const detectedMode = cfg.mode && cfg.mode !== 'auto'
        ? cfg.mode
        : (gitInfo.isGitRepo && gitInfo.originUrl ? 'git-delta' : (metaRec?.mode && metaRec.mode !== 'auto' ? metaRec.mode : 'unconfigured-nongit'));

      let drift = metaRec?.lockfileDrift || null;
      if (detectedBootstrap && this.envBootstrap) {
        const savedBoot = this.envBootstrap.getProjectRecord(wsId);
        if (savedBoot) {
          drift = detectLockfileDrift(detectedBootstrap, savedBoot);
        }
      }

      projects.push({
        workspaceId: wsId,
        title: local?.title || metaRec?.title || stateRec?.title || wsId,
        hydratedLocally: Boolean(local && existsSyncSafe(local.localPath)),
        localPath: local?.localPath || '',
        mode: cfg.paused ? 'paused' : detectedMode,
        configuredMode: cfg.mode || 'auto',
        paused: Boolean(cfg.paused),
        repoUrl: (gitInfo.isGitRepo ? gitInfo.originUrl : null) || metaRec?.repoUrl || stateRec?.gitRemoteUrl || null,
        isWorktree: gitInfo.isGitRepo ? Boolean(gitInfo.isWorktree) : Boolean(metaRec?.isWorktree || stateRec?.isWorktree),
        branch: (gitInfo.isGitRepo ? gitInfo.branch : null) || metaRec?.branch || stateRec?.branch || null,
        dirtyCount,
        unpushedCount: gitInfo.isGitRepo ? (gitInfo.unpushedCount || 0) : 0,
        remoteBranch: remoteBranch?.branch || `ws/${wsId}`,
        remoteBranchSha: remoteBranch?.sha || null,
        hasCloudBranch: Boolean(remoteBranch),
        conflicts: metaRec?.conflicts || [],
        branchDivergence: metaRec?.branchDivergence || null,
        branchMismatch: metaRec?.branchMismatch || null,
        oversizedFiles: metaRec?.oversizedFiles || [],
        lockfileDrift: drift,
        bootstrap: detectedBootstrap,
        encryptedSecrets: Array.isArray(cfg.encryptedSecrets) ? cfg.encryptedSecrets : [],
        trustedAutoInstall: Boolean(cfg.trustedAutoInstall),
        agentStatus: this.agentStatusMap.get(wsId) || 'idle',
        deferredPull: this.deferredPulls.has(wsId),
        lastSyncAt: metaRec?.lastSyncAt || null,
        status: metaRec?.status || 'idle',
        lastError: metaRec?.lastError || null,
      });
    }

    return projects.sort((a, b) => a.title.localeCompare(b.title));
  }

  /**
   * Synchronize a single workspace (`direction: 'both' | 'pull' | 'push'`).
   * @param {string} workspaceId
   * @param {{ direction?: 'both'|'pull'|'push', mode?: 'git-delta'|'snapshot', reason?: string }} [opts]
   */
  syncWorkspaceNow(workspaceId, opts = {}) {
    if (this.activeSyncs.has(workspaceId)) {
      return this.activeSyncs.get(workspaceId);
    }
    const p = this.#runWorkspaceSync(workspaceId, opts).finally(() => {
      this.activeSyncs.delete(workspaceId);
    });
    this.activeSyncs.set(workspaceId, p);
    return p;
  }

  async #runWorkspaceSync(workspaceId, opts = {}) {
    const wsInfo = await this.#resolveWorkspaceLocalPath(workspaceId);
    if (!wsInfo || !existsSyncSafe(wsInfo.localPath)) {
      throw new Error(`Workspace "${workspaceId}" does not exist locally yet (use Clone & Sync Here first)`);
    }

    const direction = opts.direction || 'both';
    const cfg = (this.configStore.getState().cloud?.projectConfigs || {})[workspaceId] || {};
    if (cfg.paused && opts.force !== true) {
      return { workspaceId, skipped: true, reason: 'paused' };
    }

    // Safety Guard 1: Active AI agent turn defers incoming pull until idle
    if ((direction === 'pull' || direction === 'both') && this.agentStatusMap.get(workspaceId) === 'running') {
      this.deferredPulls.add(workspaceId);
      const wm = this.#getWsMeta(workspaceId);
      wm.status = 'deferred-agent-running';
      await this.#saveMeta();
      this.#emitStatus();
      return { workspaceId, deferred: true, reason: 'agent-turn-running' };
    }

    const wm = this.#getWsMeta(workspaceId);
    wm.localPath = wsInfo.localPath;
    wm.title = wsInfo.title;
    wm.status = 'syncing';
    wm.lastError = null;
    this.#emitStatus();
    this.#emitProgress({ scope: 'project', workspaceId, phase: 'start', direction });

    try {
      const gitInfo = await inspectGitWorkspace(wsInfo.localPath);
      const effectiveMode = opts.mode
        || (cfg.mode && cfg.mode !== 'auto' ? cfg.mode : null)
        || (gitInfo.isGitRepo && gitInfo.originUrl ? 'git-delta' : 'snapshot');

      if (effectiveMode === 'git-delta' && (!gitInfo.isGitRepo || !gitInfo.originUrl)) {
        throw new Error(`Workspace "${workspaceId}" is not a Git repository with an origin remote (enable Snapshot mode instead)`);
      }

      // Safety Guard 2: Merge/Rebase/index.lock pause
      if (gitInfo.isGitRepo && gitInfo.busy) {
        wm.status = 'paused-git-busy';
        wm.lastError = `Git busy: ${gitInfo.busyReasons.join(', ')}`;
        await this.#saveMeta();
        this.#emitStatus();
        return { workspaceId, deferred: true, reason: 'git-busy', busyReasons: gitInfo.busyReasons };
      }

      const { remoteUrl, runWithEnv } = await this.#resolveRemoteAndEnv();
      const cacheDir = path.join(this.projectsCacheDir, sanitizeDirSegment(workspaceId, 'ws'));
      const branchName = `ws/${workspaceId}`;

      let result;
      await runWithEnv(async (env) => {
        await ensureShadowRepo(cacheDir, remoteUrl, { branch: branchName });
        const fetchRes = await fetchBranch(cacheDir, 'origin', branchName, { env });
        if (fetchRes.remoteExists) {
          await checkoutOrCreateBranch(cacheDir, branchName, { startPoint: `refs/remotes/origin/${branchName}` });
          await runGit(['clean', '-fd'], { cwd: cacheDir });
        } else {
          await checkoutOrCreateBranch(cacheDir, branchName, { orphan: true });
        }

        if (effectiveMode === 'git-delta') {
          result = await this.#syncGitDeltaWorkspace({
            workspaceId,
            projectDir: wsInfo.localPath,
            title: wsInfo.title,
            cacheDir,
            branchName,
            remoteExists: fetchRes.remoteExists,
            remoteHeadSha: fetchRes.remoteHeadSha,
            gitInfo,
            cfg,
            direction,
            env,
            reason: opts.reason || 'sync',
          });
        } else {
          result = await this.#syncSnapshotWorkspace({
            workspaceId,
            projectDir: wsInfo.localPath,
            title: wsInfo.title,
            cacheDir,
            branchName,
            remoteExists: fetchRes.remoteExists,
            remoteHeadSha: fetchRes.remoteHeadSha,
            cfg,
            direction,
            env,
            reason: opts.reason || 'sync',
          });
        }
      });

      return result;
    } catch (err) {
      wm.status = 'error';
      wm.lastError = err?.message || String(err);
      await this.#saveMeta();
      this.#emitStatus();
      this.#emitProgress({ scope: 'project', workspaceId, phase: 'error', error: wm.lastError });
      throw err;
    }
  }

  async #syncGitDeltaWorkspace({
    workspaceId,
    projectDir,
    title,
    cacheDir,
    branchName,
    remoteExists,
    gitInfo,
    cfg,
    direction,
    env,
    reason,
  }) {
    const wm = this.#getWsMeta(workspaceId);
    wm.mode = 'git-delta';
    wm.repoUrl = gitInfo.originUrl;
    wm.isWorktree = gitInfo.isWorktree;
    wm.branch = gitInfo.branch;

    const pullSummary = {
      appliedFiles: [],
      deletedFiles: [],
      conflicts: [],
      bundleStatus: null,
      decryptedSecrets: [],
      lockfileDrift: null,
      branchMismatch: null,
    };

    const doPull = direction === 'both' || direction === 'pull';
    const doPush = direction === 'both' || direction === 'push';

    if (doPull && remoteExists && existsSyncSafe(path.join(cacheDir, 'state.json'))) {
      const remoteState = JSON.parse(await fs.readFile(path.join(cacheDir, 'state.json'), 'utf8'));
      const remoteDeviceTag = remoteState.updatedByDeviceName || remoteState.updatedByDeviceId || 'remote';
      const baseSnapshot = { ...(wm.lastSyncedBase || {}) };
      const localDirty = await listDirtyAndUntracked(projectDir);
      const localDirtySet = new Set([
        ...localDirty.modifiedOrAdded,
        ...localDirty.untracked,
        ...localDirty.deletedTracked,
      ]);

      // Safety Guard 3: Branch mismatch with local uncommitted edits
      if (remoteState.branch && gitInfo.branch && remoteState.branch !== gitInfo.branch && localDirtySet.size > 0) {
        const mismatch = {
          remoteBranch: remoteState.branch,
          localBranch: gitInfo.branch,
          dirtyCount: localDirtySet.size,
          detectedAt: new Date().toISOString(),
        };
        wm.branchMismatch = mismatch;
        wm.status = 'branch-mismatch';
        pullSummary.branchMismatch = mismatch;
        await this.#saveMeta();
        this.#emitStatus();
        return { workspaceId, mode: 'git-delta', deferred: true, reason: 'branch-mismatch', pullSummary };
      }
      wm.branchMismatch = null;

      // Prepare for incoming unpushed.bundle: if local holds unmodified files from previous remote overlay
      // that are now committed in remote's new HEAD, revert those clean-since-base files to local HEAD
      // so `git merge --ff-only` does not report a false dirty-tree error.
      const bundlePath = path.join(cacheDir, 'unpushed.bundle');
      const incomingHasNewCommit = Boolean(
        remoteState.hasUnpushedBundle
        && remoteState.headSha
        && remoteState.headSha !== gitInfo.headSha
        && existsSyncSafe(bundlePath),
      );
      if (incomingHasNewCommit) {
        const remoteOverlayPaths = new Set(Object.keys(remoteState.dirtyFiles || {}));
        for (const [rel, baseSha] of Object.entries(baseSnapshot)) {
          if (baseSha === DELETED_SENTINEL) continue;
          const abs = path.join(projectDir, ...rel.split('/'));
          if (!existsSyncSafe(abs)) continue;
          const curSha = await sha256File(abs).catch(() => null);
          if (curSha === baseSha && !remoteOverlayPaths.has(rel)) {
            const isTracked = (await runGit(['ls-files', '--error-unmatch', rel], { cwd: projectDir })).ok;
            if (isTracked) {
              await runGit(['checkout', 'HEAD', '--', rel], { cwd: projectDir });
            } else {
              await fs.rm(abs, { force: true });
            }
            delete baseSnapshot[rel];
          }
        }

        const ffRes = await fetchAndFastForwardBundle(projectDir, bundlePath, remoteState.branch || gitInfo.branch || 'main');
        pullSummary.bundleStatus = ffRes.status;
        if (ffRes.status === 'diverged') {
          wm.branchDivergence = {
            localSha: ffRes.localSha,
            incomingSha: ffRes.incomingSha,
            incomingRef: ffRes.incomingRef,
            backupRef: ffRes.backupRef,
            remoteBranch: remoteState.branch || gitInfo.branch,
            detectedAt: new Date().toISOString(),
          };
        } else if (ffRes.status === 'fast-forwarded' || ffRes.status === 'up-to-date') {
          wm.branchDivergence = null;
        }
      }

      // Refresh local dirty status after any fast-forward
      const dirtyNow = await listDirtyAndUntracked(projectDir);
      const dirtyNowSet = new Set([
        ...dirtyNow.modifiedOrAdded,
        ...dirtyNow.untracked,
        ...dirtyNow.deletedTracked,
      ]);

      // Apply 3-way file overlay
      const overlayDir = path.join(cacheDir, 'overlay');
      const remoteDirtyMap = remoteState.dirtyFiles || {};
      const nextBase = { ...baseSnapshot };

      for (const [rel, metaEntry] of Object.entries(remoteDirtyMap)) {
        assertSafeRelativePath(rel, { allowEmpty: false });
        if (isConflictCopyName(rel)) continue;
        const srcAbs = path.join(overlayDir, ...rel.split('/'));
        if (!existsSyncSafe(srcAbs)) continue;

        const remoteBuf = await fs.readFile(srcAbs);
        const remoteSha = metaEntry?.sha256 || sha256Buffer(remoteBuf);
        const baseSha = baseSnapshot[rel];
        const destAbs = path.join(projectDir, ...rel.split('/'));
        const localExists = existsSyncSafe(destAbs);
        const localSha = localExists ? await sha256File(destAbs) : null;

        if (localExists && localSha === remoteSha) {
          nextBase[rel] = remoteSha;
          continue;
        }

        const localChanged = dirtyNowSet.has(rel)
          ? (baseSha ? localSha !== baseSha : true)
          : (baseSha ? localSha !== baseSha : false);
        const remoteChanged = baseSha ? remoteSha !== baseSha : true;

        if (!localChanged && remoteChanged) {
          await writeFileAtomic(destAbs, remoteBuf);
          nextBase[rel] = remoteSha;
          pullSummary.appliedFiles.push(rel);
        } else if (localChanged && !remoteChanged) {
          // Local moved ahead of base; preserve local for push
        } else if (localChanged && remoteChanged) {
          if (localExists) {
            const conflictRel = formatConflictRelPath(rel, remoteDeviceTag);
            const conflictAbs = path.join(projectDir, ...conflictRel.split('/'));
            await writeFileAtomic(conflictAbs, remoteBuf);
            const conflictRec = {
              id: `${rel}:${Date.now()}`,
              relPath: rel,
              conflictRelPath: conflictRel,
              remoteDevice: remoteDeviceTag,
              createdAt: new Date().toISOString(),
            };
            pullSummary.conflicts.push(conflictRec);
          } else {
            await writeFileAtomic(destAbs, remoteBuf);
            nextBase[rel] = remoteSha;
            pullSummary.appliedFiles.push(rel);
          }
        }
      }

      // Apply tracked deletions
      const remoteDeletedSet = new Set(remoteState.deletedTracked || []);
      for (const rel of remoteDeletedSet) {
        assertSafeRelativePath(rel, { allowEmpty: false });
        const destAbs = path.join(projectDir, ...rel.split('/'));
        if (!existsSyncSafe(destAbs)) {
          nextBase[rel] = DELETED_SENTINEL;
          continue;
        }
        const baseSha = baseSnapshot[rel];
        const localSha = await sha256File(destAbs);
        const localEdited = dirtyNow.modifiedOrAdded.includes(rel) && (!baseSha || localSha !== baseSha);
        if (!localEdited) {
          await fs.rm(destAbs, { force: true });
          nextBase[rel] = DELETED_SENTINEL;
          pullSummary.deletedFiles.push(rel);
        }
      }

      // Revert files that were previously in overlay/deletedTracked and are now absent from remote
      for (const [rel, baseVal] of Object.entries(baseSnapshot)) {
        if (remoteDirtyMap[rel] || remoteDeletedSet.has(rel)) continue;
        const destAbs = path.join(projectDir, ...rel.split('/'));
        const localSha = existsSyncSafe(destAbs) ? await sha256File(destAbs) : DELETED_SENTINEL;
        if (localSha === baseVal) {
          const isTracked = (await runGit(['ls-files', '--error-unmatch', rel], { cwd: projectDir })).ok;
          if (isTracked) {
            await runGit(['checkout', 'HEAD', '--', rel], { cwd: projectDir });
          } else if (existsSyncSafe(destAbs)) {
            await fs.rm(destAbs, { force: true });
          }
          delete nextBase[rel];
        }
      }

      // Decrypt opt-in encrypted `.env` / secrets if vault unlocked
      const secretsDir = path.join(cacheDir, 'secrets');
      if (existsSyncSafe(secretsDir)) {
        const encFiles = await listFilesUnder(secretsDir);
        if (encFiles.size > 0) {
          if (!this.vaultManager?.isUnlocked?.()) {
            wm.vaultNeedsUnlock = true;
          } else {
            wm.vaultNeedsUnlock = false;
            for (const [encRel, info] of encFiles.entries()) {
              if (!encRel.endsWith('.enc.json')) continue;
              const origRel = encRel.slice(0, -'.enc.json'.length);
              assertSafeRelativePath(origRel, { allowEmpty: false });
              const envObj = JSON.parse(await fs.readFile(info.absPath, 'utf8'));
              const plainBuf = this.vaultManager.decryptBuffer(envObj, `secret:${origRel}`);
              const remoteSha = sha256Buffer(plainBuf);
              const secretKey = `secret:${origRel}`;
              const baseSha = baseSnapshot[secretKey];
              const destAbs = path.join(projectDir, ...origRel.split('/'));
              const localExists = existsSyncSafe(destAbs);
              const localSha = localExists ? await sha256File(destAbs) : null;

              if (localExists && localSha === remoteSha) {
                nextBase[secretKey] = remoteSha;
                continue;
              }
              if (!localExists || !baseSha || localSha === baseSha) {
                await writeFileAtomic(destAbs, plainBuf, { mode: 0o600 });
                nextBase[secretKey] = remoteSha;
                pullSummary.decryptedSecrets.push(origRel);
              } else if (remoteSha !== baseSha) {
                const conflictRel = formatConflictRelPath(origRel, remoteDeviceTag);
                await writeFileAtomic(path.join(projectDir, ...conflictRel.split('/')), plainBuf, { mode: 0o600 });
                pullSummary.conflicts.push({
                  id: `${origRel}:${Date.now()}`,
                  relPath: origRel,
                  conflictRelPath: conflictRel,
                  remoteDevice: remoteDeviceTag,
                  isSecret: true,
                  createdAt: new Date().toISOString(),
                });
              }
            }
          }
        }
      }

      // Check Layer 1 lockfile drift on pull
      if (this.envBootstrap) {
        const bootCheck = await this.envBootstrap.checkProjectDrift(workspaceId, projectDir);
        if (bootCheck.drift.neverRecorded && bootCheck.detected.packageManagers.length > 0 && pullSummary.appliedFiles.length === 0) {
          // Record initial local baseline so future incoming lockfile updates trigger drift
          await this.envBootstrap.recordProjectBootstrap(workspaceId, bootCheck.detected);
        } else {
          wm.lockfileDrift = bootCheck.drift;
          pullSummary.lockfileDrift = bootCheck.drift;
        }
      }

      wm.lastSyncedBase = nextBase;
      if (pullSummary.conflicts.length > 0) {
        const existingConflictPaths = new Set((wm.conflicts || []).map(c => c.conflictRelPath));
        for (const c of pullSummary.conflicts) {
          if (!existingConflictPaths.has(c.conflictRelPath)) {
            wm.conflicts = [...(wm.conflicts || []), c];
          }
        }
      }
    }

    // Push Local -> Shadow `dsh-sync-projects`
    const pushSummary = {
      pushed: false,
      dirtyCount: 0,
      unpushedCommits: 0,
      oversizedFiles: [],
      encryptedSecrets: [],
    };

    if (doPush) {
      const latestGit = await inspectGitWorkspace(projectDir);
      const dirty = await listDirtyAndUntracked(projectDir);
      const extraIgnores = Array.isArray(cfg.extraIgnores) ? cfg.extraIgnores : [];
      const scannedTree = await scanDirectoryTree(projectDir, extraIgnores);
      const allowedSet = new Set(Object.keys(scannedTree));
      const unresolvedConflicts = new Set((wm.conflicts || []).map(c => c.relPath));

      let prevRemoteState = null;
      if (existsSyncSafe(path.join(cacheDir, 'state.json'))) {
        try {
          prevRemoteState = JSON.parse(await fs.readFile(path.join(cacheDir, 'state.json'), 'utf8'));
        } catch {
          prevRemoteState = null;
        }
      }
      const preservedOverlay = new Map();
      const preservedSecrets = new Map();
      for (const rel of unresolvedConflicts) {
        const prevOv = path.join(cacheDir, 'overlay', ...rel.split('/'));
        if (existsSyncSafe(prevOv)) {
          preservedOverlay.set(rel, {
            buf: await fs.readFile(prevOv),
            meta: prevRemoteState?.dirtyFiles?.[rel] || null,
          });
        }
        const prevSec = path.join(cacheDir, 'secrets', ...`${rel}.enc.json`.split('/'));
        if (existsSyncSafe(prevSec)) {
          preservedSecrets.set(rel, await fs.readFile(prevSec));
        }
      }

      // Clear previous overlay/, unpushed.bundle, staged.patch, secrets/ in shadow cache before writing current state
      await fs.rm(path.join(cacheDir, 'overlay'), { recursive: true, force: true });
      await fs.rm(path.join(cacheDir, 'unpushed.bundle'), { force: true });
      await fs.rm(path.join(cacheDir, 'staged.patch'), { force: true });
      await fs.rm(path.join(cacheDir, 'secrets'), { recursive: true, force: true });

      const dirtyFilesMeta = {};
      const oversized = [];
      const candidateRels = Array.from(new Set([...dirty.modifiedOrAdded, ...dirty.untracked])).sort();

      for (const rel of candidateRels) {
        if (isConflictCopyName(rel)) continue;
        if (unresolvedConflicts.has(rel)) continue;
        // Skip ignored build artifacts unless tracked by Git
        if (dirty.untracked.includes(rel) && !allowedSet.has(rel)) continue;

        const srcAbs = path.join(projectDir, ...rel.split('/'));
        if (!existsSyncSafe(srcAbs)) continue;
        const st = await fs.stat(srcAbs);
        if (!st.isFile()) continue;
        if (st.size > this.maxFileBytes) {
          oversized.push({ relPath: rel, size: st.size, limit: this.maxFileBytes });
          continue;
        }

        const data = await fs.readFile(srcAbs);
        const sha = sha256Buffer(data);
        dirtyFilesMeta[rel] = { sha256: sha, size: st.size };
        await writeFileAtomic(path.join(cacheDir, 'overlay', ...rel.split('/')), data);
      }
      for (const [rel, preserved] of preservedOverlay.entries()) {
        dirtyFilesMeta[rel] = preserved.meta || { sha256: sha256Buffer(preserved.buf), size: preserved.buf.length };
        await writeFileAtomic(path.join(cacheDir, 'overlay', ...rel.split('/')), preserved.buf);
      }

      const bundleRes = await createUnpushedBundle(projectDir, path.join(cacheDir, 'unpushed.bundle'));
      pushSummary.unpushedCommits = bundleRes.count || 0;

      const stagedPatch = await createStagedPatch(projectDir);
      if (stagedPatch.length > 0 && stagedPatch.length <= this.maxFileBytes) {
        await writeFileAtomic(path.join(cacheDir, 'staged.patch'), stagedPatch);
      }

      // Encrypt opt-in secrets
      const encryptedSecrets = [];
      const secretPaths = Array.isArray(cfg.encryptedSecrets) ? cfg.encryptedSecrets : [];
      const nextBase = { ...(wm.lastSyncedBase || {}) };
      if (secretPaths.length > 0 && this.vaultManager?.isUnlocked?.()) {
        for (const rawRel of secretPaths) {
          const rel = assertSafeRelativePath(rawRel, { allowEmpty: false });
          if (unresolvedConflicts.has(rel)) {
            if (preservedSecrets.has(rel)) {
              await writeFileAtomic(path.join(cacheDir, 'secrets', ...`${rel}.enc.json`.split('/')), preservedSecrets.get(rel));
              encryptedSecrets.push(rel);
            }
            continue;
          }
          const srcAbs = path.join(projectDir, ...rel.split('/'));
          if (!existsSyncSafe(srcAbs)) continue;
          const st = await fs.stat(srcAbs);
          if (!st.isFile() || st.size > this.maxFileBytes) continue;
          const plainBuf = await fs.readFile(srcAbs);
          const envObj = this.vaultManager.encryptBuffer(plainBuf, `secret:${rel}`);
          await writeFileAtomic(
            path.join(cacheDir, 'secrets', ...`${rel}.enc.json`.split('/')),
            JSON.stringify(envObj, null, 2) + '\n',
          );
          encryptedSecrets.push(rel);
          nextBase[`secret:${rel}`] = sha256Buffer(plainBuf);
        }
      }

      const bootstrap = await detectProjectBootstrap(projectDir);
      if (Array.isArray(cfg.requiredClis) && cfg.requiredClis.length > 0) {
        bootstrap.requiredClis = Array.from(new Set([...bootstrap.requiredClis, ...cfg.requiredClis]));
      }
      if (Array.isArray(cfg.postBootstrap) && cfg.postBootstrap.length > 0) {
        bootstrap.postBootstrap = [...cfg.postBootstrap];
      }

      const stateJson = {
        schemaVersion: 1,
        workspaceId,
        title,
        mode: 'git-delta',
        repoUrl: latestGit.originUrl,
        isWorktree: Boolean(latestGit.isWorktree),
        branch: latestGit.branch,
        headSha: latestGit.headSha,
        originBaseSha: latestGit.originBaseSha,
        hasUnpushedBundle: Boolean(bundleRes.created),
        hasStagedPatch: stagedPatch.length > 0,
        deletedTracked: dirty.deletedTracked.filter(rel => !isConflictCopyName(rel)),
        dirtyFiles: dirtyFilesMeta,
        encryptedSecrets,
        bootstrap,
        updatedByDeviceId: this.identity.deviceId,
        updatedByDeviceName: this.configStore.getState().deviceName || os.hostname(),
        updatedAt: new Date().toISOString(),
      };
      await writeFileAtomic(path.join(cacheDir, 'state.json'), JSON.stringify(stateJson, null, 2) + '\n');

      const pushRes = await commitAndPush(
        cacheDir,
        branchName,
        `dsh-project-sync(${stateJson.updatedByDeviceName}): ${reason}`,
        { env },
      );

      for (const [rel, m] of Object.entries(dirtyFilesMeta)) {
        nextBase[rel] = m.sha256;
      }
      for (const rel of stateJson.deletedTracked) {
        nextBase[rel] = DELETED_SENTINEL;
      }
      wm.lastSyncedBase = nextBase;
      if (pushRes.headSha) wm.lastSyncedSha = pushRes.headSha;
      wm.oversizedFiles = oversized;

      pushSummary.pushed = Boolean(pushRes.pushed);
      pushSummary.dirtyCount = Object.keys(dirtyFilesMeta).length;
      pushSummary.oversizedFiles = oversized;
      pushSummary.encryptedSecrets = encryptedSecrets;
    }

    wm.lastSyncAt = new Date().toISOString();
    wm.status = (wm.conflicts?.length || 0) > 0 || wm.branchDivergence ? 'conflict' : 'idle';
    await this.#saveMeta();
    this.#emitStatus();
    this.#emitProgress({ scope: 'project', workspaceId, phase: 'done', pullSummary, pushSummary });

    return {
      workspaceId,
      mode: 'git-delta',
      pullSummary,
      pushSummary,
    };
  }

  async #syncSnapshotWorkspace({
    workspaceId,
    projectDir,
    title,
    cacheDir,
    branchName,
    remoteExists,
    cfg,
    direction,
    env,
    reason,
  }) {
    const wm = this.#getWsMeta(workspaceId);
    wm.mode = 'snapshot';
    wm.repoUrl = null;
    wm.isWorktree = false;
    wm.branch = null;

    const pullSummary = { appliedFiles: [], deletedFiles: [], conflicts: [], decryptedSecrets: [] };
    const pushSummary = { pushed: false, fileCount: 0, oversizedFiles: [], encryptedSecrets: [] };
    const extraIgnores = Array.isArray(cfg.extraIgnores) ? cfg.extraIgnores : [];
    const baseSnapshot = { ...(wm.lastSyncedBase || {}) };

    const doPull = direction === 'both' || direction === 'pull';
    const doPush = direction === 'both' || direction === 'push';

    if (doPull && remoteExists && existsSyncSafe(path.join(cacheDir, 'state.json'))) {
      const remoteState = JSON.parse(await fs.readFile(path.join(cacheDir, 'state.json'), 'utf8'));
      const remoteDeviceTag = remoteState.updatedByDeviceName || remoteState.updatedByDeviceId || 'remote';
      const filesDir = path.join(cacheDir, 'files');
      const remoteFiles = await listFilesUnder(filesDir);
      const localFiles = await scanDirectoryTree(projectDir, extraIgnores);

      const allPaths = Array.from(new Set([
        ...Object.keys(localFiles).filter(p => !isConflictCopyName(p)),
        ...remoteFiles.keys(),
        ...Object.keys(baseSnapshot).filter(p => !p.startsWith('secret:')),
      ])).sort();

      const nextBase = { ...baseSnapshot };

      for (const rel of allPaths) {
        if (isConflictCopyName(rel)) continue;
        const l = localFiles[rel];
        const r = remoteFiles.get(rel);
        const b = baseSnapshot[rel];
        const destAbs = path.join(projectDir, ...rel.split('/'));

        if (l && r && l.sha256 === r.sha256) {
          nextBase[rel] = r.sha256;
          continue;
        }

        const localChanged = Boolean((l && !b) || (!l && b) || (l && b && l.sha256 !== b));
        const remoteChanged = Boolean((r && !b) || (!r && b) || (r && b && r.sha256 !== b));

        if (remoteChanged && !localChanged) {
          if (r) {
            await writeFileAtomic(destAbs, await fs.readFile(r.absPath));
            nextBase[rel] = r.sha256;
            pullSummary.appliedFiles.push(rel);
          } else if (l) {
            await fs.rm(destAbs, { force: true });
            delete nextBase[rel];
            pullSummary.deletedFiles.push(rel);
          }
        } else if (localChanged && remoteChanged) {
          if (l && r) {
            const conflictRel = formatConflictRelPath(rel, remoteDeviceTag);
            await writeFileAtomic(path.join(projectDir, ...conflictRel.split('/')), await fs.readFile(r.absPath));
            const conflictRec = {
              id: `${rel}:${Date.now()}`,
              relPath: rel,
              conflictRelPath: conflictRel,
              remoteDevice: remoteDeviceTag,
              createdAt: new Date().toISOString(),
            };
            pullSummary.conflicts.push(conflictRec);
          } else if (!l && r) {
            await writeFileAtomic(destAbs, await fs.readFile(r.absPath));
            nextBase[rel] = r.sha256;
            pullSummary.appliedFiles.push(rel);
          }
        }
      }

      wm.lastSyncedBase = nextBase;
      if (pullSummary.conflicts.length > 0) {
        wm.conflicts = [...(wm.conflicts || []), ...pullSummary.conflicts];
      }
    }

    if (doPush) {
      const localFiles = await scanDirectoryTree(projectDir, extraIgnores);
      const unresolvedConflicts = new Set((wm.conflicts || []).map(c => c.relPath));
      const preservedFiles = new Map();
      for (const rel of unresolvedConflicts) {
        const prevFile = path.join(cacheDir, 'files', ...rel.split('/'));
        if (existsSyncSafe(prevFile)) {
          preservedFiles.set(rel, await fs.readFile(prevFile));
        }
      }
      await fs.rm(path.join(cacheDir, 'files'), { recursive: true, force: true });
      await fs.rm(path.join(cacheDir, 'secrets'), { recursive: true, force: true });

      const filesMeta = {};
      const oversized = [];
      const nextBase = { ...(wm.lastSyncedBase || {}) };

      for (const [rel, info] of Object.entries(localFiles)) {
        if (isConflictCopyName(rel)) continue;
        if (unresolvedConflicts.has(rel)) continue;
        if (info.size > this.maxFileBytes) {
          oversized.push({ relPath: rel, size: info.size, limit: this.maxFileBytes });
          continue;
        }
        const srcAbs = path.join(projectDir, ...rel.split('/'));
        await writeFileAtomic(path.join(cacheDir, 'files', ...rel.split('/')), await fs.readFile(srcAbs));
        filesMeta[rel] = { sha256: info.sha256, size: info.size };
        nextBase[rel] = info.sha256;
      }
      for (const [rel, buf] of preservedFiles.entries()) {
        await writeFileAtomic(path.join(cacheDir, 'files', ...rel.split('/')), buf);
        filesMeta[rel] = { sha256: sha256Buffer(buf), size: buf.length };
      }

      for (const k of Object.keys(nextBase)) {
        if (!k.startsWith('secret:') && !filesMeta[k]) {
          delete nextBase[k];
        }
      }

      const bootstrap = await detectProjectBootstrap(projectDir);
      const stateJson = {
        schemaVersion: 1,
        workspaceId,
        title,
        mode: 'snapshot',
        dirtyFiles: filesMeta,
        bootstrap,
        updatedByDeviceId: this.identity.deviceId,
        updatedByDeviceName: this.configStore.getState().deviceName || os.hostname(),
        updatedAt: new Date().toISOString(),
      };
      await writeFileAtomic(path.join(cacheDir, 'state.json'), JSON.stringify(stateJson, null, 2) + '\n');

      const pushRes = await commitAndPush(
        cacheDir,
        branchName,
        `dsh-snapshot(${stateJson.updatedByDeviceName}): ${reason}`,
        { env },
      );
      await compactOrphanHistory(cacheDir, branchName, 20, { env });

      wm.lastSyncedBase = nextBase;
      if (pushRes.headSha) wm.lastSyncedSha = pushRes.headSha;
      wm.oversizedFiles = oversized;
      pushSummary.pushed = Boolean(pushRes.pushed);
      pushSummary.fileCount = Object.keys(filesMeta).length;
      pushSummary.oversizedFiles = oversized;
    }

    wm.lastSyncAt = new Date().toISOString();
    wm.status = (wm.conflicts?.length || 0) > 0 ? 'conflict' : 'idle';
    await this.#saveMeta();
    this.#emitStatus();
    this.#emitProgress({ scope: 'project', workspaceId, phase: 'done', pullSummary, pushSummary });

    return {
      workspaceId,
      mode: 'snapshot',
      pullSummary,
      pushSummary,
    };
  }

  /**
   * One-click "Clone & Sync Here" for workspaces synced from another PC.
   * @param {string} workspaceId
   * @param {{ targetDir?: string, useWorktree?: boolean, primaryRepoDir?: string }} [opts]
   */
  async cloneAndSyncWorkspace(workspaceId, opts = {}) {
    const cloudProjects = await this.discoverCloudWorkspaces();
    const entry = cloudProjects.find(p => p.workspaceId === workspaceId);
    if (!entry) {
      throw new Error(`Cloud workspace not found: ${workspaceId}`);
    }

    const cloudCfg = this.configStore.getState().cloud || {};
    const projectsRoot = cloudCfg.projectsRoot || path.join(os.homedir(), 'DSH-Projects');
    const targetDir = opts.targetDir
      ? path.resolve(opts.targetDir)
      : path.join(projectsRoot, sanitizeDirSegment(entry.title || workspaceId, workspaceId));

    const { remoteUrl, runWithEnv } = await this.#resolveRemoteAndEnv();
    const cacheDir = path.join(this.projectsCacheDir, sanitizeDirSegment(workspaceId, 'ws'));
    const branchName = `ws/${workspaceId}`;

    let remoteState = null;
    await runWithEnv(async (env) => {
      await ensureShadowRepo(cacheDir, remoteUrl, { branch: branchName });
      const fetchRes = await fetchBranch(cacheDir, 'origin', branchName, { env });
      if (!fetchRes.remoteExists) {
        throw new Error(`Cloud branch "${branchName}" does not exist yet on dsh-sync-projects`);
      }
      await checkoutOrCreateBranch(cacheDir, branchName, { startPoint: `refs/remotes/origin/${branchName}` });
      if (existsSyncSafe(path.join(cacheDir, 'state.json'))) {
        remoteState = JSON.parse(await fs.readFile(path.join(cacheDir, 'state.json'), 'utf8'));
      }
    });

    const mode = remoteState?.mode || (entry.repoUrl ? 'git-delta' : 'snapshot');
    let cloneRes = null;

    if (mode === 'git-delta') {
      const repoUrl = remoteState?.repoUrl || entry.repoUrl;
      if (!repoUrl) {
        throw new Error(`Missing repoUrl for git-delta workspace "${workspaceId}"`);
      }
      let existingPrimary = opts.primaryRepoDir || '';
      if (!existingPrimary && opts.useWorktree) {
        const match = cloudProjects.find(
          p => p.hydratedLocally && p.repoUrl === repoUrl && !p.isWorktree && p.workspaceId !== workspaceId,
        );
        if (match) existingPrimary = match.localPath;
      }
      await runWithEnv(async (env) => {
        cloneRes = await cloneOrAddWorktree({
          repoUrl,
          targetDir,
          branch: remoteState?.branch || entry.branch || undefined,
          existingPrimaryRepoDir: existingPrimary || undefined,
          env,
        });
      });
    } else {
      await fs.mkdir(targetDir, { recursive: true });
      cloneRes = { mode: 'snapshot', targetDir };
    }

    await this.configStore.setWorkspaceMapping(workspaceId, targetDir);
    await this.configStore.upsertProjectCloudConfig(workspaceId, { mode });

    // Register workspace in DSH workspaceRegistry / workspace.json
    const reg = this.hostServices?.workspaceRegistry;
    if (reg && typeof reg.create === 'function') {
      await reg.create(targetDir, remoteState?.title || entry.title || path.basename(targetDir)).catch(() => {});
    }
    const wsJsonPath = path.join(this.dshHome, 'storages', 'workspace.json');
    let doc;
    try {
      doc = JSON.parse(await fs.readFile(wsJsonPath, 'utf8'));
    } catch {
      doc = { unit: { name: 'workspace', version: 2 }, global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } };
    }
    doc.global = doc.global || { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] };
    doc.global.workspaceIds = Array.isArray(doc.global.workspaceIds) ? doc.global.workspaceIds : [];
    doc.tables = doc.tables || {};
    doc.tables.workspaces = doc.tables.workspaces || {};
    const targetKey = normalizeRemotePathKey(targetDir);
    const existingEntryId = Object.keys(doc.tables.workspaces).find(
      id => doc.tables.workspaces[id]?.path && normalizeRemotePathKey(doc.tables.workspaces[id].path) === targetKey,
    );
    if (!existingEntryId) {
      const regId = doc.tables.workspaces[workspaceId] ? `${workspaceId}-local` : workspaceId;
      doc.tables.workspaces[regId] = {
        path: targetDir,
        title: remoteState?.title || entry.title || path.basename(targetDir),
        sessionIds: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      if (!doc.global.workspaceIds.includes(regId)) doc.global.workspaceIds.push(regId);
      await writeFileAtomic(wsJsonPath, JSON.stringify(doc, null, 2) + '\n');
    }

    // Hydrate unpushed.bundle, overlay/, and encrypted secrets
    const syncRes = await this.syncWorkspaceNow(workspaceId, { direction: 'pull', mode, reason: 'clone-and-sync' });
    const bootstrap = await detectProjectBootstrap(targetDir);

    this.refreshWatchers();
    this.#emitStatus();

    return {
      ok: true,
      workspaceId,
      targetDir,
      mode,
      cloneResult: cloneRes,
      syncResult: syncRes,
      bootstrap,
    };
  }

  /**
   * Resolve a saved conflict copy (`keep-local` | `use-incoming` | `keep-both`).
   */
  async resolveConflict(workspaceId, conflictPathOrId, resolution = 'keep-local') {
    const wsInfo = await this.#resolveWorkspaceLocalPath(workspaceId);
    if (!wsInfo) throw new Error(`Workspace not found: ${workspaceId}`);
    const wm = this.#getWsMeta(workspaceId);
    const list = wm.conflicts || [];
    const idx = list.findIndex(
      c => c.id === conflictPathOrId || c.conflictRelPath === conflictPathOrId || c.relPath === conflictPathOrId,
    );
    if (idx < 0) {
      throw new Error(`Conflict not found: ${conflictPathOrId}`);
    }
    const conflict = list[idx];
    const localAbs = path.join(wsInfo.localPath, ...conflict.relPath.split('/'));
    const conflictAbs = path.join(wsInfo.localPath, ...conflict.conflictRelPath.split('/'));

    if (resolution === 'keep-local') {
      await fs.rm(conflictAbs, { force: true });
    } else if (resolution === 'use-incoming') {
      if (existsSyncSafe(conflictAbs)) {
        const incomingBuf = await fs.readFile(conflictAbs);
        await writeFileAtomic(localAbs, incomingBuf);
        await fs.rm(conflictAbs, { force: true });
        wm.lastSyncedBase[conflict.isSecret ? `secret:${conflict.relPath}` : conflict.relPath] = sha256Buffer(incomingBuf);
      }
    } else if (resolution === 'keep-both') {
      // Leave both files on disk and dismiss alert
    } else {
      throw new Error(`Unknown conflict resolution: ${resolution}`);
    }

    wm.conflicts.splice(idx, 1);
    wm.status = wm.conflicts.length > 0 || wm.branchDivergence ? 'conflict' : 'idle';
    await this.#saveMeta();
    this.#emitStatus();
    return { ok: true, resolution, conflict, remainingConflicts: wm.conflicts.length };
  }

  /**
   * Resolve local/remote commit divergence (`create-temp-branch` | `rebase-local` | `keep-local`).
   */
  async resolveBranchDivergence(workspaceId, action = 'keep-local') {
    const wsInfo = await this.#resolveWorkspaceLocalPath(workspaceId);
    if (!wsInfo) throw new Error(`Workspace not found: ${workspaceId}`);
    const wm = this.#getWsMeta(workspaceId);
    const div = wm.branchDivergence;
    if (!div) throw new Error(`No branch divergence recorded for ${workspaceId}`);

    if (action === 'create-temp-branch') {
      const tempBranch = `dsh-sync-incoming-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
      await runGitOrThrow(['branch', tempBranch, div.incomingRef], { cwd: wsInfo.localPath });
    } else if (action === 'rebase-local') {
      await runGitOrThrow(['rebase', div.incomingSha], { cwd: wsInfo.localPath });
    } else if (action !== 'keep-local') {
      throw new Error(`Unknown branch divergence action: ${action}`);
    }

    wm.branchDivergence = null;
    wm.status = (wm.conflicts?.length || 0) > 0 ? 'conflict' : 'idle';
    await this.#saveMeta();
    this.#emitStatus();
    return { ok: true, action };
  }

  async syncAll({ direction = 'both', reason = 'sync-all' } = {}) {
    const projects = await this.discoverCloudWorkspaces();
    const cloudCfg = this.configStore.getState().cloud || {};
    const results = [];
    for (const p of projects) {
      if (p.paused) continue;
      if (!p.hydratedLocally) {
        if (cloudCfg.autoCloneNewProjects && p.hasCloudBranch) {
          const cloned = await this.cloneAndSyncWorkspace(p.workspaceId).catch(err => ({ ok: false, error: err.message }));
          results.push({ workspaceId: p.workspaceId, action: 'auto-clone', result: cloned });
        }
        continue;
      }
      if (p.mode === 'unconfigured-nongit') continue;
      try {
        const res = await this.syncWorkspaceNow(p.workspaceId, { direction, mode: p.mode, reason });
        results.push({ workspaceId: p.workspaceId, action: 'sync', result: res });
      } catch (err) {
        results.push({ workspaceId: p.workspaceId, action: 'error', error: err?.message || String(err) });
      }
    }
    return results;
  }

  refreshWatchers() {
    this.stopWatchers();
    const cloudCfg = this.configStore.getState().cloud || {};
    if (!cloudCfg.enabled || cloudCfg.paused || this.disposed) return;

    void this.#listLocalWorkspaces().then((localMap) => {
      if (this.disposed) return;
      const projectConfigs = cloudCfg.projectConfigs || {};
      const debounceMs = Math.max(1000, Number(cloudCfg.pushDebounceMs) || 10_000);

      for (const [wsId, info] of localMap.entries()) {
        if (projectConfigs[wsId]?.paused) continue;
        if (!existsSyncSafe(info.localPath)) continue;

        const entry = { watchers: [], timer: null };
        const schedulePush = (trigger) => {
          if (this.disposed) return;
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = setTimeout(() => {
            entry.timer = null;
            if (this.disposed) return;
            void this.syncWorkspaceNow(wsId, { direction: 'push', reason: `watch:${trigger}` }).catch((err) => {
              this.logger?.debug?.(`[dsh-multi-pc] Project watch sync skipped (${wsId}): ${err?.message || err}`);
            });
          }, debounceMs);
          if (entry.timer.unref) entry.timer.unref();
        };

        try {
          const rootWatcher = fsSync.watch(info.localPath, { recursive: true }, (_evt, filename) => {
            if (!filename) return;
            const norm = toPosixRel(String(filename));
            if (!norm) return;
            if (isConflictCopyName(norm)) return;
            const first = norm.split('/')[0];
            if (AGENT_DEFER_POLL_WATCH_SKIP.has(first)) return;
            if (norm.endsWith('.tmp') || norm.endsWith('.swp')) return;
            schedulePush(norm);
          });
          entry.watchers.push(rootWatcher);
        } catch {
          // recursive watch unsupported on some Linux kernels; rely on poll/manual sync
        }

        // Targeted watch on .git/HEAD and .git/refs/heads for commit/branch changes
        for (const sub of ['.git/HEAD', '.git/refs/heads']) {
          const target = path.join(info.localPath, ...sub.split('/'));
          if (!existsSyncSafe(target)) continue;
          try {
            const w = fsSync.watch(target, () => schedulePush(sub));
            entry.watchers.push(w);
          } catch {
            // ignore
          }
        }

        this.watchers.set(wsId, entry);
      }
    }).catch(() => {});
  }

  stopWatchers() {
    for (const entry of this.watchers.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      for (const w of entry.watchers) {
        try {
          w.close();
        } catch {
          // ignore
        }
      }
    }
    this.watchers.clear();
  }

  startLoops() {
    this.stopLoops();
    const cloudCfg = this.configStore.getState().cloud || {};
    if (!cloudCfg.enabled || cloudCfg.paused || this.disposed) return;
    this.refreshWatchers();

    const intervalMs = Math.max(10, Number(cloudCfg.pollIntervalSec) || 25) * 1000;
    this.pollTimer = setInterval(() => {
      void this.pollOnce().catch((err) => {
        this.logger?.debug?.(`[dsh-multi-pc] Cloud project poll error: ${err?.message || err}`);
      });
    }, intervalMs);
    if (this.pollTimer.unref) this.pollTimer.unref();
  }

  async pollOnce() {
    const cloudCfg = this.configStore.getState().cloud || {};
    if (!cloudCfg.enabled || cloudCfg.paused || this.disposed) return { skipped: true };

    if (this.remoteUrlOverride) {
      return await this.syncAll({ direction: 'both', reason: 'poll' });
    }
    const authStatus = this.githubAuth?.getStatus?.();
    if (!authStatus?.authenticated || !authStatus.login) return { skipped: true };

    const projects = await this.discoverCloudWorkspaces();
    const repoName = cloudCfg.projectsRepoName || 'dsh-sync-projects';
    const resList = [];
    for (const p of projects) {
      if (p.paused) continue;
      if (!p.hydratedLocally) {
        if (cloudCfg.autoCloneNewProjects && p.hasCloudBranch) {
          await this.cloneAndSyncWorkspace(p.workspaceId).catch(() => {});
        }
        continue;
      }
      if (p.mode === 'unconfigured-nongit') continue;
      const refRes = await this.githubApi.pollBranchRef(authStatus.login, repoName, `ws/${p.workspaceId}`);
      if (refRes.notModified || refRes.missing) continue;
      const metaRec = this.meta.workspaces[p.workspaceId];
      if (refRes.sha && metaRec?.lastSyncedSha && refRes.sha === metaRec.lastSyncedSha) continue;
      const syncRes = await this.syncWorkspaceNow(p.workspaceId, { direction: 'pull', reason: 'etag-poll' });
      resList.push(syncRes);
    }
    return { synced: resList.length, results: resList };
  }

  stopLoops() {
    this.stopWatchers();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  dispose() {
    this.disposed = true;
    this.stopLoops();
  }
}
