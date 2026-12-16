/**
 * Local HTTP + SSE Control API mounted on DSH's `webServer` under `/dsh-multi-pc`.
 * Enforces strict loopback / same-origin checks before handling any request.
 */
import { buildLocalWsUrls, listLocalIPv4 } from './discovery.js';
import { CLOUD_STATE_CATEGORIES } from './cloud-state-sync.js';
import {
  detectProjectBootstrap,
  installSelectedToolchainItems,
  runProjectBootstrapInstall,
} from './env-bootstrap.js';
import { DEFAULT_CLOUD_CATEGORIES } from './config-store.js';
import { SYNC_CATEGORIES } from './sync-engine.js';

const API_PREFIX = '/dsh-multi-pc';

function isLoopbackRemote(remoteAddress) {
  if (!remoteAddress) return false;
  return remoteAddress === '127.0.0.1'
    || remoteAddress === '::1'
    || remoteAddress === '::ffff:127.0.0.1';
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function loopbackAuthority(authority) {
  try {
    const u = new URL(`http://${authority}`);
    if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return null;
    return `loopback:${u.port === '' ? '80' : u.port}`;
  } catch {
    return null;
  }
}

function isAllowedClientRequest(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  // Electron main-window IPC bridge or local loopback browser
  const remote = req.socket?.remoteAddress;
  if (remote && !isLoopbackRemote(remote)) return false;

  const host = req.headers.host;
  const hostKey = host ? loopbackAuthority(host) : null;
  if (host && hostKey === null) return false;

  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    try {
      const originUrl = new URL(origin);
      if (originUrl.protocol === 'dsh-app:' || originUrl.protocol === 'file:') {
        return true;
      }
      if (hostKey !== null) {
        return loopbackAuthority(originUrl.host) === hostKey;
      }
      return LOOPBACK_HOSTS.has(originUrl.hostname.toLowerCase());
    } catch {
      return false;
    }
  }
  return true;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

export class LocalApiServer {
  /**
   * @param {{
   *   identity: any,
   *   configStore: import('./config-store.js').ConfigStore,
   *   discovery: import('./discovery.js').LanDiscovery,
   *   tunnel: import('./tunnel.js').TunnelManager,
   *   peerServer: import('./peer-server.js').PeerServer,
   *   remoteFs: import('./remote-fs.js').RemoteFsService,
   *   remoteTerminal: import('./remote-terminal.js').RemoteTerminalService,
   *   syncEngine: import('./sync-engine.js').SyncEngine,
   *   mirrorSync: import('./mirror-sync.js').MirrorSyncService,
   *   logger?: any,
   * }} opts
   */
  constructor(opts) {
    this.identity = opts.identity;
    this.configStore = opts.configStore;
    this.discovery = opts.discovery;
    this.tunnel = opts.tunnel;
    this.peerServer = opts.peerServer;
    this.remoteFs = opts.remoteFs;
    this.remoteTerminal = opts.remoteTerminal;
    this.syncEngine = opts.syncEngine;
    this.mirrorSync = opts.mirrorSync;
    this.vaultManager = opts.vaultManager || null;
    this.githubAuth = opts.githubAuth || null;
    this.githubApi = opts.githubApi || null;
    this.envBootstrap = opts.envBootstrap || null;
    this.cloudStateSync = opts.cloudStateSync || null;
    this.cloudProjectSync = opts.cloudProjectSync || null;
    this.logger = opts.logger;
    this.sseClients = new Set();
  }

  async getStatusSnapshot() {
    await this.configStore.refreshDiscoveredProjects();
    const state = this.configStore.getState();
    const port = this.peerServer.getPort();
    const backups = await this.syncEngine.listBackups();

    const cloudCfg = state.cloud || {};
    const cloudProjects = this.cloudProjectSync
      ? await this.cloudProjectSync.discoverCloudWorkspaces().catch(() => [])
      : [];
    const cloudBackups = this.cloudStateSync
      ? await this.cloudStateSync.listBackups().catch(() => [])
      : [];
    const stateSyncStatus = this.cloudStateSync ? this.cloudStateSync.getStatus() : null;

    return {
      localDevice: {
        deviceId: this.identity.deviceId,
        fingerprint: this.identity.fingerprint,
        deviceName: state.deviceName,
        platform: process.platform,
        port,
        lanIps: listLocalIPv4(),
        lanUrls: buildLocalWsUrls(port),
        dshHome: this.configStore.dshHome,
        profile: this.configStore.profile,
      },
      cloud: {
        enabled: Boolean(cloudCfg.enabled),
        paused: Boolean(cloudCfg.paused),
        legacyP2pEnabled: Boolean(cloudCfg.legacyP2pEnabled),
        auth: this.githubAuth ? this.githubAuth.getStatus() : { authenticated: false },
        repos: {
          stateRepoName: cloudCfg.stateRepoName || 'dsh-sync-state',
          projectsRepoName: cloudCfg.projectsRepoName || 'dsh-sync-projects',
        },
        categories: Array.isArray(cloudCfg.categories) ? cloudCfg.categories : [...DEFAULT_CLOUD_CATEGORIES],
        cloudStateCategories: CLOUD_STATE_CATEGORIES,
        rateLimit: this.githubApi ? this.githubApi.getRateLimitState() : null,
        stateSync: stateSyncStatus,
        vault: this.vaultManager ? this.vaultManager.getStatus() : null,
        projects: cloudProjects,
        cloudBackups,
      },
      tunnel: this.tunnel.getStatus(),
      discovered: this.discovery.getDiscovered(),
      peers: this.peerServer.getPeersStatus(),
      sharedProjects: state.sharedProjects,
      remoteWorkspaces: state.remoteWorkspaces || [],
      mirrors: state.mirrors,
      activeRemote: state.activeRemote,
      settings: {
        deviceName: state.deviceName,
        listenPort: state.listenPort,
        lanDiscovery: state.lanDiscovery,
        tunnel: state.tunnel,
        sync: state.sync,
        cloud: state.cloud,
      },
      backups,
      syncCategories: SYNC_CATEGORIES,
    };
  }

  broadcastSse(event, payload) {
    if (this.sseClients.size === 0) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(frame);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  mount(webServer) {
    const unsubs = [
      this.peerServer.onStatusChange(() => {
        void this.getStatusSnapshot().then(s => this.broadcastSse('status', s)).catch(() => {});
      }),
      this.tunnel.onStatus(() => {
        void this.getStatusSnapshot().then(s => this.broadcastSse('status', s)).catch(() => {});
      }),
      this.discovery.onUpdate(() => {
        void this.getStatusSnapshot().then(s => this.broadcastSse('status', s)).catch(() => {});
      }),
      this.configStore.onChange(() => {
        void this.getStatusSnapshot().then(s => this.broadcastSse('status', s)).catch(() => {});
      }),
      this.syncEngine.onProgress((evt) => {
        this.broadcastSse('sync-progress', evt);
      }),
      this.peerServer.onPeerEvent((peerId, topic, payload) => {
        if (topic === 'terminal/data') {
          this.broadcastSse('terminal-data', { peerId, ...payload });
        } else if (topic === 'terminal/exit') {
          this.broadcastSse('terminal-exit', { peerId, ...payload });
        }
      }),
    ];
    if (this.cloudStateSync) {
      unsubs.push(this.cloudStateSync.onStatus((st) => {
        this.broadcastSse('cloud-status', st);
        void this.getStatusSnapshot().then(s => this.broadcastSse('status', s)).catch(() => {});
      }));
      unsubs.push(this.cloudStateSync.onProgress((evt) => {
        this.broadcastSse('cloud-progress', evt);
      }));
    }
    if (this.cloudProjectSync) {
      unsubs.push(this.cloudProjectSync.onStatus(() => {
        void this.getStatusSnapshot().then(s => this.broadcastSse('status', s)).catch(() => {});
      }));
      unsubs.push(this.cloudProjectSync.onProgress((evt) => {
        this.broadcastSse('cloud-progress', evt);
      }));
    }

    const unregisterRoute = webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: (req, res) => this.#handleHttp(req, res),
    });

    return () => {
      unregisterRoute();
      for (const u of unsubs) u();
      for (const res of this.sseClients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      this.sseClients.clear();
    };
  }

  async #handleHttp(req, res) {
    if (!isAllowedClientRequest(req)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden non-loopback or cross-site origin' });
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const subPath = url.pathname.slice(API_PREFIX.length) || '/';

    try {
      if (req.method === 'GET' && subPath === '/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        });
        this.sseClients.add(res);
        const initial = await this.getStatusSnapshot();
        res.write(`event: status\ndata: ${JSON.stringify(initial)}\n\n`);
        const keepAlive = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(keepAlive);
          }
        }, 20_000);
        if (keepAlive.unref) keepAlive.unref();
        req.on('close', () => {
          clearInterval(keepAlive);
          this.sseClients.delete(res);
        });
        return;
      }

      if (req.method === 'GET' && subPath === '/status') {
        sendJson(res, 200, await this.getStatusSnapshot());
        return;
      }

      if (req.method === 'GET' && subPath === '/cloud/status') {
        const snap = await this.getStatusSnapshot();
        sendJson(res, 200, { ok: true, cloud: snap.cloud, localDevice: snap.localDevice });
        return;
      }

      if (req.method === 'GET' && subPath === '/cloud/projects') {
        const projects = this.cloudProjectSync
          ? await this.cloudProjectSync.discoverCloudWorkspaces()
          : [];
        sendJson(res, 200, { ok: true, projects });
        return;
      }

      if (req.method === 'GET' && subPath === '/cloud/backups') {
        const backups = this.cloudStateSync
          ? await this.cloudStateSync.listBackups()
          : [];
        sendJson(res, 200, { ok: true, backups });
        return;
      }

      if (req.method === 'GET' && subPath === '/bootstrap/toolchain') {
        const toolchain = this.envBootstrap
          ? await this.envBootstrap.getEffectiveToolchain()
          : null;
        sendJson(res, 200, { ok: true, toolchain });
        return;
      }

      if (req.method !== 'POST') {
        sendJson(res, 404, { ok: false, error: `Route not found: ${req.method} ${subPath}` });
        return;
      }

      const body = await readJsonBody(req);
      const result = await this.#dispatchPost(subPath, body);
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const status = err?.code === 'E_PATH_ESCAPE' || err?.code === 'E_READ_ONLY' ? 403
        : err?.code === 'E_CONFLICT' ? 409
          : 400;
      sendJson(res, status, { ok: false, error: err?.message || String(err), code: err?.code });
    }
  }

  async #dispatchPost(subPath, body) {
    switch (subPath) {
      case '/settings': {
        const next = await this.configStore.update((s) => {
          if (typeof body.deviceName === 'string' && body.deviceName.trim()) {
            s.deviceName = body.deviceName.trim();
          }
          if (Number.isInteger(body.listenPort) && body.listenPort >= 0 && body.listenPort <= 65535) {
            s.listenPort = body.listenPort;
          }
          if (typeof body.lanDiscovery === 'boolean') {
            s.lanDiscovery = body.lanDiscovery;
          }
          if (body.tunnel && typeof body.tunnel === 'object') {
            if (typeof body.tunnel.autoStart === 'boolean') s.tunnel.autoStart = body.tunnel.autoStart;
            if (typeof body.tunnel.binaryPath === 'string') s.tunnel.binaryPath = body.tunnel.binaryPath.trim();
          }
          if (body.sync && typeof body.sync === 'object') {
            if (Array.isArray(body.sync.categories)) {
              s.sync.categories = body.sync.categories.filter(c => SYNC_CATEGORIES.includes(c));
            }
            if (Number.isFinite(body.sync.autoSyncMinutes)) {
              s.sync.autoSyncMinutes = Math.max(0, Math.floor(body.sync.autoSyncMinutes));
            }
            if (typeof body.sync.installPluginsOnPull === 'boolean') {
              s.sync.installPluginsOnPull = body.sync.installPluginsOnPull;
            }
            if (Array.isArray(body.sync.projectMappings)) {
              s.sync.projectMappings = body.sync.projectMappings;
            }
          }
        });
        if (next.lanDiscovery && (next.cloud?.legacyP2pEnabled || this.peerServer.started)) {
          await this.discovery.start();
        } else {
          await this.discovery.stop();
        }
        return { status: await this.getStatusSnapshot() };
      }

      case '/cloud/auth/detect-gh': {
        if (!this.githubAuth) throw new Error('GitHub auth service not available');
        const gh = await this.githubAuth.detectGhCli();
        return { gh };
      }

      case '/cloud/auth/connect-gh': {
        if (!this.githubAuth) throw new Error('GitHub auth service not available');
        const auth = await this.githubAuth.connectWithGhCli();
        const cfg = this.configStore.getState().cloud || {};
        let repos = null;
        if (this.githubApi && auth.login) {
          repos = await this.githubApi.ensureSyncRepos(auth.login, {
            stateRepoName: cfg.stateRepoName,
            projectsRepoName: cfg.projectsRepoName,
          });
        }
        await this.configStore.updateCloudConfig({ enabled: true, paused: false });
        return { auth, repos, status: await this.getStatusSnapshot() };
      }

      case '/cloud/auth/device-start': {
        if (!this.githubAuth) throw new Error('GitHub auth service not available');
        const flow = await this.githubAuth.startDeviceFlow({
          clientId: body.clientId,
          scope: body.scope,
        });
        return { flow };
      }

      case '/cloud/auth/device-poll': {
        if (!this.githubAuth) throw new Error('GitHub auth service not available');
        const resPoll = await this.githubAuth.pollDeviceFlowOnce({
          deviceCode: body.deviceCode,
          clientId: body.clientId,
        });
        if (resPoll.status === 'authorized' && resPoll.auth?.login) {
          const cfg = this.configStore.getState().cloud || {};
          if (this.githubApi) {
            await this.githubApi.ensureSyncRepos(resPoll.auth.login, {
              stateRepoName: cfg.stateRepoName,
              projectsRepoName: cfg.projectsRepoName,
            });
          }
          await this.configStore.updateCloudConfig({ enabled: true, paused: false });
        }
        return { ...resPoll, statusSnapshot: await this.getStatusSnapshot() };
      }

      case '/cloud/auth/connect-pat': {
        if (!this.githubAuth) throw new Error('GitHub auth service not available');
        const auth = await this.githubAuth.connectWithPat(body.token);
        const cfg = this.configStore.getState().cloud || {};
        let repos = null;
        if (this.githubApi && auth.login) {
          repos = await this.githubApi.ensureSyncRepos(auth.login, {
            stateRepoName: cfg.stateRepoName,
            projectsRepoName: cfg.projectsRepoName,
          });
        }
        await this.configStore.updateCloudConfig({ enabled: true, paused: false });
        return { auth, repos, status: await this.getStatusSnapshot() };
      }

      case '/cloud/auth/disconnect': {
        if (!this.githubAuth) throw new Error('GitHub auth service not available');
        const auth = await this.githubAuth.disconnect();
        await this.configStore.updateCloudConfig({ enabled: false });
        return { auth, status: await this.getStatusSnapshot() };
      }

      case '/cloud/settings': {
        const patch = {};
        for (const k of [
          'enabled',
          'paused',
          'legacyP2pEnabled',
          'stateRepoName',
          'projectsRepoName',
          'pollIntervalSec',
          'pushDebounceMs',
          'projectsRoot',
          'autoCloneNewProjects',
          'syncDotfiles',
          'installPluginsOnPull',
        ]) {
          if (body[k] !== undefined) patch[k] = body[k];
        }
        if (Array.isArray(body.categories)) {
          patch.categories = body.categories.filter(c => DEFAULT_CLOUD_CATEGORIES.includes(c));
        }
        await this.configStore.updateCloudConfig(patch);
        return { status: await this.getStatusSnapshot() };
      }

      case '/cloud/sync-now': {
        const scope = body.scope || 'all';
        const out = {};
        if ((scope === 'all' || scope === 'state') && this.cloudStateSync) {
          out.state = await this.cloudStateSync.syncNow({
            categories: Array.isArray(body.categories) ? body.categories : undefined,
            dryRun: Boolean(body.dryRun),
            reason: body.reason || 'manual',
          });
        }
        if ((scope === 'all' || scope === 'projects') && this.cloudProjectSync) {
          if (body.workspaceId) {
            out.project = await this.cloudProjectSync.syncWorkspaceNow(body.workspaceId, {
              direction: body.direction || 'both',
              reason: body.reason || 'manual',
            });
          } else {
            out.projects = await this.cloudProjectSync.syncAll({
              direction: body.direction || 'both',
              reason: body.reason || 'manual',
            });
          }
        }
        return { result: out, status: await this.getStatusSnapshot() };
      }

      case '/cloud/pause': {
        await this.configStore.updateCloudConfig({ paused: true });
        return { status: await this.getStatusSnapshot() };
      }

      case '/cloud/resume': {
        await this.configStore.updateCloudConfig({ paused: false });
        return { status: await this.getStatusSnapshot() };
      }

      case '/cloud/restart-ack': {
        if (!this.cloudStateSync) throw new Error('CloudStateSync unavailable');
        await this.cloudStateSync.acknowledgeRestart();
        return { status: await this.getStatusSnapshot() };
      }

      case '/cloud/vault/setup': {
        if (!this.vaultManager) throw new Error('VaultManager unavailable');
        const resSetup = await this.vaultManager.setupNewVault();
        return {
          recoveryKey: resSetup.recoveryKey,
          meta: resSetup.meta,
          vault: this.vaultManager.getStatus(),
        };
      }

      case '/cloud/vault/unlock': {
        if (!this.vaultManager) throw new Error('VaultManager unavailable');
        const resUnlock = await this.vaultManager.unlockWithRecoveryKey(body.recoveryKey, body.meta || undefined);
        return { ...resUnlock, vault: this.vaultManager.getStatus() };
      }

      case '/cloud/vault/rotate': {
        if (!this.vaultManager) throw new Error('VaultManager unavailable');
        if (this.cloudStateSync && this.githubAuth?.getStatus?.().authenticated) {
          const rotated = await this.cloudStateSync.rotateVaultAndSync();
          return { ...rotated, vault: this.vaultManager.getStatus() };
        }
        const rotated = await this.vaultManager.rotateRecoveryKey(body.meta || undefined);
        return { recoveryKey: rotated.recoveryKey, meta: rotated.meta, vault: this.vaultManager.getStatus() };
      }

      case '/cloud/vault/lock': {
        if (!this.vaultManager) throw new Error('VaultManager unavailable');
        const vault = await this.vaultManager.lock({ forgetLocalKey: Boolean(body.forgetLocalKey) });
        return { vault };
      }

      case '/cloud/backups/restore': {
        if (!this.cloudStateSync) throw new Error('CloudStateSync unavailable');
        return await this.cloudStateSync.restoreBackup(body.backupId);
      }

      case '/cloud/projects/config': {
        if (!this.cloudProjectSync) throw new Error('CloudProjectSync unavailable');
        if (body.localPath && body.workspaceId) {
          await this.configStore.setWorkspaceMapping(body.workspaceId, body.localPath);
        }
        const patch = {};
        for (const k of ['mode', 'paused', 'encryptedSecrets', 'trustedAutoInstall', 'extraIgnores', 'requiredClis', 'postBootstrap']) {
          if (body[k] !== undefined) patch[k] = body[k];
        }
        const config = await this.cloudProjectSync.configureProject(body.workspaceId, patch);
        return { config, status: await this.getStatusSnapshot() };
      }

      case '/cloud/projects/sync': {
        if (!this.cloudProjectSync) throw new Error('CloudProjectSync unavailable');
        if (body.workspaceId) {
          const result = await this.cloudProjectSync.syncWorkspaceNow(body.workspaceId, {
            direction: body.direction || 'both',
            mode: body.mode,
            force: Boolean(body.force),
            reason: body.reason || 'manual',
          });
          return { result, status: await this.getStatusSnapshot() };
        }
        const results = await this.cloudProjectSync.syncAll({ direction: body.direction || 'both' });
        return { results, status: await this.getStatusSnapshot() };
      }

      case '/cloud/projects/clone': {
        if (!this.cloudProjectSync) throw new Error('CloudProjectSync unavailable');
        const result = await this.cloudProjectSync.cloneAndSyncWorkspace(body.workspaceId, {
          targetDir: body.targetDir,
          useWorktree: Boolean(body.useWorktree),
          primaryRepoDir: body.primaryRepoDir,
        });
        return { result, status: await this.getStatusSnapshot() };
      }

      case '/cloud/projects/resolve-conflict': {
        if (!this.cloudProjectSync) throw new Error('CloudProjectSync unavailable');
        const result = await this.cloudProjectSync.resolveConflict(
          body.workspaceId,
          body.conflictId || body.conflictRelPath || body.relPath,
          body.resolution || 'keep-local',
        );
        return { result, status: await this.getStatusSnapshot() };
      }

      case '/cloud/projects/resolve-branch': {
        if (!this.cloudProjectSync) throw new Error('CloudProjectSync unavailable');
        const result = await this.cloudProjectSync.resolveBranchDivergence(body.workspaceId, body.action || 'keep-local');
        return { result, status: await this.getStatusSnapshot() };
      }

      case '/bootstrap/toolchain/scan': {
        if (!this.envBootstrap) throw new Error('EnvBootstrapManager unavailable');
        const projects = this.cloudProjectSync ? await this.cloudProjectSync.discoverCloudWorkspaces().catch(() => []) : [];
        const workspaceDirs = projects.filter(p => p.hydratedLocally && p.localPath).map(p => p.localPath);
        const toolchain = await this.envBootstrap.scanAndSaveLocalToolchain({
          workspaceDirs,
          deviceName: this.configStore.getState().deviceName,
        });
        return { toolchain };
      }

      case '/bootstrap/toolchain/save': {
        if (!this.envBootstrap) throw new Error('EnvBootstrapManager unavailable');
        const toolchain = await this.envBootstrap.saveLocalToolchain(body.toolchain);
        return { toolchain };
      }

      case '/bootstrap/preflight': {
        if (!this.envBootstrap) throw new Error('EnvBootstrapManager unavailable');
        const projects = this.cloudProjectSync ? await this.cloudProjectSync.discoverCloudWorkspaces().catch(() => []) : [];
        const reqSet = new Set(Array.isArray(body.projectRequiredClis) ? body.projectRequiredClis : []);
        for (const p of projects) {
          if (body.workspaceId && p.workspaceId !== body.workspaceId) continue;
          for (const cli of (p.bootstrap?.requiredClis || [])) reqSet.add(cli);
        }
        const preflight = await this.envBootstrap.runPreflight({
          toolchain: body.toolchain,
          projectRequiredClis: Array.from(reqSet),
        });
        return { preflight };
      }

      case '/bootstrap/preflight/install': {
        if (!this.envBootstrap) throw new Error('EnvBootstrapManager unavailable');
        if (body.approved !== true) {
          throw new Error('Explicit user approval (approved: true) is required to run toolchain installs');
        }
        const preflight = body.preflight || (await this.envBootstrap.runPreflight({
          projectRequiredClis: body.projectRequiredClis || [],
        }));
        const result = await installSelectedToolchainItems(body.selectedIds || [], preflight, {
          approved: true,
          onLog: evt => this.broadcastSse('bootstrap-log', { scope: 'toolchain', ...evt }),
        });
        return { result };
      }

      case '/bootstrap/project-install': {
        if (!this.envBootstrap || !this.cloudProjectSync) {
          throw new Error('Bootstrap or CloudProjectSync unavailable');
        }
        const projects = await this.cloudProjectSync.discoverCloudWorkspaces();
        const proj = projects.find(p => p.workspaceId === body.workspaceId);
        if (!proj || !proj.hydratedLocally || !proj.localPath) {
          throw new Error(`Hydrated local workspace not found: ${body.workspaceId}`);
        }
        const detected = await detectProjectBootstrap(proj.localPath);
        const targets = Array.isArray(body.targets) && body.targets.length > 0
          ? body.targets
          : detected.packageManagers.filter(p => p.primary);
        const trustedLockfileOnly = Boolean(proj.trustedAutoInstall && (!body.postBootstrap || body.postBootstrap.length === 0));
        const result = await runProjectBootstrapInstall(proj.localPath, targets, {
          approved: Boolean(body.approved),
          trustedLockfileOnly,
          allowPostBootstrap: Boolean(body.allowPostBootstrap),
          postBootstrap: body.postBootstrap || [],
          onLog: evt => this.broadcastSse('bootstrap-log', { scope: 'project', workspaceId: body.workspaceId, ...evt }),
        });
        if (result.ok) {
          await this.envBootstrap.recordProjectBootstrap(body.workspaceId, detected);
        }
        return { result, status: await this.getStatusSnapshot() };
      }

      case '/invite':
        return { invite: this.peerServer.createInvite() };

      case '/pair': {
        const peer = await this.peerServer.pairWithInvite(body.token, body.overrideUrl);
        return { peer };
      }

      case '/peers/connect': {
        await this.peerServer.connectPeer(body.peerId, body.extraUrl);
        return { peer: this.peerServer.getPeerStatus(body.peerId) };
      }

      case '/peers/remove': {
        await this.peerServer.disconnectAndRemovePeer(body.peerId);
        return { removed: body.peerId };
      }

      case '/tunnel/start': {
        const state = this.configStore.getState();
        const tunnelStatus = await this.tunnel.start({
          port: this.peerServer.getPort(),
          binaryPath: body.binaryPath || state.tunnel.binaryPath,
        });
        return { tunnel: tunnelStatus };
      }

      case '/tunnel/stop': {
        const tunnelStatus = await this.tunnel.stop();
        return { tunnel: tunnelStatus };
      }

      case '/projects/add': {
        const project = await this.configStore.addSharedProject({
          name: body.name,
          path: body.path,
          readOnly: body.readOnly,
        });
        return { project };
      }

      case '/projects/remove': {
        await this.configStore.removeSharedProject(body.projectId);
        return { removed: body.projectId };
      }

      case '/projects/readonly': {
        await this.configStore.setProjectReadOnly(body.projectId, body.readOnly);
        return { updated: body.projectId };
      }

      case '/projects/refresh': {
        const projects = await this.configStore.refreshDiscoveredProjects();
        return { sharedProjects: projects };
      }

      case '/active-remote': {
        const payload = body.activeRemote !== undefined ? body.activeRemote : body;
        if (!payload || !payload.peerId || !payload.projectId) {
          await this.configStore.setActiveRemote(null);
          return { activeRemote: null, localWorkspace: null };
        }
        let localWorkspace = null;
        if (payload.remotePath) {
          localWorkspace = await this.syncEngine.ensureLocalWorkspaceForRemote({
            peerId: payload.peerId,
            peerName: payload.peerName || payload.peerId,
            remotePath: payload.remotePath,
            remoteWorkspaceId: payload.workspaceId || '',
            remoteProjectId: payload.projectId,
            title: payload.projectName || '',
          }).catch(() => null);
        }
        const activeRemote = await this.configStore.setActiveRemote({
          ...payload,
          ...(localWorkspace?.localPath ? { localWorkspacePath: localWorkspace.localPath } : {}),
        });
        return { activeRemote, localWorkspace };
      }

      case '/remote/projects': {
        const projects = await this.peerServer.callPeer(body.peerId, 'fs.listProjects', {});
        return { projects };
      }

      case '/remote/list':
        return await this.peerServer.callPeer(body.peerId, 'fs.listDir', {
          projectId: body.projectId,
          relPath: body.relPath || '',
          depth: body.depth ?? 1,
          includeHidden: Boolean(body.includeHidden),
        });

      case '/remote/read':
        return await this.peerServer.callPeer(body.peerId, 'fs.readFile', {
          projectId: body.projectId,
          relPath: body.relPath,
          offset: body.offset ?? 1,
          limit: body.limit ?? 0,
        });

      case '/remote/write':
        return await this.peerServer.callPeer(body.peerId, 'fs.writeFile', {
          projectId: body.projectId,
          relPath: body.relPath,
          content: body.content,
          encoding: body.encoding || 'utf8',
          expectedSha256: body.expectedSha256,
        });

      case '/remote/edit':
        return await this.peerServer.callPeer(body.peerId, 'fs.editFile', {
          projectId: body.projectId,
          relPath: body.relPath,
          oldText: body.oldText,
          newText: body.newText,
          replaceAll: Boolean(body.replaceAll),
          expectedSha256: body.expectedSha256,
        });

      case '/remote/mkdir':
        return await this.peerServer.callPeer(body.peerId, 'fs.mkdir', {
          projectId: body.projectId,
          relPath: body.relPath,
        });

      case '/remote/delete':
        return await this.peerServer.callPeer(body.peerId, 'fs.deletePath', {
          projectId: body.projectId,
          relPath: body.relPath,
          recursive: Boolean(body.recursive),
        });

      case '/remote/rename':
        return await this.peerServer.callPeer(body.peerId, 'fs.renamePath', {
          projectId: body.projectId,
          fromPath: body.fromPath,
          toPath: body.toPath,
        });

      case '/remote/search':
        return await this.peerServer.callPeer(body.peerId, 'fs.searchFiles', {
          projectId: body.projectId,
          query: body.query,
          isRegex: Boolean(body.isRegex),
          caseSensitive: Boolean(body.caseSensitive),
          relPath: body.relPath || '',
          maxResults: body.maxResults ?? 200,
        });

      case '/remote/git':
        return await this.peerServer.callPeer(body.peerId, 'fs.gitInfo', {
          projectId: body.projectId,
          action: body.action || 'status',
          args: body.args || [],
        });

      case '/terminal/create':
        return await this.peerServer.callPeer(body.peerId, 'term.create', {
          projectId: body.projectId,
          relCwd: body.relCwd || '',
          shell: body.shell,
        });

      case '/terminal/write':
        return await this.peerServer.callPeer(body.peerId, 'term.write', {
          termId: body.termId,
          input: body.input,
        });

      case '/terminal/kill':
        return await this.peerServer.callPeer(body.peerId, 'term.kill', {
          termId: body.termId,
        });

      case '/terminal/run':
        return await this.peerServer.callPeer(body.peerId, 'term.run', {
          projectId: body.projectId,
          command: body.command,
          relCwd: body.relCwd || '',
          timeoutMs: body.timeoutMs ?? 60_000,
        }, { timeoutMs: (body.timeoutMs ?? 60_000) + 5000 });

      case '/sync/preview': {
        const state = this.configStore.getState();
        const categories = Array.isArray(body.categories) ? body.categories : state.sync.categories;
        return await this.syncEngine.syncWithPeer(this.peerServer, body.peerId, {
          direction: body.direction || 'both',
          categories,
          dryRun: true,
        });
      }

      case '/sync/run': {
        const state = this.configStore.getState();
        const categories = Array.isArray(body.categories) ? body.categories : state.sync.categories;
        return await this.syncEngine.syncWithPeer(this.peerServer, body.peerId, {
          direction: body.direction || 'both',
          categories,
          dryRun: false,
          installPlugins: body.installPlugins ?? state.sync.installPluginsOnPull,
        });
      }

      case '/sync/restore':
        return await this.syncEngine.restoreBackup(body.backupId);

      case '/sync/repair-workspaces': {
        const report = await this.syncEngine.reconcileSyncedWorkspaces({ peerServer: this.peerServer });
        void this.getStatusSnapshot().then(s => this.broadcastSse('status', s)).catch(() => {});
        return { report };
      }

      case '/sync/install-plugins': {
        if (body.peerId) {
          const result = await this.peerServer.callPeer(body.peerId, 'sync.installPlugins', {}, { timeoutMs: 250_000 });
          return { target: 'remote', peerId: body.peerId, result };
        }
        const result = await this.syncEngine.installProfilePlugins();
        return { target: 'local', result };
      }

      case '/mirrors/save': {
        const mirror = await this.configStore.upsertMirror(body);
        this.mirrorSync.refreshWatchers();
        return { mirror };
      }

      case '/mirrors/remove': {
        await this.configStore.removeMirror(body.mirrorId);
        this.mirrorSync.refreshWatchers();
        return { removed: body.mirrorId };
      }

      case '/mirrors/preview':
        return await this.mirrorSync.preview(body.mirrorId, body.direction || 'both');

      case '/mirrors/sync':
        return await this.mirrorSync.sync(body.mirrorId, { direction: body.direction || 'both' });

      default:
        throw new Error(`Unknown action endpoint: ${subPath}`);
    }
  }
}
