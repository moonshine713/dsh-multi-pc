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
import { resolveDshHome, resolveMultiPcDir, resolveProfileName, slugifyId, writeFileAtomic } from './paths.js';

export const DEFAULT_SYNC_CATEGORIES = ['sessions', 'plugins', 'skills', 'settings', 'credentials'];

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
    peers: [],
    sharedProjects: [],
    hiddenWorkspaceIds: [],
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
      peers: Array.isArray(raw.peers) ? raw.peers.map(p => ({ ...p })).filter(p => p.deviceId && p.pubKey) : [],
      sharedProjects: Array.isArray(raw.sharedProjects)
        ? raw.sharedProjects.map(p => ({ ...p })).filter(p => p.id && p.path)
        : [],
      hiddenWorkspaceIds: Array.isArray(raw.hiddenWorkspaceIds) ? [...raw.hiddenWorkspaceIds] : [],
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
      const hidden = new Set(this.state.hiddenWorkspaceIds || []);
      for (const [wsId, rec] of Object.entries(workspaces)) {
        if (!rec || typeof rec.path !== 'string' || !rec.path.trim()) continue;
        if (hidden.has(wsId)) continue;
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
          boundAt: new Date().toISOString(),
        };
      }
    });
    return this.state.activeRemote;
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
}
