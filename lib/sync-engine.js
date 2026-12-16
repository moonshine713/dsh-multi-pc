/**
 * DSH "Sync Everything" Engine:
 * Synchronizes sessions, plugins (+ local plugin tarballs + cordis.patch.yml + pnpm-workspace.yaml),
 * skills, settings/storages, and credentials/API keys over the E2EE peer link.
 * Creates timestamped pre-overwrite backups in <DSH_HOME>/multi-pc/backups/<id>
 * and never syncs machine-private keys or volatile caches.
 */
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { sha256Buffer, sha256File } from './crypto.js';
import {
  assertSafeRelativePath,
  encodeSessionSlug,
  isCompatibleLocalAbsPath,
  isDefaultWorkspacePath,
  normalizeRemotePathKey,
  remotePathBasename,
  resolveMultiPcDir,
  resolveProfileDir,
  sanitizeDirSegment,
  toPosixRel,
  writeFileAtomic,
} from './paths.js';
import {
  buildSessionProjCacheRecord,
  isEventPrefix,
  parseSessionLogBuffer,
  parseSessionSyncRelPath,
  rewriteSessionHeaderCwd,
} from './session-codec.js';
import {
  CREDENTIAL_FILES,
  HARD_EXCLUDE_FILES,
  HARD_EXCLUDE_ROOT_DIRS,
  SETTINGS_ROOT_FILES,
  backupFileToDir,
  exportPortableCredentialsYaml,
  exportPortableProfilePackageJson,
  installProfilePlugins as installProfilePluginsHelper,
  isExcludedAgyAccountFile,
  isMachineLocalCredentialRecord,
  isRegularFile,
  listBackupsInDir,
  mergeCordisPatchText,
  mergeCredentialsYaml,
  mergePnpmWorkspaceYaml,
  mergePortablePackageJson,
  readPendingBundles,
  reconcilePendingBundles as reconcilePendingBundlesHelper,
  resolvePnpmInvocation,
  restoreBackupFromDir,
  walkCategoryFiles,
} from './sync-helpers.js';

export {
  exportPortableCredentialsYaml,
  isMachineLocalCredentialRecord,
  mergeCordisPatchText,
  mergeCredentialsYaml,
  mergePnpmWorkspaceYaml,
  resolvePnpmInvocation,
};

export const SYNC_CATEGORIES = ['sessions', 'plugins', 'skills', 'settings', 'credentials'];
const CHUNK_BYTES = 256 * 1024;

const SYMMETRIC_MERGE_KEYS = new Set([
  'credentials/.credentials.yaml',
  'plugins/package.json',
  'plugins/cordis.patch.yml',
  'plugins/pnpm-workspace.yaml',
  'settings/storages/workspace.json',
]);

function parseLogicalKey(key) {
  const norm = assertSafeRelativePath(key, { allowEmpty: false });
  const slash = norm.indexOf('/');
  if (slash === -1) throw new Error(`Invalid sync key: ${key}`);
  return {
    category: norm.slice(0, slash),
    rel: norm.slice(slash + 1),
  };
}

function syncKeyPriority(key) {
  if (key === 'settings/storages/workspace.json') return 5;
  if (key.startsWith('plugins/local-tarballs/')) return 10;
  if (key === 'plugins/pnpm-workspace.yaml') return 20;
  if (key === 'plugins/package.json') return 30;
  if (key === 'plugins/cordis.patch.yml') return 40;
  return 50;
}

function computeProxyDisplayTitle(baseTitle, peerId, peerName) {
  const clean = (baseTitle && String(baseTitle).trim()) || 'workspace';
  if (peerName) {
    return clean.endsWith(`(${peerName})`) ? clean : `${clean} (${peerName})`;
  }
  if (!peerId) {
    return clean.endsWith('(Remote)') ? clean : `${clean} (Remote)`;
  }
  return clean;
}

export class SyncEngine {
  /**
   * @param {{
   *   configStore: import('./config-store.js').ConfigStore,
   *   identity?: { deviceId: string, fingerprint?: string },
   *   logger?: any,
   * }} opts
   */
  constructor(opts) {
    this.configStore = opts.configStore;
    this.identity = opts.identity || null;
    this.dshHome = this.configStore.dshHome;
    this.profile = this.configStore.profile;
    this.logger = opts.logger;
    this.stagingUploads = new Map();
    this.peerProjectsCache = new Map();
    this.pendingArchivedSessions = new Set();
    this.pendingPinnedSessions = new Set();
    this.syncListeners = new Set();
    this.hostServices = {
      workspaceRegistry: null,
      storageDomain: null,
      workingDirectory: null,
      sessions: null,
    };
  }

  /**
   * Attach live DSH host services (workspaceRegistry, storageDomain, workingDirectory, sessions).
   * @param {Partial<typeof this.hostServices>} services
   */
  attachHostServices(services = {}) {
    for (const key of ['workspaceRegistry', 'storageDomain', 'workingDirectory', 'sessions']) {
      if (services[key] !== undefined && services[key] !== null) {
        this.hostServices[key] = services[key];
      }
    }
  }

  onProgress(fn) {
    this.syncListeners.add(fn);
    return () => this.syncListeners.delete(fn);
  }

  #emitProgress(evt) {
    for (const fn of this.syncListeners) {
      try {
        fn(evt);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Resolve logical sync key -> absolute local filesystem path & metadata.
   */
  #resolveTargetForKey(key) {
    const { category, rel } = parseLogicalKey(key);
    assertSafeRelativePath(rel, { allowEmpty: false });
    const profileDir = resolveProfileDir(this.dshHome, this.profile);

    switch (category) {
      case 'sessions':
        return { category, rel, absPath: path.join(this.dshHome, 'sessions', ...rel.split('/')), mode: undefined };
      case 'skills':
        return { category, rel, absPath: path.join(this.dshHome, 'skills', ...rel.split('/')), mode: undefined };
      case 'plugins': {
        if (rel === 'package.json' || rel === 'cordis.patch.yml' || rel === 'pnpm-workspace.yaml') {
          return { category, rel, absPath: path.join(profileDir, rel), mode: undefined };
        }
        if (rel.startsWith('local-tarballs/')) {
          const file = path.basename(rel);
          return {
            category,
            rel,
            absPath: path.join(this.configStore.multiPcDir, 'synced-plugins', file),
            mode: undefined,
          };
        }
        throw new Error(`Disallowed plugins sync path: ${rel}`);
      }
      case 'settings': {
        if (rel === 'storages/workspace.json' || rel === 'storages/agy-next-oauth.json') {
          if (rel === 'storages/agy-next-oauth.json') {
            throw new Error('OAuth tokens belong in credentials category');
          }
        }
        if (HARD_EXCLUDE_FILES.has(rel)) {
          throw new Error(`Excluded settings path: ${rel}`);
        }
        const top = rel.split('/')[0];
        if (HARD_EXCLUDE_ROOT_DIRS.has(top)) {
          throw new Error(`Excluded root dir in settings: ${rel}`);
        }
        return { category, rel, absPath: path.join(this.dshHome, ...rel.split('/')), mode: undefined };
      }
      case 'credentials': {
        if (rel === '.credentials.yaml' || rel === 'storages/agy-next-oauth.json') {
          return { category, rel, absPath: path.join(this.dshHome, ...rel.split('/')), mode: 0o600 };
        }
        if (rel.startsWith('agy-accounts/')) {
          const base = path.posix.basename(rel);
          if (isExcludedAgyAccountFile(base)) {
            throw new Error(`Excluded machine-local credential runtime file: ${rel}`);
          }
          return { category, rel, absPath: path.join(this.dshHome, ...rel.split('/')), mode: 0o600 };
        }
        if (rel.startsWith('workbuddy-vault/')) {
          return { category, rel, absPath: path.join(this.dshHome, ...rel.split('/')), mode: 0o600 };
        }
        if (rel === 'workbuddy-connect/.workbuddy-ai-auth.json') {
          return {
            category,
            rel,
            absPath: path.join(profileDir, '.dsh-workbuddy-connect', '.workbuddy-ai-auth.json'),
            mode: 0o600,
          };
        }
        throw new Error(`Disallowed credentials path: ${rel}`);
      }
      default:
        throw new Error(`Unknown sync category: ${category}`);
    }
  }

  async #findDefaultWorkspaceInfo() {
    const wsPath = path.join(this.dshHome, 'storages', 'workspace.json');
    try {
      const raw = await fs.readFile(wsPath, 'utf8');
      const parsed = JSON.parse(raw);
      const workspaces = parsed?.tables?.workspaces || {};
      const defaultId = parsed?.global?.defaultWorkspaceId;
      if (defaultId && workspaces[defaultId]?.path && isCompatibleLocalAbsPath(workspaces[defaultId].path)) {
        return { path: workspaces[defaultId].path, workspaceId: defaultId };
      }
      for (const [id, rec] of Object.entries(workspaces)) {
        if (rec?.path && isCompatibleLocalAbsPath(rec.path) && isDefaultWorkspacePath(rec.path)) {
          return { path: rec.path, workspaceId: id };
        }
      }
    } catch {
      // workspace.json absent or unreadable
    }

    try {
      const list = this.hostServices?.workspaceRegistry?.list?.() || [];
      const found = list.find(w => w?.path && isCompatibleLocalAbsPath(w.path) && isDefaultWorkspacePath(w.path));
      if (found) {
        return { path: found.path, workspaceId: found.id || '' };
      }
    } catch {
      // ignore
    }

    const wdDefault = this.hostServices?.workingDirectory?.defaultDirectory;
    if (wdDefault && isCompatibleLocalAbsPath(wdDefault)) {
      return { path: wdDefault, workspaceId: '' };
    }

    return {
      path: path.join(os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace'),
      workspaceId: '',
    };
  }

  async #ensureLiveWorkspaceRegistered(localPath, displayTitle) {
    const reg = this.hostServices?.workspaceRegistry;
    if (!reg || typeof reg.create !== 'function') return '';
    try {
      const ws = await reg.create(localPath, displayTitle || path.basename(localPath) || 'workspace');
      return ws?.id || '';
    } catch (err) {
      this.logger?.debug?.(`[dsh-multi-pc] workspaceRegistry.create failed for ${localPath}: ${err?.message || err}`);
      return '';
    }
  }

  /**
   * Resolve or materialize a real existing local directory + DSH workspace for a remote/synced workspace.
   * Priority:
   *   1. Default workspace unification
   *   2. Explicit projectMappings or configured mirrors
   *   3. Native existing local directory
   *   4. Existing tracked remote workspace proxy
   *   5. Auto-created deterministic proxy directory under <DSH_HOME>/multi-pc/remote-workspaces/
   */
  async ensureLocalWorkspaceForRemote({
    peerId = '',
    peerName = '',
    remotePath = '',
    remoteWorkspaceId = '',
    remoteProjectId = '',
    title = '',
    isDefaultWorkspace = false,
  } = {}) {
    const cleanRemotePath = String(remotePath || '').trim();
    const cleanPeerId = String(peerId || '').trim();
    const cleanPeerName = String(peerName || '').trim();
    const cleanRemoteWsId = String(remoteWorkspaceId || '').trim();
    const cleanRemoteProjId = String(remoteProjectId || '').trim();
    const cleanTitle = String(title || '').trim();

    // 1. Default workspace unification across PCs
    if (isDefaultWorkspace || isDefaultWorkspacePath(cleanRemotePath) || !cleanRemotePath) {
      const defInfo = await this.#findDefaultWorkspaceInfo();
      await fs.mkdir(defInfo.path, { recursive: true });
      const realDefault = await fs.realpath(defInfo.path);
      const liveId = await this.#ensureLiveWorkspaceRegistered(realDefault, 'default-workspace');
      return {
        localPath: realDefault,
        localWorkspaceId: liveId || defInfo.workspaceId || '',
        title: 'default-workspace',
        displayTitle: 'default-workspace',
        isStub: false,
        isDefault: true,
      };
    }

    // 2. User-configured projectMappings or mirrors
    const state = this.configStore.getState();
    const wantKey = normalizeRemotePathKey(cleanRemotePath);
    let mappedLocal = '';
    for (const m of (state.sync?.projectMappings || [])) {
      if (m?.remotePath && m?.localPath && normalizeRemotePathKey(m.remotePath) === wantKey) {
        mappedLocal = String(m.localPath).trim();
        break;
      }
    }
    if (!mappedLocal) {
      for (const m of (state.mirrors || [])) {
        if (!m?.localPath) continue;
        const peerMatch = !cleanPeerId || !m.peerId || m.peerId === cleanPeerId;
        const projMatch = Boolean(cleanRemoteProjId && m.remoteProjectId === cleanRemoteProjId);
        const pathMatch = Boolean(m.remotePath && normalizeRemotePathKey(m.remotePath) === wantKey);
        if (peerMatch && (projMatch || pathMatch)) {
          mappedLocal = String(m.localPath).trim();
          break;
        }
      }
    }
    if (mappedLocal && isCompatibleLocalAbsPath(mappedLocal)) {
      await fs.mkdir(mappedLocal, { recursive: true });
      const realMapped = await fs.realpath(mappedLocal);
      const baseTitle = cleanTitle || remotePathBasename(cleanRemotePath) || path.basename(realMapped) || 'workspace';
      const liveId = await this.#ensureLiveWorkspaceRegistered(realMapped, baseTitle);
      await this.configStore.upsertRemoteWorkspace({
        localPath: realMapped,
        localWorkspaceId: liveId,
        peerId: cleanPeerId,
        peerName: cleanPeerName,
        remoteWorkspaceId: cleanRemoteWsId,
        remoteProjectId: cleanRemoteProjId,
        remotePath: cleanRemotePath,
        title: baseTitle,
        displayTitle: baseTitle,
        isStub: false,
      });
      return {
        localPath: realMapped,
        localWorkspaceId: liveId,
        title: baseTitle,
        displayTitle: baseTitle,
        isStub: false,
        isDefault: false,
      };
    }

    // 3. Existing native directory on this machine (excluding remote proxy stubs)
    if (isCompatibleLocalAbsPath(cleanRemotePath) && !this.configStore.isRemoteWorkspaceStubPath(cleanRemotePath)) {
      try {
        const st = await fs.stat(cleanRemotePath);
        if (st.isDirectory()) {
          const existingRw = this.configStore.findRemoteWorkspaceByLocalPath(cleanRemotePath);
          if (!(existingRw && existingRw.isStub)) {
            const realNative = await fs.realpath(cleanRemotePath);
            const baseTitle = cleanTitle || remotePathBasename(realNative) || 'workspace';
            const liveId = await this.#ensureLiveWorkspaceRegistered(realNative, baseTitle);
            return {
              localPath: realNative,
              localWorkspaceId: liveId,
              title: baseTitle,
              displayTitle: baseTitle,
              isStub: false,
              isDefault: false,
            };
          }
        }
      } catch {
        // Directory does not exist natively on this machine; fall through to proxy resolution
      }
    }

    // 4. Existing tracked remote workspace proxy
    const existingProxy = this.configStore.findRemoteWorkspaceByRemote({
      peerId: cleanPeerId,
      remotePath: cleanRemotePath,
      remoteWorkspaceId: cleanRemoteWsId,
    });
    if (existingProxy && isCompatibleLocalAbsPath(existingProxy.localPath)) {
      await fs.mkdir(existingProxy.localPath, { recursive: true });
      const realProxy = await fs.realpath(existingProxy.localPath);
      const baseTitle = cleanTitle || existingProxy.title || remotePathBasename(cleanRemotePath) || 'workspace';
      const effPeerId = cleanPeerId || existingProxy.peerId || '';
      const effPeerName = cleanPeerName || existingProxy.peerName || '';
      const effRemoteWsId = cleanRemoteWsId || existingProxy.remoteWorkspaceId || '';
      const effRemoteProjId = cleanRemoteProjId || existingProxy.remoteProjectId || effRemoteWsId;
      const displayTitle = computeProxyDisplayTitle(baseTitle, effPeerId, effPeerName);

      await writeFileAtomic(
        path.join(realProxy, '.dsh-multi-pc-remote.json'),
        JSON.stringify({
          version: 1,
          peerId: effPeerId,
          peerName: effPeerName,
          remoteWorkspaceId: effRemoteWsId,
          remoteProjectId: effRemoteProjId,
          remotePath: cleanRemotePath,
          title: baseTitle,
        }, null, 2) + '\n',
      ).catch(() => {});

      const liveId = await this.#ensureLiveWorkspaceRegistered(realProxy, displayTitle);
      if (liveId && this.hostServices?.workspaceRegistry && effPeerName) {
        try {
          const ws = this.hostServices.workspaceRegistry.get(liveId);
          if (ws && ws.title !== displayTitle && (ws.title === existingProxy.displayTitle || ws.title.endsWith('(Remote)'))) {
            await ws.setTitle(displayTitle);
          }
        } catch {
          // ignore non-unique or transient rename failure
        }
      }

      const saved = await this.configStore.upsertRemoteWorkspace({
        localPath: realProxy,
        localWorkspaceId: liveId || existingProxy.localWorkspaceId || '',
        peerId: effPeerId,
        peerName: effPeerName,
        remoteWorkspaceId: effRemoteWsId,
        remoteProjectId: effRemoteProjId,
        remotePath: cleanRemotePath,
        title: baseTitle,
        displayTitle,
        isStub: existingProxy.isStub !== false,
      });

      return {
        localPath: saved.localPath,
        localWorkspaceId: saved.localWorkspaceId,
        title: saved.title,
        displayTitle: saved.displayTitle,
        isStub: saved.isStub,
        isDefault: false,
      };
    }

    // 5. Auto-create deterministic proxy directory for this remote workspace
    const baseTitle = cleanTitle || remotePathBasename(cleanRemotePath) || 'workspace';
    const peerTag = cleanPeerId ? sanitizeDirSegment(cleanPeerId.slice(0, 12), 'remote') : 'remote';
    const wsTag = cleanRemoteWsId
      ? sanitizeDirSegment(cleanRemoteWsId.slice(0, 12), 'ws')
      : sha256Buffer(Buffer.from(wantKey || baseTitle, 'utf8')).slice(0, 12);
    const safeFolder = sanitizeDirSegment(baseTitle, 'workspace');
    const proxyDir = path.join(this.configStore.getRemoteWorkspacesDir(), peerTag, wsTag, safeFolder);
    await fs.mkdir(proxyDir, { recursive: true });
    const realProxy = await fs.realpath(proxyDir);
    const displayTitle = computeProxyDisplayTitle(baseTitle, cleanPeerId, cleanPeerName);

    await writeFileAtomic(
      path.join(realProxy, '.dsh-multi-pc-remote.json'),
      JSON.stringify({
        version: 1,
        peerId: cleanPeerId,
        peerName: cleanPeerName,
        remoteWorkspaceId: cleanRemoteWsId,
        remoteProjectId: cleanRemoteProjId || cleanRemoteWsId,
        remotePath: cleanRemotePath,
        title: baseTitle,
      }, null, 2) + '\n',
    );

    const liveId = await this.#ensureLiveWorkspaceRegistered(realProxy, displayTitle);
    const saved = await this.configStore.upsertRemoteWorkspace({
      localPath: realProxy,
      localWorkspaceId: liveId,
      peerId: cleanPeerId,
      peerName: cleanPeerName,
      remoteWorkspaceId: cleanRemoteWsId,
      remoteProjectId: cleanRemoteProjId || cleanRemoteWsId,
      remotePath: cleanRemotePath,
      title: baseTitle,
      displayTitle,
      isStub: true,
    });

    return {
      localPath: saved.localPath,
      localWorkspaceId: saved.localWorkspaceId,
      title: saved.title,
      displayTitle: saved.displayTitle,
      isStub: true,
      isDefault: false,
    };
  }

  async #writeSessionProjCache(parsed, targetCwd) {
    if (!parsed || !parsed.header?.id || !targetCwd) return false;
    const payload = buildSessionProjCacheRecord(parsed, targetCwd);
    const sessionId = parsed.header.id;
    const cachePath = path.join(this.dshHome, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);

    let existingRecord = null;
    try {
      const liveDomain = this.hostServices?.storageDomain?.get?.('session_projcache');
      const liveTable = liveDomain?.table?.('sessions');
      if (liveTable && typeof liveTable.get === 'function') {
        existingRecord = liveTable.get(sessionId) || null;
      }
    } catch {
      existingRecord = null;
    }
    if (!existingRecord) {
      try {
        const raw = await fs.readFile(cachePath, 'utf8');
        const parsedCache = JSON.parse(raw);
        existingRecord = parsedCache?.record || null;
      } catch {
        existingRecord = null;
      }
    }

    const nextSeq = Number(payload.record.rows.title.seq ?? 0);
    const prevSeq = Number(existingRecord?.rows?.title?.seq ?? -1);
    const prevTitle = existingRecord?.rows?.title?.val ?? null;
    const nextTitle = payload.record.rows.title.val ?? null;
    const sameIdentityCwd = existingRecord?.identity?.cwd === targetCwd
      && existingRecord?.identity?.createdAt === payload.record.identity.createdAt
      && Number(existingRecord?.identity?.formatVersion ?? 0) === Number(payload.record.identity.formatVersion ?? 0);

    if (sameIdentityCwd && prevSeq >= nextSeq && (prevTitle != null || nextTitle == null)) {
      return false;
    }

    let wroteLive = false;
    try {
      const liveDomain = this.hostServices?.storageDomain?.get?.('session_projcache');
      const liveTable = liveDomain?.table?.('sessions');
      if (liveTable && typeof liveTable.put === 'function') {
        await liveTable.put(sessionId, payload.record);
        wroteLive = true;
      }
    } catch (err) {
      this.logger?.debug?.(`[dsh-multi-pc] Live session_projcache put skipped: ${err?.message || err}`);
    }

    if (!wroteLive) {
      await writeFileAtomic(cachePath, JSON.stringify(payload) + '\n');
    }
    return true;
  }

  async #attachSessionToWorkspace(targetWs, sessionId, { createIfMissing = true } = {}) {
    if (!targetWs?.localPath || !sessionId) return;
    const reg = this.hostServices?.workspaceRegistry;
    if (reg && typeof reg.list === 'function') {
      let ws = (targetWs.localWorkspaceId && reg.get?.(targetWs.localWorkspaceId))
        || reg.list().find(w => w?.path && normalizeRemotePathKey(w.path) === normalizeRemotePathKey(targetWs.localPath));
      if (!ws && createIfMissing) {
        try {
          ws = await reg.create(targetWs.localPath, targetWs.displayTitle || targetWs.title || path.basename(targetWs.localPath));
        } catch {
          ws = null;
        }
      }
      if (ws) {
        const already = Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId);
        if (!already) {
          try {
            await ws.attachSession(sessionId);
          } catch {
            // attachSession may reject if session wasn't indexed at startup; fall back to workspace domain table
          }
          try {
            const wsTable = this.hostServices?.storageDomain?.get?.('workspace')?.table?.('workspaces');
            if (wsTable && typeof wsTable.get === 'function' && typeof wsTable.update === 'function') {
              const rec = wsTable.get(ws.id);
              if (rec && (!Array.isArray(rec.sessionIds) || !rec.sessionIds.includes(sessionId))) {
                await wsTable.update(ws.id, cur => ({
                  ...cur,
                  sessionIds: Array.from(new Set([...(cur.sessionIds || []), sessionId])),
                  updatedAt: new Date().toISOString(),
                }));
              }
            }
          } catch {
            // ignore
          }
        }
        return;
      }
    }

    const wsPath = path.join(this.dshHome, 'storages', 'workspace.json');
    let raw = '';
    let doc = null;
    try {
      raw = await fs.readFile(wsPath, 'utf8');
      doc = JSON.parse(raw);
    } catch {
      if (!createIfMissing) return;
      doc = {
        unit: { name: 'workspace', version: 2 },
        global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
        tables: { workspaces: {} },
      };
    }

    doc.unit = doc.unit || { name: 'workspace', version: 2 };
    doc.global = doc.global || { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] };
    doc.global.workspaceIds = Array.isArray(doc.global.workspaceIds) ? doc.global.workspaceIds : [];
    doc.tables = doc.tables || {};
    doc.tables.workspaces = doc.tables.workspaces || {};

    const wantKey = normalizeRemotePathKey(targetWs.localPath);
    let entryId = targetWs.localWorkspaceId && doc.tables.workspaces[targetWs.localWorkspaceId]
      ? targetWs.localWorkspaceId
      : Object.keys(doc.tables.workspaces).find(
          id => doc.tables.workspaces[id]?.path && normalizeRemotePathKey(doc.tables.workspaces[id].path) === wantKey,
        );

    if (!entryId) {
      if (!createIfMissing) return;
      entryId = targetWs.localWorkspaceId || crypto.randomUUID();
      if (doc.tables.workspaces[entryId]) {
        entryId = crypto.randomUUID();
      }
      const now = new Date().toISOString();
      doc.tables.workspaces[entryId] = {
        path: targetWs.localPath,
        title: targetWs.displayTitle || targetWs.title || path.basename(targetWs.localPath) || 'workspace',
        sessionIds: [sessionId],
        createdAt: now,
        updatedAt: now,
      };
      if (!doc.global.workspaceIds.includes(entryId)) {
        doc.global.workspaceIds.unshift(entryId);
      }
      if (targetWs.isDefault && !doc.global.defaultWorkspaceId) {
        doc.global.defaultWorkspaceId = entryId;
      }
    } else {
      const rec = doc.tables.workspaces[entryId];
      rec.sessionIds = Array.isArray(rec.sessionIds) ? rec.sessionIds : [];
      if (!rec.sessionIds.includes(sessionId)) {
        rec.sessionIds.push(sessionId);
      }
      if (!doc.global.workspaceIds.includes(entryId)) {
        doc.global.workspaceIds.push(entryId);
      }
    }

    const nextRaw = JSON.stringify(doc, null, 2) + '\n';
    if (nextRaw !== raw) {
      await writeFileAtomic(wsPath, nextRaw);
    }
  }

  async #exportPortableWorkspaceJson(rawText) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return rawText;
    }
    const workspaces = parsed?.tables?.workspaces;
    if (!workspaces || typeof workspaces !== 'object') {
      return rawText;
    }

    const nextWorkspaces = {};
    const idRemap = new Map();

    for (const [wsId, rec] of Object.entries(workspaces)) {
      if (!rec || typeof rec !== 'object') continue;
      const rw = typeof rec.path === 'string' ? this.configStore.findRemoteWorkspaceByLocalPath(rec.path) : null;
      if (rw && rw.isStub && rw.remotePath) {
        const exportId = rw.remoteWorkspaceId || wsId;
        idRemap.set(wsId, exportId);
        const prev = nextWorkspaces[exportId];
        nextWorkspaces[exportId] = {
          ...(prev || rec),
          path: rw.remotePath,
          title: rw.title || prev?.title || rec.title,
          sessionIds: Array.from(new Set([...(prev?.sessionIds || []), ...(rec.sessionIds || [])])),
        };
      } else {
        const prev = nextWorkspaces[wsId];
        nextWorkspaces[wsId] = prev
          ? {
              ...prev,
              sessionIds: Array.from(new Set([...(prev.sessionIds || []), ...(rec.sessionIds || [])])),
            }
          : rec;
      }
    }

    const rawIds = Array.isArray(parsed.global?.workspaceIds) ? parsed.global.workspaceIds : Object.keys(nextWorkspaces);
    const nextIds = Array.from(new Set(rawIds.map(id => idRemap.get(id) || id).filter(id => nextWorkspaces[id])));
    for (const id of Object.keys(nextWorkspaces)) {
      if (!nextIds.includes(id)) nextIds.push(id);
    }

    const exported = {
      ...parsed,
      global: {
        ...(parsed.global || {}),
        workspaceIds: nextIds,
      },
      tables: {
        ...(parsed.tables || {}),
        workspaces: nextWorkspaces,
      },
    };
    return JSON.stringify(exported, null, 2) + '\n';
  }

  async #findExistingSessionFile(sessionId, fileName) {
    const sessionsRoot = path.join(this.dshHome, 'sessions');
    let slugDirs;
    try {
      slugDirs = await fs.readdir(sessionsRoot, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const d of slugDirs) {
      if (!d.isDirectory()) continue;
      const candidate = path.join(sessionsRoot, d.name, sessionId, fileName);
      if (await isRegularFile(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  /**
   * Build local manifest of syncable items across requested categories.
   */
  async buildManifest(categories = SYNC_CATEGORIES) {
    const cats = new Set(categories.filter(c => SYNC_CATEGORIES.includes(c)));
    const items = [];

    if (cats.has('sessions')) {
      const defaultInfo = await this.#findDefaultWorkspaceInfo();
      const defaultNormKey = normalizeRemotePathKey(defaultInfo.path);
      const sessionFiles = await walkCategoryFiles(path.join(this.dshHome, 'sessions'), 'sessions');
      for (const i of sessionFiles) {
        const entry = {
          key: i.key,
          category: 'sessions',
          size: i.size,
          mtimeMs: i.mtimeMs,
          sha256: i.sha256,
        };
        const relInfo = parseSessionSyncRelPath(i.key);
        if (relInfo) {
          try {
            const buf = await fs.readFile(i.absPath);
            const parsed = parseSessionLogBuffer(buf, relInfo.fileName);
            if (parsed) {
              const rawCwd = parsed.header.cwd || '';
              const rw = rawCwd ? this.configStore.findRemoteWorkspaceByLocalPath(rawCwd) : null;
              const originCwd = (rw && rw.isStub && rw.remotePath) ? rw.remotePath : rawCwd;
              const isDef = Boolean(
                (rawCwd && isDefaultWorkspacePath(rawCwd))
                || (rawCwd && defaultNormKey && normalizeRemotePathKey(rawCwd) === defaultNormKey),
              );
              entry.contentSha256 = parsed.contentSha256;
              entry.sessionId = parsed.header.id;
              entry.fileName = relInfo.fileName;
              entry.eventCount = parsed.eventCount;
              entry.originCwd = originCwd;
              entry.isDefaultWorkspace = isDef;
            }
          } catch {
            // Keep basic file metadata on unreadable session file
          }
        }
        items.push(entry);
      }
    }

    if (cats.has('skills')) {
      const skillFiles = await walkCategoryFiles(path.join(this.dshHome, 'skills'), 'skills');
      items.push(...skillFiles.map(i => ({ key: i.key, category: 'skills', size: i.size, mtimeMs: i.mtimeMs, sha256: i.sha256 })));
    }

    if (cats.has('plugins')) {
      const profileDir = resolveProfileDir(this.dshHome, this.profile);
      const pkgPath = path.join(profileDir, 'package.json');
      try {
        const pkgRaw = await fs.readFile(pkgPath, 'utf8');
        const normalizedPkg = await this.#exportPortableProfilePackageJson(pkgRaw, profileDir);
        const buf = Buffer.from(normalizedPkg.jsonText, 'utf8');
        const st = await fs.stat(pkgPath);
        items.push({
          key: 'plugins/package.json',
          category: 'plugins',
          size: buf.length,
          mtimeMs: st.mtimeMs,
          sha256: sha256Buffer(buf),
        });
        for (const tb of normalizedPkg.tarballs) {
          const tst = await fs.stat(tb.absPath);
          items.push({
            key: `plugins/local-tarballs/${tb.fileName}`,
            category: 'plugins',
            size: tst.size,
            mtimeMs: tst.mtimeMs,
            sha256: await sha256File(tb.absPath),
            absPathOverride: tb.absPath,
          });
        }
      } catch {
        // profile package.json absent
      }

      const patchPath = path.join(profileDir, 'cordis.patch.yml');
      try {
        const st = await fs.stat(patchPath);
        items.push({
          key: 'plugins/cordis.patch.yml',
          category: 'plugins',
          size: st.size,
          mtimeMs: st.mtimeMs,
          sha256: await sha256File(patchPath),
        });
      } catch {
        // cordis.patch.yml absent
      }

      const wsYamlPath = path.join(profileDir, 'pnpm-workspace.yaml');
      try {
        const st = await fs.stat(wsYamlPath);
        if (st.isFile()) {
          items.push({
            key: 'plugins/pnpm-workspace.yaml',
            category: 'plugins',
            size: st.size,
            mtimeMs: st.mtimeMs,
            sha256: await sha256File(wsYamlPath),
          });
        }
      } catch {
        // pnpm-workspace.yaml absent
      }
    }

    if (cats.has('settings')) {
      for (const file of SETTINGS_ROOT_FILES) {
        const abs = path.join(this.dshHome, file);
        try {
          const st = await fs.stat(abs);
          if (st.isFile()) {
            items.push({
              key: `settings/${file}`,
              category: 'settings',
              size: st.size,
              mtimeMs: st.mtimeMs,
              sha256: await sha256File(abs),
            });
          }
        } catch {
          // ignore missing
        }
      }
      const storagesDir = path.join(this.dshHome, 'storages');
      const storageFiles = await walkCategoryFiles(storagesDir, 'settings/storages', (rel) => {
        if (rel === 'agy-next-oauth.json') return false; // goes under credentials
        if (rel.startsWith('session_projcache/')) return false;
        return true;
      });
      for (const i of storageFiles) {
        if (i.key === 'settings/storages/workspace.json') {
          try {
            const raw = await fs.readFile(i.absPath, 'utf8');
            const portableBuf = Buffer.from(await this.#exportPortableWorkspaceJson(raw), 'utf8');
            items.push({
              key: i.key,
              category: 'settings',
              size: portableBuf.length,
              mtimeMs: i.mtimeMs,
              sha256: sha256Buffer(portableBuf),
            });
            continue;
          } catch {
            // fallback to raw stat entry
          }
        }
        items.push({ key: i.key, category: 'settings', size: i.size, mtimeMs: i.mtimeMs, sha256: i.sha256 });
      }
    }

    if (cats.has('credentials')) {
      for (const rel of CREDENTIAL_FILES) {
        const abs = path.join(this.dshHome, ...rel.split('/'));
        try {
          const st = await fs.stat(abs);
          if (st.isFile()) {
            if (rel === '.credentials.yaml') {
              const rawText = await fs.readFile(abs, 'utf8');
              const portableBuf = Buffer.from(exportPortableCredentialsYaml(rawText), 'utf8');
              items.push({
                key: `credentials/${rel}`,
                category: 'credentials',
                size: portableBuf.length,
                mtimeMs: st.mtimeMs,
                sha256: sha256Buffer(portableBuf),
              });
            } else {
              items.push({
                key: `credentials/${rel}`,
                category: 'credentials',
                size: st.size,
                mtimeMs: st.mtimeMs,
                sha256: await sha256File(abs),
              });
            }
          }
        } catch {
          // ignore missing
        }
      }
      const agyFiles = await walkCategoryFiles(
        path.join(this.dshHome, 'agy-accounts'),
        'credentials/agy-accounts',
        (_rel, name) => !isExcludedAgyAccountFile(name),
      );
      items.push(...agyFiles.map(i => ({ key: i.key, category: 'credentials', size: i.size, mtimeMs: i.mtimeMs, sha256: i.sha256 })));

      const wbVaultFiles = await walkCategoryFiles(
        path.join(this.dshHome, 'workbuddy-vault'),
        'credentials/workbuddy-vault',
      );
      items.push(...wbVaultFiles.map(i => ({ key: i.key, category: 'credentials', size: i.size, mtimeMs: i.mtimeMs, sha256: i.sha256 })));

      const profileDir = resolveProfileDir(this.dshHome, this.profile);
      const wbAuthPath = path.join(profileDir, '.dsh-workbuddy-connect', '.workbuddy-ai-auth.json');
      try {
        const st = await fs.stat(wbAuthPath);
        if (st.isFile()) {
          items.push({
            key: 'credentials/workbuddy-connect/.workbuddy-ai-auth.json',
            category: 'credentials',
            size: st.size,
            mtimeMs: st.mtimeMs,
            sha256: await sha256File(wbAuthPath),
          });
        }
      } catch {
        // workbuddy auth absent
      }
    }

    // Deduplicate by key
    const map = new Map();
    for (const item of items) {
      map.set(item.key, {
        key: item.key,
        category: item.category,
        size: item.size,
        mtimeMs: item.mtimeMs,
        sha256: item.sha256,
        ...(item.contentSha256 ? { contentSha256: item.contentSha256 } : {}),
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(item.fileName ? { fileName: item.fileName } : {}),
        ...(typeof item.eventCount === 'number' ? { eventCount: item.eventCount } : {}),
        ...(item.originCwd ? { originCwd: item.originCwd } : {}),
        ...(item.isDefaultWorkspace ? { isDefaultWorkspace: true } : {}),
      });
    }
    return {
      generatedAt: Date.now(),
      protocolVersion: 2,
      platform: process.platform,
      items: Array.from(map.values()).sort((a, b) => a.key.localeCompare(b.key)),
    };
  }

  async #exportPortableProfilePackageJson(rawText, profileDir) {
    return await exportPortableProfilePackageJson(rawText, profileDir, { maxTarballBytes: Infinity });
  }

  async #readItemBytes(key) {
    if (key === 'credentials/.credentials.yaml') {
      const { absPath } = this.#resolveTargetForKey(key);
      const rawText = await fs.readFile(absPath, 'utf8');
      return Buffer.from(exportPortableCredentialsYaml(rawText), 'utf8');
    }
    if (key === 'settings/storages/workspace.json') {
      const { absPath } = this.#resolveTargetForKey(key);
      const raw = await fs.readFile(absPath, 'utf8');
      return Buffer.from(await this.#exportPortableWorkspaceJson(raw), 'utf8');
    }
    if (key === 'plugins/package.json') {
      const profileDir = resolveProfileDir(this.dshHome, this.profile);
      const raw = await fs.readFile(path.join(profileDir, 'package.json'), 'utf8');
      const portable = await this.#exportPortableProfilePackageJson(raw, profileDir);
      return Buffer.from(portable.jsonText, 'utf8');
    }
    if (key.startsWith('plugins/local-tarballs/')) {
      const targetName = path.basename(key);
      const profileDir = resolveProfileDir(this.dshHome, this.profile);
      try {
        const raw = await fs.readFile(path.join(profileDir, 'package.json'), 'utf8');
        const parsed = JSON.parse(raw);
        for (const spec of Object.values(parsed.dependencies || {})) {
          if (typeof spec === 'string' && spec.startsWith('file:')) {
            const p = spec.slice(5);
            const abs = path.isAbsolute(p) ? p : path.resolve(profileDir, p);
            if (path.basename(abs) === targetName) {
              return await fs.readFile(abs);
            }
          }
        }
      } catch {
        // fallback to synced-plugins
      }
    }
    if (key.startsWith('sessions/')) {
      const { absPath } = this.#resolveTargetForKey(key);
      const buf = await fs.readFile(absPath);
      const relInfo = parseSessionSyncRelPath(key);
      if (relInfo) {
        const parsed = parseSessionLogBuffer(buf, relInfo.fileName);
        if (parsed?.header?.cwd) {
          const rw = this.configStore.findRemoteWorkspaceByLocalPath(parsed.header.cwd);
          if (rw && rw.isStub && rw.remotePath) {
            return rewriteSessionHeaderCwd(buf, relInfo.fileName, rw.remotePath).buffer;
          }
        }
      }
      return buf;
    }
    const { absPath } = this.#resolveTargetForKey(key);
    return await fs.readFile(absPath);
  }

  async readItemChunk({ key, offset = 0, length = CHUNK_BYTES }) {
    const buf = await this.#readItemBytes(key);
    const pos = Math.max(0, Number(offset) || 0);
    const len = Math.min(Math.max(1, Number(length) || CHUNK_BYTES), 4 * 1024 * 1024);
    const slice = buf.subarray(pos, pos + len);
    return {
      key,
      offset: pos,
      totalSize: buf.length,
      sha256: sha256Buffer(buf),
      eof: pos + slice.length >= buf.length,
      dataB64: slice.toString('base64'),
    };
  }

  async #backupExisting(absPath, key, backupId) {
    const { category, rel } = parseLogicalKey(key);
    await backupFileToDir({
      backupsRoot: path.join(this.configStore.multiPcDir, 'backups'),
      backupId,
      relKey: `${category}/${rel}`,
      sourceAbsPath: absPath,
      mode: key.startsWith('credentials/') ? 0o600 : undefined,
    });
  }

  async applyIncomingItem({
    key,
    buffer,
    backupId,
    preferLocal = false,
    sourcePeerId = '',
    sourcePeerName = '',
    itemMeta = null,
    remoteProjects = [],
  }) {
    const { category, rel, absPath, mode } = this.#resolveTargetForKey(key);

    if (category === 'plugins' && rel === 'package.json') {
      let existingRaw = '';
      try {
        existingRaw = await fs.readFile(absPath, 'utf8');
      } catch {
        existingRaw = '';
      }
      const nextJson = await this.#mergePortablePackageJson(absPath, existingRaw, buffer.toString('utf8'), { preferLocal });
      if (existingRaw && existingRaw === nextJson) {
        return { applied: false, key, reason: 'identical' };
      }
      await this.#backupExisting(absPath, key, backupId);
      await writeFileAtomic(absPath, nextJson);
      return { applied: true, key };
    }

    if (category === 'plugins' && rel === 'cordis.patch.yml') {
      let localText = '';
      try {
        localText = await fs.readFile(absPath, 'utf8');
      } catch {
        localText = '';
      }
      const merged = mergeCordisPatchText(localText, buffer.toString('utf8'), { preferLocal });
      if (localText && localText === merged) {
        return { applied: false, key, reason: 'identical' };
      }
      await this.#backupExisting(absPath, key, backupId);
      await writeFileAtomic(absPath, merged);
      return { applied: true, key };
    }

    if (category === 'plugins' && rel === 'pnpm-workspace.yaml') {
      let localText = '';
      try {
        localText = await fs.readFile(absPath, 'utf8');
      } catch {
        localText = '';
      }
      const merged = mergePnpmWorkspaceYaml(localText, buffer.toString('utf8'), { preferLocal });
      if (localText && localText.replace(/\r\n/g, '\n') === merged) {
        return { applied: false, key, reason: 'identical' };
      }
      await this.#backupExisting(absPath, key, backupId);
      await writeFileAtomic(absPath, merged);
      return { applied: true, key };
    }

    if (category === 'credentials' && rel === '.credentials.yaml') {
      let localText = '';
      try {
        localText = await fs.readFile(absPath, 'utf8');
      } catch {
        localText = '';
      }
      const merged = mergeCredentialsYaml(localText, buffer.toString('utf8'), { preferLocal });
      if (localText && localText.replace(/\r\n/g, '\n') === merged) {
        return { applied: false, key, reason: 'identical' };
      }
      await this.#backupExisting(absPath, key, backupId);
      await writeFileAtomic(absPath, merged, { mode });
      if (mode && process.platform !== 'win32') {
        await fs.chmod(absPath, mode).catch(() => {});
      }
      return { applied: true, key };
    }

    if (category === 'settings' && rel === 'storages/workspace.json') {
      const mergeRes = await this.#mergeWorkspaceJson(absPath, buffer.toString('utf8'), {
        backupId,
        key,
        sourcePeerId,
        sourcePeerName,
        remoteProjects,
      });
      return {
        applied: Boolean(mergeRes?.applied),
        key,
        ...(mergeRes?.applied ? {} : { reason: 'identical' }),
      };
    }

    if (category === 'sessions') {
      const relInfo = parseSessionSyncRelPath(rel);
      const fileName = relInfo ? relInfo.fileName : path.posix.basename(rel);
      const parsed = relInfo ? parseSessionLogBuffer(buffer, fileName) : null;

      if (parsed) {
        const originCwd = itemMeta?.originCwd || parsed.header.cwd || '';
        const matchedProj = Array.isArray(remoteProjects)
          ? remoteProjects.find(p => p?.path && originCwd && normalizeRemotePathKey(p.path) === normalizeRemotePathKey(originCwd))
          : null;
        const targetWs = await this.ensureLocalWorkspaceForRemote({
          peerId: sourcePeerId,
          peerName: sourcePeerName,
          remotePath: originCwd,
          remoteWorkspaceId: matchedProj?.workspaceId || '',
          remoteProjectId: matchedProj?.id || '',
          title: matchedProj?.name || '',
          isDefaultWorkspace: Boolean(itemMeta?.isDefaultWorkspace || isDefaultWorkspacePath(originCwd)),
        });

        const slug = encodeSessionSlug(targetWs.localPath);
        const targetAbsPath = path.join(this.dshHome, 'sessions', slug, parsed.header.id, fileName);
        const existingAbs = (await this.#findExistingSessionFile(parsed.header.id, fileName))
          || ((await isRegularFile(targetAbsPath)) ? targetAbsPath : null);
        const samePath = Boolean(existingAbs && path.resolve(existingAbs).toLowerCase() === path.resolve(targetAbsPath).toLowerCase());

        if (existingAbs) {
          try {
            const existingBuf = await fs.readFile(existingAbs);
            const existingParsed = parseSessionLogBuffer(existingBuf, fileName);
            if (existingParsed) {
              if (existingParsed.contentSha256 === parsed.contentSha256 && samePath) {
                await this.#writeSessionProjCache(existingParsed, targetWs.localPath);
                await this.#attachSessionToWorkspace(targetWs, parsed.header.id);
                return { applied: false, key, reason: 'identical' };
              }
              if (isEventPrefix(parsed.rawEventLines, existingParsed.rawEventLines)) {
                if (!samePath) {
                  const migrated = rewriteSessionHeaderCwd(existingBuf, fileName, targetWs.localPath);
                  const canonicalBackupKey = toPosixRel(path.join('sessions', slug, parsed.header.id, fileName));
                  await this.#backupExisting(existingAbs, canonicalBackupKey, backupId);
                  await writeFileAtomic(targetAbsPath, migrated.buffer);
                  await fs.rm(path.dirname(existingAbs), { recursive: true, force: true }).catch(() => {});
                  await fs.rmdir(path.dirname(path.dirname(existingAbs))).catch(() => {});
                  await this.#writeSessionProjCache(migrated.parsed, targetWs.localPath);
                  await this.#attachSessionToWorkspace(targetWs, parsed.header.id);
                  return { applied: true, key };
                }
                await this.#writeSessionProjCache(existingParsed, targetWs.localPath);
                await this.#attachSessionToWorkspace(targetWs, parsed.header.id);
                return { applied: false, key, reason: 'local-superset' };
              }
            }
          } catch {
            // unreadable local copy; proceed with incoming
          }
        }

        const rewritten = rewriteSessionHeaderCwd(buffer, fileName, targetWs.localPath);
        const canonicalBackupKey = toPosixRel(path.join('sessions', slug, parsed.header.id, fileName));
        if (existingAbs) {
          await this.#backupExisting(existingAbs, canonicalBackupKey, backupId);
        }
        await writeFileAtomic(targetAbsPath, rewritten.buffer);
        if (existingAbs && !samePath) {
          await fs.rm(path.dirname(existingAbs), { recursive: true, force: true }).catch(() => {});
          await fs.rmdir(path.dirname(path.dirname(existingAbs))).catch(() => {});
        }
        await this.#writeSessionProjCache(rewritten.parsed, targetWs.localPath);
        await this.#attachSessionToWorkspace(targetWs, parsed.header.id);
        return { applied: true, key };
      }

      // Safe append-only guard for plain .jsonl logs
      try {
        const existing = await fs.readFile(absPath);
        if (sha256Buffer(existing) === sha256Buffer(buffer)) {
          return { applied: false, key, reason: 'identical' };
        }
        if (key.endsWith('.jsonl') && existing.length > buffer.length && existing.subarray(0, buffer.length).equals(buffer)) {
          return { applied: false, key, reason: 'local-superset' };
        }
      } catch {
        // file doesn't exist locally yet
      }
      await this.#backupExisting(absPath, key, backupId);
      await writeFileAtomic(absPath, buffer);
      return { applied: true, key };
    }

    await this.#backupExisting(absPath, key, backupId);
    await writeFileAtomic(absPath, buffer, { mode });
    if (mode && process.platform !== 'win32') {
      await fs.chmod(absPath, mode).catch(() => {});
    }
    return { applied: true, key };
  }

  #pendingBundlesPath() {
    return path.join(this.configStore?.multiPcDir || resolveMultiPcDir(this.dshHome), 'pending-bundles.json');
  }

  async #readPendingBundles() {
    return await readPendingBundles(this.#pendingBundlesPath());
  }

  /**
   * Activate any previously staged pending bundles whose packages are now installed in node_modules.
   * Prevents DSH desktop boot crashes (`cannot resolve profile bundle`) when pnpm install fails or lags.
   * @returns {Promise<{ activatedBundles: string[], unresolvedBundles: string[] }>}
   */
  async reconcilePendingBundles() {
    return await reconcilePendingBundlesHelper({
      dshHome: this.dshHome,
      profile: this.profile,
      pendingFilePath: this.#pendingBundlesPath(),
    });
  }

  async #mergePortablePackageJson(localPkgPath, existingRaw, remoteText, { preferLocal = false } = {}) {
    return await mergePortablePackageJson({
      localPkgPath,
      existingRaw,
      remoteText,
      tarballsDir: path.join(this.configStore.multiPcDir, 'synced-plugins'),
      pendingFilePath: this.#pendingBundlesPath(),
      preferLocal,
      logger: this.logger,
    });
  }

  async #mergeWorkspaceJson(
    localPath,
    remoteText,
    { backupId = '', key = 'settings/storages/workspace.json', sourcePeerId = '', sourcePeerName = '', remoteProjects = [] } = {},
  ) {
    let remoteWs;
    try {
      remoteWs = JSON.parse(remoteText);
    } catch {
      return { applied: false };
    }
    const remoteEntries = Object.entries(remoteWs.tables?.workspaces || {});
    const projList = Array.isArray(remoteProjects) ? remoteProjects : [];
    const findMatchedProject = (wsId, recPath) => {
      const wantKey = normalizeRemotePathKey(recPath);
      return projList.find(
        p => (p?.workspaceId && p.workspaceId === wsId)
          || (p?.path && wantKey && normalizeRemotePathKey(p.path) === wantKey),
      ) || null;
    };

    if (this.hostServices?.workspaceRegistry) {
      const reg = this.hostServices.workspaceRegistry;
      for (const [remoteWsId, rec] of remoteEntries) {
        if (!rec || typeof rec.path !== 'string' || !rec.path.trim()) continue;
        const isDefault = Boolean(
          (remoteWs.global?.defaultWorkspaceId && remoteWsId === remoteWs.global.defaultWorkspaceId)
          || isDefaultWorkspacePath(rec.path),
        );
        const matchedProj = findMatchedProject(remoteWsId, rec.path);
        const resolved = await this.ensureLocalWorkspaceForRemote({
          peerId: sourcePeerId,
          peerName: sourcePeerName,
          remotePath: rec.path,
          remoteWorkspaceId: remoteWsId,
          remoteProjectId: matchedProj?.id || '',
          title: rec.title,
          isDefaultWorkspace: isDefault,
        });
        for (const sid of (rec.sessionIds || [])) {
          const exists = this.hostServices.sessions?.get?.(sid)
            || await this.#findExistingSessionFile(sid, 'session.v4.jsonl.zstd');
          if (exists) {
            await this.#attachSessionToWorkspace(resolved, sid);
          }
        }
      }
      for (const sid of (remoteWs.global?.archivedSessionIds || [])) {
        if (typeof reg.archiveSession === 'function') {
          try {
            await reg.archiveSession(sid);
            this.pendingArchivedSessions.delete(sid);
          } catch {
            this.pendingArchivedSessions.add(sid);
          }
        }
      }
      for (const sid of (remoteWs.global?.pinnedSessionIds || [])) {
        if (typeof reg.pinSession === 'function') {
          try {
            await reg.pinSession(sid);
            this.pendingPinnedSessions.delete(sid);
          } catch {
            this.pendingPinnedSessions.add(sid);
          }
        }
      }
      return { applied: true };
    }

    let existingRaw = '';
    let localWs = null;
    try {
      existingRaw = await fs.readFile(localPath, 'utf8');
      localWs = JSON.parse(existingRaw);
    } catch {
      localWs = null;
    }

    if (!localWs || typeof localWs !== 'object') {
      localWs = {
        unit: remoteWs.unit || { name: 'workspace', version: 2 },
        global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
        tables: { workspaces: {} },
      };
    }

    localWs.unit = localWs.unit || { name: 'workspace', version: 2 };
    localWs.global = localWs.global || { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] };
    localWs.global.workspaceIds = Array.isArray(localWs.global.workspaceIds) ? localWs.global.workspaceIds : [];
    localWs.tables = localWs.tables || {};
    localWs.tables.workspaces = localWs.tables.workspaces || {};

    // Merge archived & pinned session IDs
    const archived = new Set([...(localWs.global.archivedSessionIds || []), ...(remoteWs.global?.archivedSessionIds || [])]);
    const pinned = new Set([...(localWs.global.pinnedSessionIds || []), ...(remoteWs.global?.pinnedSessionIds || [])]);
    localWs.global.archivedSessionIds = Array.from(archived);
    localWs.global.pinnedSessionIds = Array.from(pinned);

    for (const [remoteWsId, rec] of remoteEntries) {
      if (!rec || typeof rec.path !== 'string' || !rec.path.trim()) continue;
      const existingById = localWs.tables.workspaces[remoteWsId];
      let existingPathDir = false;
      if (existingById?.path && isCompatibleLocalAbsPath(existingById.path)) {
        try {
          existingPathDir = (await fs.stat(existingById.path)).isDirectory();
        } catch {
          existingPathDir = false;
        }
      }
      if (existingById && existingPathDir) {
        existingById.sessionIds = Array.from(new Set([...(existingById.sessionIds || []), ...(rec.sessionIds || [])]));
        if (!existingById.title && rec.title) existingById.title = rec.title;
        if (!localWs.global.workspaceIds.includes(remoteWsId)) {
          localWs.global.workspaceIds.push(remoteWsId);
        }
        continue;
      }

      const isDefault = Boolean(
        (remoteWs.global?.defaultWorkspaceId && remoteWsId === remoteWs.global.defaultWorkspaceId)
        || isDefaultWorkspacePath(rec.path),
      );
      const matchedProj = findMatchedProject(remoteWsId, rec.path);
      const resolved = await this.ensureLocalWorkspaceForRemote({
        peerId: sourcePeerId,
        peerName: sourcePeerName,
        remotePath: rec.path,
        remoteWorkspaceId: remoteWsId,
        remoteProjectId: matchedProj?.id || '',
        title: rec.title,
        isDefaultWorkspace: isDefault,
      });

      const resolvedKey = normalizeRemotePathKey(resolved.localPath);
      const matchId = (resolved.localWorkspaceId && localWs.tables.workspaces[resolved.localWorkspaceId]
        ? resolved.localWorkspaceId
        : Object.keys(localWs.tables.workspaces).find(
            id => localWs.tables.workspaces[id]?.path && normalizeRemotePathKey(localWs.tables.workspaces[id].path) === resolvedKey,
          ));

      if (matchId) {
        const targetRec = localWs.tables.workspaces[matchId];
        targetRec.sessionIds = Array.from(new Set([...(targetRec.sessionIds || []), ...(rec.sessionIds || [])]));
        if (!targetRec.title && (resolved.displayTitle || rec.title)) {
          targetRec.title = resolved.displayTitle || rec.title;
        }
        if (!localWs.global.workspaceIds.includes(matchId)) {
          localWs.global.workspaceIds.push(matchId);
        }
      } else {
        let targetId = resolved.localWorkspaceId || remoteWsId || crypto.randomUUID();
        if (localWs.tables.workspaces[targetId]) {
          targetId = crypto.randomUUID();
        }
        const now = new Date().toISOString();
        localWs.tables.workspaces[targetId] = {
          path: resolved.localPath,
          title: resolved.displayTitle || rec.title || path.basename(resolved.localPath) || 'workspace',
          sessionIds: Array.from(new Set(rec.sessionIds || [])),
          createdAt: rec.createdAt || now,
          updatedAt: rec.updatedAt || now,
        };
        if (!localWs.global.workspaceIds.includes(targetId)) {
          localWs.global.workspaceIds.push(targetId);
        }
        if (resolved.isDefault && !localWs.global.defaultWorkspaceId) {
          localWs.global.defaultWorkspaceId = targetId;
        }
      }
    }

    const nextRaw = JSON.stringify(localWs, null, 2) + '\n';
    if (existingRaw && existingRaw === nextRaw) {
      return { applied: false };
    }
    if (backupId && existingRaw) {
      await this.#backupExisting(localPath, key, backupId);
    }
    await writeFileAtomic(localPath, nextRaw);
    return { applied: true };
  }

  /**
   * Compare local and remote manifests and compute directional sync actions.
   */
  diffManifests(localManifest, remoteManifest, direction = 'both') {
    const matchKeyFor = (item) => {
      if (item.sessionId && item.fileName) {
        return `session:${item.sessionId}/${item.fileName}`;
      }
      const parsedRel = parseSessionSyncRelPath(item.key);
      return parsedRel ? parsedRel.matchKey : item.key;
    };

    const localMap = new Map();
    for (const item of (localManifest.items || [])) {
      const mk = matchKeyFor(item);
      const prev = localMap.get(mk);
      if (!prev || (item.eventCount ?? -1) > (prev.eventCount ?? -1) || item.mtimeMs > prev.mtimeMs) {
        localMap.set(mk, item);
      }
    }
    const remoteMap = new Map();
    for (const item of (remoteManifest.items || [])) {
      const mk = matchKeyFor(item);
      const prev = remoteMap.get(mk);
      if (!prev || (item.eventCount ?? -1) > (prev.eventCount ?? -1) || item.mtimeMs > prev.mtimeMs) {
        remoteMap.set(mk, item);
      }
    }

    const allKeys = Array.from(new Set([...localMap.keys(), ...remoteMap.keys()])).sort();
    const makeAction = (item, reason, otherItem = null, extra = {}) => ({
      key: item.key,
      category: item.category,
      size: item.size,
      reason,
      ...(item.sessionId ? { sessionId: item.sessionId } : {}),
      ...(item.fileName ? { fileName: item.fileName } : {}),
      ...(item.originCwd ? { originCwd: item.originCwd } : {}),
      ...(item.isDefaultWorkspace ? { isDefaultWorkspace: true } : {}),
      ...(otherItem?.key && otherItem.key !== item.key ? { peerOrLocalKey: otherItem.key } : {}),
      ...extra,
    });

    const pull = [];
    const push = [];
    const unchanged = [];

    for (const mk of allKeys) {
      const l = localMap.get(mk);
      const r = remoteMap.get(mk);
      const lHash = l ? (l.contentSha256 || l.sha256) : null;
      const rHash = r ? (r.contentSha256 || r.sha256) : null;
      if (l && r && lHash === rHash) {
        unchanged.push(l.key);
        continue;
      }
      if (direction === 'pull') {
        if (r) pull.push(makeAction(r, l ? 'updated-remote' : 'missing-local', l));
      } else if (direction === 'push') {
        if (l) push.push(makeAction(l, r ? 'updated-local' : 'missing-remote', r));
      } else {
        if (!l && r) {
          pull.push(makeAction(r, 'missing-local'));
        } else if (l && !r) {
          push.push(makeAction(l, 'missing-remote'));
        } else if (l && r) {
          if (SYMMETRIC_MERGE_KEYS.has(r.key) || SYMMETRIC_MERGE_KEYS.has(l.key)) {
            const preferLocal = l.mtimeMs > r.mtimeMs + 1000;
            pull.push(makeAction(r, 'merge-both', l, { preferLocal }));
            push.push(makeAction(l, 'merge-both', r));
          } else if (typeof r.eventCount === 'number' && typeof l.eventCount === 'number' && r.eventCount !== l.eventCount) {
            if (r.eventCount > l.eventCount) {
              pull.push(makeAction(r, 'more-events-remote', l));
            } else {
              push.push(makeAction(l, 'more-events-local', r));
            }
          } else if (r.mtimeMs > l.mtimeMs + 1000) {
            pull.push(makeAction(r, 'newer-remote', l));
          } else if (l.mtimeMs > r.mtimeMs + 1000) {
            push.push(makeAction(l, 'newer-local', r));
          } else {
            if (r.size > l.size) {
              pull.push(makeAction(r, 'larger-remote', l));
            } else if (l.size > r.size) {
              push.push(makeAction(l, 'larger-local', r));
            } else {
              pull.push(makeAction(r, 'tie-remote', l));
            }
          }
        }
      }
    }

    const byPriority = (a, b) => (syncKeyPriority(a.key) - syncKeyPriority(b.key)) || a.key.localeCompare(b.key);
    pull.sort(byPriority);
    push.sort(byPriority);

    return { pull, push, unchangedCount: unchanged.length };
  }

  async #getPeerProjectsCached(peerServer, peerId, maxAgeMs = 15_000) {
    if (!peerServer || !peerId) return [];
    const cached = this.peerProjectsCache.get(peerId);
    if (cached && (Date.now() - cached.fetchedAt) < maxAgeMs) {
      return cached.projects;
    }
    const list = await peerServer.callPeer(peerId, 'fs.listProjects', {}, { timeoutMs: 5000 }).catch(() => null);
    if (Array.isArray(list)) {
      this.peerProjectsCache.set(peerId, { projects: list, fetchedAt: Date.now() });
      return list;
    }
    return cached?.projects || [];
  }

  /**
   * Scan all local sessions on disk and repair orphan synced sessions,
   * missing/mismatched `session_projcache` title entries, and missing workspace attachments.
   */
  async reconcileSyncedWorkspaces({ peerServer = null, peerId = '', peerName = '', remoteProjects = null } = {}) {
    const peersProjects = [];
    if (peerId && Array.isArray(remoteProjects)) {
      peersProjects.push({ peerId, peerName: peerName || peerId, projects: remoteProjects });
    } else if (peerServer) {
      const onlinePeers = peerServer.getPeersStatus().filter(p => p.online);
      for (const p of onlinePeers) {
        try {
          const list = await peerServer.callPeer(p.deviceId, 'fs.listProjects', {}, { timeoutMs: 4000 });
          if (Array.isArray(list)) {
            peersProjects.push({ peerId: p.deviceId, peerName: p.deviceName || p.deviceId, projects: list });
          }
        } catch {
          // ignore unreachable or timed-out peer during reconcile
        }
      }
    }

    const matchRemoteProject = (remotePath) => {
      const wantKey = normalizeRemotePathKey(remotePath);
      if (!wantKey) return null;
      for (const group of peersProjects) {
        for (const p of (group.projects || [])) {
          if (p?.path && normalizeRemotePathKey(p.path) === wantKey) {
            return {
              peerId: group.peerId || '',
              peerName: group.peerName || group.peerId || '',
              remoteProjectId: p.id || '',
              remoteWorkspaceId: p.workspaceId || '',
              title: p.name || '',
            };
          }
        }
      }
      return null;
    };

    const beforeProxies = new Set(this.configStore.getRemoteWorkspaces().map(r => normalizeRemotePathKey(r.localPath)));
    const beforeWorkspaceKeys = new Set(beforeProxies);
    for (const w of (this.hostServices?.workspaceRegistry?.list?.() || [])) {
      if (w?.path) {
        const real = await fs.realpath(w.path).catch(() => w.path);
        beforeWorkspaceKeys.add(normalizeRemotePathKey(real));
      }
    }
    try {
      const rawWs = await fs.readFile(path.join(this.dshHome, 'storages', 'workspace.json'), 'utf8');
      const parsedWs = JSON.parse(rawWs);
      for (const rec of Object.values(parsedWs?.tables?.workspaces || {})) {
        if (rec?.path) {
          const real = await fs.realpath(rec.path).catch(() => rec.path);
          beforeWorkspaceKeys.add(normalizeRemotePathKey(real));
        }
      }
    } catch {
      // workspace.json absent
    }
    const newlySeenWorkspaces = new Set();
    let sessionsMigrated = 0;
    let titlesHydrated = 0;
    let scannedSessions = 0;

    const sessionFiles = await walkCategoryFiles(path.join(this.dshHome, 'sessions'), 'sessions');
    for (const f of sessionFiles) {
      const relInfo = parseSessionSyncRelPath(f.key);
      if (!relInfo) continue;

      let buf;
      try {
        buf = await fs.readFile(f.absPath);
      } catch {
        continue;
      }
      const parsed = parseSessionLogBuffer(buf, relInfo.fileName);
      if (!parsed) continue;
      scannedSessions += 1;

      const curCwd = parsed.header.cwd || '';
      let existsLocally = false;
      if (isCompatibleLocalAbsPath(curCwd)) {
        try {
          existsLocally = (await fs.stat(curCwd)).isDirectory();
        } catch {
          existsLocally = false;
        }
      }

      if (!existsLocally) {
        const matched = matchRemoteProject(curCwd);
        const targetWs = await this.ensureLocalWorkspaceForRemote({
          peerId: matched?.peerId || '',
          peerName: matched?.peerName || '',
          remotePath: curCwd,
          remoteWorkspaceId: matched?.remoteWorkspaceId || '',
          remoteProjectId: matched?.remoteProjectId || '',
          title: matched?.title || '',
          isDefaultWorkspace: isDefaultWorkspacePath(curCwd),
        });
        const targetKey = normalizeRemotePathKey(targetWs.localPath);
        if (!beforeWorkspaceKeys.has(targetKey)) {
          newlySeenWorkspaces.add(targetKey);
        }

        const slug = encodeSessionSlug(targetWs.localPath);
        const targetAbsPath = path.join(this.dshHome, 'sessions', slug, parsed.header.id, relInfo.fileName);
        const rewritten = rewriteSessionHeaderCwd(buf, relInfo.fileName, targetWs.localPath);
        await writeFileAtomic(targetAbsPath, rewritten.buffer);
        if (path.resolve(f.absPath).toLowerCase() !== path.resolve(targetAbsPath).toLowerCase()) {
          await fs.rm(path.dirname(f.absPath), { recursive: true, force: true }).catch(() => {});
          await fs.rmdir(path.dirname(path.dirname(f.absPath))).catch(() => {});
        }
        if (await this.#writeSessionProjCache(rewritten.parsed, targetWs.localPath)) {
          titlesHydrated += 1;
        }
        await this.#attachSessionToWorkspace(targetWs, parsed.header.id, { createIfMissing: true });
        sessionsMigrated += 1;
      } else {
        const realCwd = await fs.realpath(curCwd).catch(() => path.resolve(curCwd));
        let rw = this.configStore.findRemoteWorkspaceByLocalPath(realCwd);
        if (rw && rw.isStub) {
          const matched = matchRemoteProject(rw.remotePath);
          if (matched && (!rw.peerId || rw.peerId === matched.peerId)) {
            await this.ensureLocalWorkspaceForRemote({
              peerId: matched.peerId,
              peerName: matched.peerName,
              remotePath: rw.remotePath,
              remoteWorkspaceId: matched.remoteWorkspaceId || rw.remoteWorkspaceId,
              remoteProjectId: matched.remoteProjectId || rw.remoteProjectId,
              title: matched.title || rw.title,
            });
            rw = this.configStore.findRemoteWorkspaceByLocalPath(realCwd);
          }
        }
        if (await this.#writeSessionProjCache(parsed, realCwd)) {
          titlesHydrated += 1;
        }
        const isDef = isDefaultWorkspacePath(realCwd);
        await this.#attachSessionToWorkspace(
          {
            localPath: realCwd,
            localWorkspaceId: rw?.localWorkspaceId || '',
            title: rw?.title || path.basename(realCwd),
            displayTitle: rw?.displayTitle || rw?.title || path.basename(realCwd),
            isDefault: isDef,
          },
          parsed.header.id,
          { createIfMissing: Boolean(rw || isDef) },
        );
      }
    }

    for (const rw of this.configStore.getRemoteWorkspaces()) {
      const k = normalizeRemotePathKey(rw.localPath);
      if (!beforeProxies.has(k)) {
        newlySeenWorkspaces.add(k);
      }
    }

    const reg = this.hostServices?.workspaceRegistry;
    if (reg) {
      for (const sid of Array.from(this.pendingArchivedSessions)) {
        try {
          await reg.archiveSession?.(sid);
          this.pendingArchivedSessions.delete(sid);
        } catch {
          // leave pending if session is still unavailable
        }
      }
      for (const sid of Array.from(this.pendingPinnedSessions)) {
        try {
          await reg.pinSession?.(sid);
          this.pendingPinnedSessions.delete(sid);
        } catch {
          // leave pending if session is still unavailable
        }
      }
    }

    return {
      workspacesRegistered: newlySeenWorkspaces.size,
      sessionsMigrated,
      titlesHydrated,
      scannedSessions,
    };
  }

  /**
   * Preview or execute DSH state sync with a connected peer.
   */
  async syncWithPeer(peerServer, peerId, {
    direction = 'both',
    categories = SYNC_CATEGORIES,
    dryRun = false,
    installPlugins = true,
  } = {}) {
    const localManifest = await this.buildManifest(categories);
    const remoteManifest = await peerServer.callPeer(peerId, 'sync.getManifest', { categories });
    const diff = this.diffManifests(localManifest, remoteManifest, direction);

    if (dryRun) {
      return { dryRun: true, direction, categories, diff };
    }

    const peerMeta = peerServer.getPeerStatus?.(peerId);
    const sourcePeerName = peerMeta?.deviceName || peerId;
    const remoteProjects = await this.#getPeerProjectsCached(peerServer, peerId);

    const backupId = new Date().toISOString().replace(/[:.]/g, '-');
    const results = {
      pulled: [],
      pushed: [],
      skipped: [],
      errors: [],
      backupId,
      pluginInstall: null,
      remotePluginInstall: null,
      workspaceReconcile: null,
    };
    const totalOps = diff.pull.length + diff.push.length;
    let completed = 0;

    let pluginsUpdatedLocally = false;
    let pluginsUpdatedRemotely = false;

    // 1. Pull items from peer
    for (const item of diff.pull) {
      try {
        this.#emitProgress({ phase: 'pull', key: item.key, completed, total: totalOps });
        const chunks = [];
        let offset = 0;
        let expectedSha = null;
        while (true) {
          const part = await peerServer.callPeer(peerId, 'sync.readChunk', {
            key: item.key,
            offset,
            length: CHUNK_BYTES,
          });
          expectedSha = part.sha256;
          const buf = Buffer.from(part.dataB64, 'base64');
          chunks.push(buf);
          offset += buf.length;
          if (part.eof || buf.length === 0) break;
        }
        const full = Buffer.concat(chunks);
        if (expectedSha && sha256Buffer(full) !== expectedSha) {
          throw new Error(`SHA-256 verification failed pulling ${item.key}`);
        }
        const res = await this.applyIncomingItem({
          key: item.key,
          buffer: full,
          backupId,
          preferLocal: Boolean(item.preferLocal),
          sourcePeerId: peerId,
          sourcePeerName,
          itemMeta: item,
          remoteProjects,
        });
        if (res.applied) {
          results.pulled.push(item.key);
          if (item.category === 'plugins') pluginsUpdatedLocally = true;
        } else {
          results.skipped.push({ key: item.key, reason: res.reason });
        }
      } catch (err) {
        results.errors.push({ key: item.key, op: 'pull', error: err?.message || String(err) });
      }
      completed += 1;
    }

    // 2. Push items to peer
    for (const item of diff.push) {
      try {
        this.#emitProgress({ phase: 'push', key: item.key, completed, total: totalOps });
        const full = await this.#readItemBytes(item.key);
        const sha256 = sha256Buffer(full);
        const uploadId = crypto.randomBytes(8).toString('hex');
        await peerServer.callPeer(peerId, 'sync.writeBegin', {
          uploadId,
          key: item.key,
          totalSize: full.length,
          sha256,
          backupId,
          itemMeta: {
            sessionId: item.sessionId,
            originCwd: item.originCwd,
            isDefaultWorkspace: Boolean(item.isDefaultWorkspace),
          },
        });
        for (let pos = 0; pos < full.length; pos += CHUNK_BYTES) {
          const slice = full.subarray(pos, pos + CHUNK_BYTES);
          await peerServer.callPeer(peerId, 'sync.writeChunk', {
            uploadId,
            dataB64: slice.toString('base64'),
          });
        }
        const commitRes = await peerServer.callPeer(peerId, 'sync.writeCommit', { uploadId });
        if (commitRes.applied) {
          results.pushed.push(item.key);
          if (item.category === 'plugins') pluginsUpdatedRemotely = true;
        } else {
          results.skipped.push({ key: item.key, reason: commitRes.reason });
        }
      } catch (err) {
        results.errors.push({ key: item.key, op: 'push', error: err?.message || String(err) });
      }
      completed += 1;
    }

    // 3. Reconcile workspaces, session titles, and attachments locally (and on peer if pushed)
    results.workspaceReconcile = await this.reconcileSyncedWorkspaces({
      peerServer,
      peerId,
      peerName: sourcePeerName,
      remoteProjects,
    }).catch((err) => {
      this.logger?.warn?.(`[dsh-multi-pc] Workspace reconcile warning: ${err?.message || err}`);
      return null;
    });

    if (results.pushed.length > 0) {
      await peerServer.callPeer(peerId, 'sync.reconcileWorkspaces', {}, { timeoutMs: 15_000 }).catch(() => null);
    }

    // 4. Optional pnpm install when plugins changed
    const hasPendingLocally = (await this.#readPendingBundles()).length > 0;
    if (installPlugins && (pluginsUpdatedLocally || hasPendingLocally)) {
      results.pluginInstall = await this.installProfilePlugins().catch(err => ({
        ok: false,
        error: err?.message || String(err),
      }));
    }
    if (installPlugins && pluginsUpdatedRemotely) {
      try {
        results.remotePluginInstall = await peerServer.callPeer(peerId, 'sync.installPlugins', {}, { timeoutMs: 250_000 });
      } catch (err) {
        results.remotePluginInstall = { ok: false, error: err?.message || String(err) };
      }
    }

    this.#emitProgress({ phase: 'done', completed: totalOps, total: totalOps, results });
    return { dryRun: false, direction, categories, diff, results };
  }

  async installProfilePlugins() {
    return await installProfilePluginsHelper({
      dshHome: this.dshHome,
      profile: this.profile,
      pendingFilePath: this.#pendingBundlesPath(),
    });
  }

  async listBackups() {
    return await listBackupsInDir(path.join(this.configStore.multiPcDir, 'backups'));
  }

  async restoreBackup(backupId) {
    return await restoreBackupFromDir({
      backupsRoot: path.join(this.configStore.multiPcDir, 'backups'),
      backupId,
      resolveTargetFn: key => this.#resolveTargetForKey(key),
    });
  }

  registerHandlers(peerServer) {
    peerServer.registerHandler('sync.getManifest', params => this.buildManifest(params?.categories));
    peerServer.registerHandler('sync.readChunk', params => this.readItemChunk(params));
    peerServer.registerHandler('sync.writeBegin', (params, rpcCtx) => {
      const { uploadId, key, totalSize, sha256, backupId, itemMeta } = params;
      this.#resolveTargetForKey(key); // validate key eagerly
      this.stagingUploads.set(uploadId, {
        key,
        totalSize,
        sha256,
        backupId: backupId || new Date().toISOString().replace(/[:.]/g, '-'),
        sourcePeerId: rpcCtx?.peer?.deviceId || '',
        sourcePeerName: rpcCtx?.peer?.deviceName || '',
        itemMeta: itemMeta || null,
        chunks: [],
        received: 0,
      });
      return { ok: true };
    });
    peerServer.registerHandler('sync.writeChunk', ({ uploadId, dataB64 }) => {
      const entry = this.stagingUploads.get(uploadId);
      if (!entry) throw new Error(`Unknown uploadId: ${uploadId}`);
      const buf = Buffer.from(dataB64, 'base64');
      entry.received += buf.length;
      if (entry.received > 256 * 1024 * 1024) {
        this.stagingUploads.delete(uploadId);
        throw new Error('Upload exceeded 256 MiB limit');
      }
      entry.chunks.push(buf);
      return { ok: true, received: entry.received };
    });
    peerServer.registerHandler('sync.writeCommit', async ({ uploadId }) => {
      const entry = this.stagingUploads.get(uploadId);
      if (!entry) throw new Error(`Unknown uploadId: ${uploadId}`);
      this.stagingUploads.delete(uploadId);
      const full = Buffer.concat(entry.chunks);
      if (entry.sha256 && sha256Buffer(full) !== entry.sha256) {
        throw new Error(`SHA-256 verification failed for ${entry.key}`);
      }
      let remoteProjects = [];
      if (
        entry.sourcePeerId
        && (entry.key === 'settings/storages/workspace.json' || entry.key.startsWith('sessions/'))
      ) {
        remoteProjects = await this.#getPeerProjectsCached(peerServer, entry.sourcePeerId);
      }
      return await this.applyIncomingItem({
        key: entry.key,
        buffer: full,
        backupId: entry.backupId,
        sourcePeerId: entry.sourcePeerId,
        sourcePeerName: entry.sourcePeerName,
        itemMeta: entry.itemMeta,
        remoteProjects,
      });
    });
    peerServer.registerHandler('sync.reconcileWorkspaces', (_params, rpcCtx) => this.reconcileSyncedWorkspaces({
      peerServer,
      peerId: rpcCtx?.peer?.deviceId || '',
      peerName: rpcCtx?.peer?.deviceName || '',
    }));
    peerServer.registerHandler('sync.installPlugins', () => this.installProfilePlugins());
  }
}
