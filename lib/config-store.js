/**
 * Atomic persistent configuration & state store in <DSH_HOME>/multi-pc/state.json.
 * Manages device settings, paired peers, shared projects (auto-discovered from
 * <DSH_HOME>/storages/workspace.json), mirror definitions, sync preferences,
 * cross-OS project path mappings, and the active remote project binding for AI tools.
 */
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import {
  isCompatibleLocalAbsPath,
  isPathUnderDir,
  normalizeRemotePathKey,
  resolveDshHome,
  resolveMultiPcDir,
  resolveProfileName,
  slugifyId,
  writeFileAtomic,
} from './paths.js';

export const DEFAULT_SYNC_CATEGORIES = ['sessions', 'plugins', 'skills', 'settings', 'credentials'];
export const DEFAULT_CLOUD_CATEGORIES = ['settings', 'plugins', 'sessions', 'workspaces', 'skills', 'toolchain', 'vault'];

export function defaultCloudState() {
  return {
    enabled: false,
    paused: false,
    legacyP2pEnabled: false,
    stateRepoName: 'dsh-sync-state',
    projectsRepoName: 'dsh-sync-projects',
    categories: [...DEFAULT_CLOUD_CATEGORIES],
    pollIntervalSec: 25,
    pushDebounceMs: 10_000,
    projectsRoot: path.join(os.homedir(), 'DSH-Projects'),
    autoCloneNewProjects: false,
    syncDotfiles: false,
    installPluginsOnPull: true,
    workspaceMappings: {},
    projectConfigs: {},
  };
}

export function defaultState() {
  return {
    version: 1,
    deviceName: os.hostname() || 'DSH-PC',
    listenPort: 48731,
    lanDiscovery: true,
    tunnel: {
      autoStart: false,
      binaryPath: '',
    },
    sync: {
      categories: [...DEFAULT_SYNC_CATEGORIES],
      autoSyncMinutes: 0,
      installPluginsOnPull: true,
      projectMappings: [],
    },
    cloud: defaultCloudState(),
    peers: [],
    sharedProjects: [],
    hiddenWorkspaceIds: [],
    remoteWorkspaces: [],
    mirrors: [],
    activeRemote: null,
  };
}

export class ConfigStore {
  /**
   * @param {{ dshHome?: string, profile?: string, logger?: any }} [opts]
   */
  constructor(opts = {}) {
    this.dshHome = resolveDshHome(opts.dshHome);
    this.profile = resolveProfileName(opts.profile);
    this.multiPcDir = resolveMultiPcDir(this.dshHome);
    this.statePath = path.join(this.multiPcDir, 'state.json');
    this.logger = opts.logger;
    this.state = defaultState();
    this.writeChain = Promise.resolve();
    this.listeners = new Set();
  }

  /**
   * Subscribe to state changes.
   * @param {(state: any) => void} fn
   * @returns {() => void}
   */
  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  #emit() {
    const snap = this.getState();
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  /**
   * Load state from disk and merge auto-discovered DSH workspaces.
   */
  async load() {
    await fs.mkdir(this.multiPcDir, { recursive: true });
    let loaded = null;
    try {
      const raw = await fs.readFile(this.statePath, 'utf8');
      loaded = JSON.parse(raw);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        this.logger?.warn?.(`[dsh-multi-pc] Failed to read state.json: ${err?.message || err}`);
      }
    }
    this.state = this.#normalizeState(loaded);
    await this.refreshDiscoveredProjects();
    if (!loaded) {
      await this.#persist();
    }
    return this.getState();
  }

  #normalizeState(raw) {
    const base = defaultState();
    if (!raw || typeof raw !== 'object') return base;
    return {
      version: 1,
      deviceName: typeof raw.deviceName === 'string' && raw.deviceName.trim() ? raw.deviceName.trim() : base.deviceName,
      listenPort: Number.isInteger(raw.listenPort) && raw.listenPort >= 0 && raw.listenPort <= 65535 ? raw.listenPort : base.listenPort,
      lanDiscovery: typeof raw.lanDiscovery === 'boolean' ? raw.lanDiscovery : base.lanDiscovery,
      tunnel: {
        autoStart: Boolean(raw.tunnel?.autoStart),
        binaryPath: typeof raw.tunnel?.binaryPath === 'string' ? raw.tunnel.binaryPath.trim() : '',
      },
      sync: {
        categories: Array.isArray(raw.sync?.categories)
          ? raw.sync.categories.filter(c => DEFAULT_SYNC_CATEGORIES.includes(c))
          : [...DEFAULT_SYNC_CATEGORIES],
        autoSyncMinutes: Number.isFinite(raw.sync?.autoSyncMinutes) && raw.sync.autoSyncMinutes >= 0
          ? Math.floor(raw.sync.autoSyncMinutes)
          : 0,
        installPluginsOnPull: raw.sync?.installPluginsOnPull !== false,
        projectMappings: Array.isArray(raw.sync?.projectMappings) ? raw.sync.projectMappings : [],
      },
      cloud: {
        enabled: Boolean(raw.cloud?.enabled),
        paused: Boolean(raw.cloud?.paused),
        legacyP2pEnabled: Boolean(raw.cloud?.legacyP2pEnabled),
        stateRepoName: typeof raw.cloud?.stateRepoName === 'string' && raw.cloud.stateRepoName.trim()
          ? raw.cloud.stateRepoName.trim()
          : base.cloud.stateRepoName,
        projectsRepoName: typeof raw.cloud?.projectsRepoName === 'string' && raw.cloud.projectsRepoName.trim()
          ? raw.cloud.projectsRepoName.trim()
          : base.cloud.projectsRepoName,
        categories: Array.isArray(raw.cloud?.categories)
          ? raw.cloud.categories.filter(c => DEFAULT_CLOUD_CATEGORIES.includes(c))
          : [...DEFAULT_CLOUD_CATEGORIES],
        pollIntervalSec: Number.isFinite(raw.cloud?.pollIntervalSec) && raw.cloud.pollIntervalSec >= 10
          ? Math.floor(raw.cloud.pollIntervalSec)
          : base.cloud.pollIntervalSec,
        pushDebounceMs: Number.isFinite(raw.cloud?.pushDebounceMs) && raw.cloud.pushDebounceMs >= 500
          ? Math.floor(raw.cloud.pushDebounceMs)
          : base.cloud.pushDebounceMs,
        projectsRoot: typeof raw.cloud?.projectsRoot === 'string' && raw.cloud.projectsRoot.trim()
          ? raw.cloud.projectsRoot.trim()
          : base.cloud.projectsRoot,
        autoCloneNewProjects: Boolean(raw.cloud?.autoCloneNewProjects),
        syncDotfiles: Boolean(raw.cloud?.syncDotfiles),
        installPluginsOnPull: raw.cloud?.installPluginsOnPull !== false,
        workspaceMappings: raw.cloud?.workspaceMappings && typeof raw.cloud.workspaceMappings === 'object' && !Array.isArray(raw.cloud.workspaceMappings)
          ? { ...raw.cloud.workspaceMappings }
          : {},
        projectConfigs: raw.cloud?.projectConfigs && typeof raw.cloud.projectConfigs === 'object' && !Array.isArray(raw.cloud.projectConfigs)
          ? structuredClone(raw.cloud.projectConfigs)
          : {},
      },
      peers: Array.isArray(raw.peers) ? raw.peers.map(p => ({ ...p })).filter(p => p.deviceId && p.pubKey) : [],
      sharedProjects: Array.isArray(raw.sharedProjects)
        ? raw.sharedProjects.map(p => ({ ...p })).filter(p => p.id && p.path)
        : [],
      hiddenWorkspaceIds: Array.isArray(raw.hiddenWorkspaceIds) ? [...raw.hiddenWorkspaceIds] : [],
      remoteWorkspaces: Array.isArray(raw.remoteWorkspaces)
        ? raw.remoteWorkspaces
            .filter(r => r && typeof r.localPath === 'string' && r.localPath.trim() && typeof r.remotePath === 'string' && r.remotePath.trim())
            .map(r => ({
              localPath: String(r.localPath).trim(),
              localWorkspaceId: typeof r.localWorkspaceId === 'string' ? r.localWorkspaceId : '',
              peerId: typeof r.peerId === 'string' ? r.peerId : '',
              peerName: typeof r.peerName === 'string' ? r.peerName : '',
              remoteWorkspaceId: typeof r.remoteWorkspaceId === 'string' ? r.remoteWorkspaceId : '',
              remoteProjectId: typeof r.remoteProjectId === 'string' ? r.remoteProjectId : '',
              remotePath: String(r.remotePath).trim(),
              title: typeof r.title === 'string' ? r.title : '',
              displayTitle: typeof r.displayTitle === 'string' ? r.displayTitle : '',
              isStub: r.isStub !== false,
              createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
              updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : '',
            }))
        : [],
      mirrors: Array.isArray(raw.mirrors) ? raw.mirrors.map(m => ({ ...m })).filter(m => m.id && m.peerId && m.localPath) : [],
      activeRemote: raw.activeRemote && typeof raw.activeRemote === 'object' && raw.activeRemote.peerId && raw.activeRemote.projectId
        ? { ...raw.activeRemote }
        : null,
    };
  }

  getState() {
    return structuredClone(this.state);
  }

  async #persist() {
    const payload = JSON.stringify(this.state, null, 2) + '\n';
    this.writeChain = this.writeChain.then(() => writeFileAtomic(this.statePath, payload));
    await this.writeChain;
  }

  /**
   * Mutate state safely, persist atomically, and notify subscribers.
   * @param {(state: any) => void | Promise<void>} mutator
   */
  async update(mutator) {
    await mutator(this.state);
    this.state = this.#normalizeState(this.state);
    await this.#persist();
    this.#emit();
    return this.getState();
  }

  /**
   * Read <DSH_HOME>/storages/workspace.json and register any new DSH workspaces
   * into sharedProjects (preserving user customizations & hidden deletions).
   */
  async refreshDiscoveredProjects() {
    const wsPath = path.join(this.dshHome, 'storages', 'workspace.json');
    try {
      const raw = await fs.readFile(wsPath, 'utf8');
      const parsed = JSON.parse(raw);
      const workspaces = parsed?.tables?.workspaces;
      if (!workspaces || typeof workspaces !== 'object') return this.getSharedProjects();

      let changed = false;
      const beforeCount = this.state.sharedProjects.length;
      this.state.sharedProjects = this.state.sharedProjects.filter((p) => {
        if (!p.autoDiscovered) return true;
        if (this.isRemoteWorkspaceStubPath(p.path)) return false;
        const rw = this.findRemoteWorkspaceByLocalPath(p.path);
        return !(rw && rw.isStub);
      });
      if (this.state.sharedProjects.length !== beforeCount) {
        changed = true;
      }

      const hidden = new Set(this.state.hiddenWorkspaceIds || []);
      for (const [wsId, rec] of Object.entries(workspaces)) {
        if (!rec || typeof rec.path !== 'string' || !rec.path.trim()) continue;
        if (hidden.has(wsId)) continue;
        if (!isCompatibleLocalAbsPath(rec.path)) continue;
        if (this.isRemoteWorkspaceStubPath(rec.path)) continue;
        const rw = this.findRemoteWorkspaceByLocalPath(rec.path);
        if (rw && rw.isStub) continue;
        const resolvedPath = path.resolve(rec.path);
        const existing = this.state.sharedProjects.find(
          p => p.workspaceId === wsId || path.resolve(p.path).toLowerCase() === resolvedPath.toLowerCase(),
        );
        if (!existing) {
          const baseName = rec.title || path.basename(resolvedPath) || 'workspace';
          this.state.sharedProjects.push({
            id: `${slugifyId(baseName)}-${wsId.slice(0, 6)}`,
            workspaceId: wsId,
            name: baseName,
            path: resolvedPath,
            readOnly: false,
            autoDiscovered: true,
          });
          changed = true;
        }
      }
      if (changed) {
        await this.#persist();
        this.#emit();
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        this.logger?.warn?.(`[dsh-multi-pc] workspace.json read skipped: ${err?.message || err}`);
      }
    }
    return this.getSharedProjects();
  }

  getSharedProjects() {
    return this.state.sharedProjects.map(p => ({ ...p }));
  }

  getProject(projectId) {
    return this.state.sharedProjects.find(p => p.id === projectId || p.workspaceId === projectId) || null;
  }

  async addSharedProject({ name, path: projectPath, readOnly = false }) {
    if (!projectPath || typeof projectPath !== 'string') {
      throw new Error('Project path is required');
    }
    const resolved = path.resolve(projectPath.trim());
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`Not a directory: ${resolved}`);
    }
    const displayName = (name && name.trim()) || path.basename(resolved) || 'project';
    let created;
    await this.update((s) => {
      const dup = s.sharedProjects.find(p => path.resolve(p.path).toLowerCase() === resolved.toLowerCase());
      if (dup) {
        dup.name = displayName;
        dup.readOnly = Boolean(readOnly);
        created = { ...dup };
        return;
      }
      let candidateId = slugifyId(displayName);
      if (s.sharedProjects.some(p => p.id === candidateId)) {
        candidateId = `${candidateId}-${crypto.randomBytes(3).toString('hex')}`;
      }
      created = {
        id: candidateId,
        name: displayName,
        path: resolved,
        readOnly: Boolean(readOnly),
        autoDiscovered: false,
      };
      s.sharedProjects.push(created);
    });
    return created;
  }

  async removeSharedProject(projectId) {
    await this.update((s) => {
      const target = s.sharedProjects.find(p => p.id === projectId);
      if (target?.workspaceId && !s.hiddenWorkspaceIds.includes(target.workspaceId)) {
        s.hiddenWorkspaceIds.push(target.workspaceId);
      }
      s.sharedProjects = s.sharedProjects.filter(p => p.id !== projectId);
    });
  }

  async setProjectReadOnly(projectId, readOnly) {
    await this.update((s) => {
      const target = s.sharedProjects.find(p => p.id === projectId);
      if (!target) throw new Error(`Unknown project: ${projectId}`);
      target.readOnly = Boolean(readOnly);
    });
  }

  getPeers() {
    return this.state.peers.map(p => ({ ...p }));
  }

  getPeer(deviceId) {
    return this.state.peers.find(p => p.deviceId === deviceId) || null;
  }

  async upsertPeer(peer) {
    let saved;
    await this.update((s) => {
      const idx = s.peers.findIndex(p => p.deviceId === peer.deviceId);
      const mergedUrls = Array.from(new Set([
        ...(Array.isArray(peer.urls) ? peer.urls : []),
        ...(idx >= 0 && Array.isArray(s.peers[idx].urls) ? s.peers[idx].urls : []),
      ].filter(Boolean)));
      const record = {
        ...(idx >= 0 ? s.peers[idx] : {}),
        ...peer,
        urls: mergedUrls,
        updatedAt: new Date().toISOString(),
      };
      if (!record.pairedAt) record.pairedAt = record.updatedAt;
      if (idx >= 0) s.peers[idx] = record;
      else s.peers.push(record);
      saved = { ...record };
    });
    return saved;
  }

  async removePeer(deviceId) {
    await this.update((s) => {
      s.peers = s.peers.filter(p => p.deviceId !== deviceId);
      if (s.activeRemote?.peerId === deviceId) {
        s.activeRemote = null;
      }
      s.mirrors = s.mirrors.filter(m => m.peerId !== deviceId);
    });
  }

  async setActiveRemote(binding) {
    await this.update((s) => {
      if (!binding || !binding.peerId || !binding.projectId) {
        s.activeRemote = null;
      } else {
        s.activeRemote = {
          peerId: String(binding.peerId),
          peerName: String(binding.peerName || binding.peerId),
          projectId: String(binding.projectId),
          projectName: String(binding.projectName || binding.projectId),
          remotePath: String(binding.remotePath || ''),
          ...(binding.workspaceId ? { workspaceId: String(binding.workspaceId) } : {}),
          ...(binding.localWorkspacePath ? { localWorkspacePath: String(binding.localWorkspacePath) } : {}),
          boundAt: new Date().toISOString(),
        };
      }
    });
    return this.state.activeRemote;
  }

  getRemoteWorkspacesDir() {
    return path.join(this.multiPcDir, 'remote-workspaces');
  }

  isRemoteWorkspaceStubPath(candidatePath) {
    return isPathUnderDir(this.getRemoteWorkspacesDir(), candidatePath);
  }

  getRemoteWorkspaces() {
    return (this.state.remoteWorkspaces || []).map(r => ({ ...r }));
  }

  findRemoteWorkspaceByLocalPath(localPath) {
    if (!localPath || typeof localPath !== 'string' || !isCompatibleLocalAbsPath(localPath)) {
      return null;
    }
    const target = path.resolve(localPath);
    const normTarget = process.platform === 'win32' ? target.toLowerCase() : target;
    const match = (this.state.remoteWorkspaces || []).find((r) => {
      if (!r.localPath || !isCompatibleLocalAbsPath(r.localPath)) return false;
      const cand = path.resolve(r.localPath);
      return (process.platform === 'win32' ? cand.toLowerCase() : cand) === normTarget;
    });
    return match ? { ...match } : null;
  }

  findRemoteWorkspaceByRemote({ peerId = '', remotePath = '', remoteWorkspaceId = '' } = {}) {
    const list = this.state.remoteWorkspaces || [];
    const wantPeer = String(peerId || '').trim();
    const wantWsId = String(remoteWorkspaceId || '').trim();
    const wantPathKey = normalizeRemotePathKey(remotePath);

    const matchesPeerOrOrphan = (r) => {
      if (!wantPeer) return true;
      return r.peerId === wantPeer || r.peerId === '';
    };
    const matchesWsId = r => Boolean(wantWsId && r.remoteWorkspaceId && r.remoteWorkspaceId === wantWsId);
    const matchesPath = r => Boolean(wantPathKey && normalizeRemotePathKey(r.remotePath) === wantPathKey);

    const candidates = list.filter(r => matchesPeerOrOrphan(r) && (matchesWsId(r) || matchesPath(r)));
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const score = (r) => {
        let s = 0;
        if (wantPeer && r.peerId === wantPeer) s += 100;
        else if (r.peerId === '') s += 10;
        if (matchesWsId(r)) s += 20;
        if (matchesPath(r)) s += 10;
        return s;
      };
      return score(b) - score(a);
    });
    return { ...candidates[0] };
  }

  async upsertRemoteWorkspace(entry) {
    if (!entry || !entry.localPath || !entry.remotePath) {
      throw new Error('localPath and remotePath are required for remoteWorkspace');
    }
    const resolvedLocal = path.resolve(String(entry.localPath).trim());
    const normLocal = process.platform === 'win32' ? resolvedLocal.toLowerCase() : resolvedLocal;
    const remotePath = String(entry.remotePath).trim();
    const remoteKey = normalizeRemotePathKey(remotePath);
    const peerId = String(entry.peerId || '').trim();
    const now = new Date().toISOString();

    let saved;
    await this.update((s) => {
      s.remoteWorkspaces = s.remoteWorkspaces || [];
      const idx = s.remoteWorkspaces.findIndex((r) => {
        if (isCompatibleLocalAbsPath(r.localPath)) {
          const curLocal = path.resolve(r.localPath);
          const normCur = process.platform === 'win32' ? curLocal.toLowerCase() : curLocal;
          if (normCur === normLocal) return true;
        }
        if (normalizeRemotePathKey(r.remotePath) === remoteKey) {
          if (peerId && (r.peerId === peerId || r.peerId === '')) return true;
          if (!peerId && !r.peerId) return true;
        }
        return false;
      });
      const prev = idx >= 0 ? s.remoteWorkspaces[idx] : {};
      const record = {
        localPath: resolvedLocal,
        localWorkspaceId: entry.localWorkspaceId || prev.localWorkspaceId || '',
        peerId: peerId || prev.peerId || '',
        peerName: entry.peerName || prev.peerName || '',
        remoteWorkspaceId: entry.remoteWorkspaceId || prev.remoteWorkspaceId || '',
        remoteProjectId: entry.remoteProjectId || prev.remoteProjectId || '',
        remotePath,
        title: entry.title || prev.title || '',
        displayTitle: entry.displayTitle || prev.displayTitle || '',
        isStub: entry.isStub !== undefined ? Boolean(entry.isStub) : (prev.isStub !== undefined ? prev.isStub : true),
        createdAt: prev.createdAt || entry.createdAt || now,
        updatedAt: now,
      };
      if (idx >= 0) s.remoteWorkspaces[idx] = record;
      else s.remoteWorkspaces.push(record);
      saved = { ...record };
    });
    return saved;
  }

  async removeRemoteWorkspaceByLocalPath(localPath) {
    if (!localPath || !isCompatibleLocalAbsPath(localPath)) return;
    const target = path.resolve(localPath);
    const normTarget = process.platform === 'win32' ? target.toLowerCase() : target;
    await this.update((s) => {
      s.remoteWorkspaces = (s.remoteWorkspaces || []).filter((r) => {
        if (!isCompatibleLocalAbsPath(r.localPath)) return true;
        const cand = path.resolve(r.localPath);
        return (process.platform === 'win32' ? cand.toLowerCase() : cand) !== normTarget;
      });
    });
  }

  getMirrors() {
    return this.state.mirrors.map(m => ({ ...m }));
  }

  getMirror(mirrorId) {
    return this.state.mirrors.find(m => m.id === mirrorId) || null;
  }

  async upsertMirror(mirror) {
    let saved;
    await this.update((s) => {
      const id = mirror.id || `mirror-${crypto.randomBytes(4).toString('hex')}`;
      const resolvedLocal = path.resolve(mirror.localPath);
      const idx = s.mirrors.findIndex(m => m.id === id);
      const record = {
        ...(idx >= 0 ? s.mirrors[idx] : {}),
        ...mirror,
        id,
        localPath: resolvedLocal,
        mode: mirror.mode === 'watch' ? 'watch' : 'manual',
        ignorePatterns: Array.isArray(mirror.ignorePatterns) ? mirror.ignorePatterns : [],
      };
      if (idx >= 0) s.mirrors[idx] = record;
      else s.mirrors.push(record);
      saved = { ...record };
    });
    return saved;
  }

  async removeMirror(mirrorId) {
    await this.update((s) => {
      s.mirrors = s.mirrors.filter(m => m.id !== mirrorId);
    });
  }

  async updateCloudConfig(patch = {}) {
    return await this.update((s) => {
      s.cloud = {
        ...defaultCloudState(),
        ...(s.cloud || {}),
        ...patch,
        workspaceMappings: {
          ...(s.cloud?.workspaceMappings || {}),
          ...(patch.workspaceMappings && typeof patch.workspaceMappings === 'object' ? patch.workspaceMappings : {}),
        },
        projectConfigs: {
          ...(s.cloud?.projectConfigs || {}),
          ...(patch.projectConfigs && typeof patch.projectConfigs === 'object' ? patch.projectConfigs : {}),
        },
      };
    });
  }

  getWorkspaceMapping(workspaceId) {
    if (!workspaceId) return '';
    return this.state.cloud?.workspaceMappings?.[workspaceId] || '';
  }

  async setWorkspaceMapping(workspaceId, localPath) {
    if (!workspaceId) return null;
    await this.update((s) => {
      s.cloud = s.cloud || defaultCloudState();
      s.cloud.workspaceMappings = s.cloud.workspaceMappings || {};
      if (!localPath) {
        delete s.cloud.workspaceMappings[workspaceId];
      } else {
        s.cloud.workspaceMappings[workspaceId] = path.resolve(String(localPath));
      }
    });
    return this.getWorkspaceMapping(workspaceId);
  }

  async upsertProjectCloudConfig(workspaceId, patch = {}) {
    if (!workspaceId) throw new Error('workspaceId is required');
    let saved;
    await this.update((s) => {
      s.cloud = s.cloud || defaultCloudState();
      s.cloud.projectConfigs = s.cloud.projectConfigs || {};
      const prev = s.cloud.projectConfigs[workspaceId] || {};
      const next = {
        ...prev,
        ...patch,
      };
      s.cloud.projectConfigs[workspaceId] = next;
      saved = { ...next };
    });
    return saved;
  }
}
