/**
 * dsh-multi-pc — Host Cordis Plugin Entry.
 *
 * Orchestrates:
 * - Persistent Ed25519 identity & state store (<DSH_HOME>/multi-pc/)
 * - E2EE WebSocket peer mesh server + multi-URL auto-reconnect
 * - LAN UDP discovery & optional Cloudflare Quick Tunnel
 * - Remote contained project FS + cross-platform shell & interactive terminal
 * - 5-category DSH "Sync Everything" engine (sessions, plugins, skills, settings, credentials)
 * - 3-way per-project mirror sync + optional file watcher
 * - 12 DSH AI agent tools (`peer_*`) + dynamic system prompt + skill
 * - Local HTTP + SSE control API (`/dsh-multi-pc/*`) for the native UI
 */
import { promises as fs } from 'node:fs';
import { AgentToolsBridge } from './agent-tools.js';
import { CloudProjectSync } from './cloud-project-sync.js';
import { CloudStateSync } from './cloud-state-sync.js';
import { ConfigStore } from './config-store.js';
import { loadOrCreateIdentity } from './crypto.js';
import { LanDiscovery } from './discovery.js';
import { EnvBootstrapManager } from './env-bootstrap.js';
import { GitHubApiClient } from './github-api.js';
import { GitHubAuthManager } from './github-auth.js';
import { LocalApiServer } from './local-api.js';
import { MirrorSyncService } from './mirror-sync.js';
import { isCompatibleLocalAbsPath, isDefaultWorkspacePath, resolveMultiPcDir } from './paths.js';
import { PeerServer } from './peer-server.js';
import { RemoteFsService } from './remote-fs.js';
import { RemoteTerminalService } from './remote-terminal.js';
import { SyncEngine } from './sync-engine.js';
import { TunnelManager } from './tunnel.js';
import { VaultManager } from './vault-crypto.js';

export const name = 'dsh-multi-pc';

/**
 * Create and start a complete Multi-PC runtime (exported for standalone tests & host plugin).
 * @param {{ dshHome?: string, profile?: string, listenPort?: number, lanDiscovery?: boolean, legacyP2pEnabled?: boolean, cloudAutoStart?: boolean, logger?: any }} [opts]
 */
export async function createMultiPcRuntime(opts = {}) {
  const logger = opts.logger || console;
  const configStore = new ConfigStore({
    dshHome: opts.dshHome,
    profile: opts.profile,
    logger,
  });
  await configStore.load();

  if (opts.listenPort !== undefined || opts.lanDiscovery !== undefined || opts.legacyP2pEnabled !== undefined) {
    await configStore.update((s) => {
      if (opts.listenPort !== undefined) s.listenPort = opts.listenPort;
      if (opts.lanDiscovery !== undefined) s.lanDiscovery = opts.lanDiscovery;
      if (opts.legacyP2pEnabled !== undefined) s.cloud.legacyP2pEnabled = Boolean(opts.legacyP2pEnabled);
    });
  }

  const identity = await loadOrCreateIdentity(resolveMultiPcDir(configStore.dshHome));
  const vaultManager = new VaultManager({ dshHome: configStore.dshHome, logger });
  await vaultManager.load();
  const githubAuth = new GitHubAuthManager({ dshHome: configStore.dshHome, logger });
  await githubAuth.load();
  const githubApi = new GitHubApiClient({
    getToken: () => githubAuth.getToken(),
    logger,
  });
  const envBootstrap = new EnvBootstrapManager({ dshHome: configStore.dshHome, logger });
  await envBootstrap.load();
  const cloudStateSync = new CloudStateSync({
    configStore,
    identity,
    githubAuth,
    githubApi,
    vaultManager,
    envBootstrap,
    logger,
  });
  await cloudStateSync.load();
  const cloudProjectSync = new CloudProjectSync({
    configStore,
    identity,
    githubAuth,
    githubApi,
    vaultManager,
    envBootstrap,
    cloudStateSync,
    logger,
  });
  await cloudProjectSync.load();

  const tunnel = new TunnelManager({ dshHome: configStore.dshHome, logger });
  const peerServer = new PeerServer({
    identity,
    configStore,
    tunnelManager: tunnel,
    logger,
  });

  const remoteFs = new RemoteFsService({ configStore, logger });
  const remoteTerminal = new RemoteTerminalService({ configStore, logger });
  const syncEngine = new SyncEngine({ configStore, identity, logger });
  const mirrorSync = new MirrorSyncService({ configStore, peerServer, logger });

  const hostServices = {
    workspaceRegistry: null,
    storageDomain: null,
    workingDirectory: null,
    sessions: null,
    configEditor: null,
    credentials: null,
  };

  remoteFs.registerHandlers(peerServer);
  remoteTerminal.registerHandlers(peerServer);
  syncEngine.registerHandlers(peerServer);
  mirrorSync.registerHandlers(peerServer);

  const discovery = new LanDiscovery({
    identity,
    getMeta: () => {
      const s = configStore.getState();
      return {
        deviceName: s.deviceName,
        port: peerServer.getPort(),
        enabled: s.lanDiscovery !== false,
      };
    },
    logger,
  });

  const agentTools = new AgentToolsBridge({
    configStore,
    peerServer,
    syncEngine,
    mirrorSync,
    vaultManager,
    githubAuth,
    githubApi,
    envBootstrap,
    cloudStateSync,
    cloudProjectSync,
    identity,
    logger,
  });

  const localApi = new LocalApiServer({
    identity,
    configStore,
    discovery,
    tunnel,
    peerServer,
    remoteFs,
    remoteTerminal,
    syncEngine,
    mirrorSync,
    vaultManager,
    githubAuth,
    githubApi,
    envBootstrap,
    cloudStateSync,
    cloudProjectSync,
    logger,
  });

  const initialState = configStore.getState();
  const shouldStartLegacyP2p = Boolean(
    opts.listenPort !== undefined
    || initialState.cloud?.legacyP2pEnabled
    || (initialState.peers?.length || 0) > 0,
  );
  if (shouldStartLegacyP2p) {
    await peerServer.start();
    await discovery.start();
    mirrorSync.refreshWatchers();
  }

  if (shouldStartLegacyP2p && initialState.tunnel?.autoStart) {
    void tunnel.start({
      port: peerServer.getPort(),
      binaryPath: initialState.tunnel.binaryPath,
    }).catch((err) => {
      logger?.warn?.(`[dsh-multi-pc] Auto-start Cloudflare tunnel failed: ${err?.message || err}`);
    });
  }

  let lastCloudLoopKey = '';
  const syncCloudLoops = () => {
    if (opts.cloudAutoStart === false) return;
    const cur = configStore.getState();
    const cloud = cur.cloud || {};
    const authed = Boolean(githubAuth.getStatus()?.authenticated);
    const active = Boolean(cloud.enabled && !cloud.paused && authed);
    const nextKey = JSON.stringify({
      active,
      pollIntervalSec: cloud.pollIntervalSec,
      pushDebounceMs: cloud.pushDebounceMs,
    });
    if (nextKey === lastCloudLoopKey) return;
    lastCloudLoopKey = nextKey;
    if (active) {
      cloudStateSync.startLoops();
      cloudProjectSync.startLoops();
    } else {
      cloudStateSync.stopLoops();
      cloudProjectSync.stopLoops();
    }
  };
  syncCloudLoops();

  // Optional background auto-sync interval
  let autoSyncTimer = null;
  let lastAutoSyncMinutes = initialState.sync?.autoSyncMinutes || 0;
  const setupAutoSyncTimer = () => {
    if (autoSyncTimer) {
      clearInterval(autoSyncTimer);
      autoSyncTimer = null;
    }
    const mins = configStore.getState().sync?.autoSyncMinutes || 0;
    lastAutoSyncMinutes = mins;
    if (mins > 0) {
      autoSyncTimer = setInterval(() => {
        const s = configStore.getState();
        for (const peer of peerServer.getPeersStatus()) {
          if (!peer.online) continue;
          void syncEngine.syncWithPeer(peerServer, peer.deviceId, {
            direction: 'both',
            categories: s.sync.categories,
            installPlugins: s.sync.installPluginsOnPull,
          }).catch((err) => {
            logger?.debug?.(`[dsh-multi-pc] Auto-sync with ${peer.deviceName} failed: ${err?.message || err}`);
          });
        }
      }, mins * 60_000);
      if (autoSyncTimer.unref) autoSyncTimer.unref();
    }
  };
  setupAutoSyncTimer();
  const unsubConfig = configStore.onChange((s) => {
    if ((s.sync?.autoSyncMinutes || 0) !== lastAutoSyncMinutes) {
      setupAutoSyncTimer();
    }
    if ((s.cloud?.legacyP2pEnabled || (s.peers?.length || 0) > 0) && !peerServer.started) {
      void peerServer.start()
        .then(() => discovery.start())
        .then(() => mirrorSync.refreshWatchers())
        .catch((err) => {
          logger?.warn?.(`[dsh-multi-pc] Failed to start Legacy P2P services: ${err?.message || err}`);
        });
    }
    syncCloudLoops();
  });

  async function dispose() {
    unsubConfig();
    if (autoSyncTimer) {
      clearInterval(autoSyncTimer);
      autoSyncTimer = null;
    }
    cloudStateSync.dispose();
    cloudProjectSync.dispose();
    mirrorSync.dispose();
    await remoteTerminal.dispose();
    await discovery.stop();
    await tunnel.stop();
    await peerServer.stop();
  }

  function attachHostServices(services = {}) {
    for (const key of ['workspaceRegistry', 'storageDomain', 'workingDirectory', 'sessions', 'configEditor', 'credentials']) {
      if (services[key] !== undefined && services[key] !== null) {
        hostServices[key] = services[key];
      }
    }
    syncEngine.attachHostServices(services);
    agentTools.attachHostServices(services);
    cloudStateSync.attachHostServices(services);
    cloudProjectSync.attachHostServices(services);
  }

  /**
   * Ensure a resumed or newly created agent has an existing local working directory
   * (translating missing synced paths to a local proxy/default workspace so DSH never
   * blocks prompts with WORKING_DIRECTORY_UNAVAILABLE).
   */
  async function ensureAgentWorkingDirectory(agent, signal) {
    try {
      if (!agent?.id || !hostServices.workingDirectory || !hostServices.sessions) {
        return undefined;
      }
      const session = hostServices.sessions.get?.(agent.id);
      if (!session) return undefined;

      let curDir = '';
      try {
        curDir = hostServices.workingDirectory.get?.(session) || '';
      } catch {
        curDir = '';
      }
      if (!curDir) {
        curDir = session.header?.cwd || '';
      }

      if (curDir && isCompatibleLocalAbsPath(curDir)) {
        try {
          const st = await fs.stat(curDir);
          if (st.isDirectory()) return undefined;
        } catch {
          // Directory missing on disk; recover below
        }
      }

      const ar = configStore.getState().activeRemote;
      const matchesActiveRemote = Boolean(
        ar?.remotePath
        && curDir
        && curDir.replace(/\\/g, '/').toLowerCase() === String(ar.remotePath).replace(/\\/g, '/').toLowerCase(),
      );

      let targetWs = null;
      if (curDir) {
        targetWs = await syncEngine.ensureLocalWorkspaceForRemote({
          remotePath: curDir,
          isDefaultWorkspace: isDefaultWorkspacePath(curDir),
          ...(matchesActiveRemote
            ? {
                peerId: ar.peerId,
                peerName: ar.peerName,
                remoteProjectId: ar.projectId,
                remoteWorkspaceId: ar.workspaceId || '',
                title: ar.projectName,
              }
            : {}),
        });
      } else if (ar?.remotePath) {
        targetWs = await syncEngine.ensureLocalWorkspaceForRemote({
          peerId: ar.peerId,
          peerName: ar.peerName,
          remotePath: ar.remotePath,
          remoteProjectId: ar.projectId,
          remoteWorkspaceId: ar.workspaceId || '',
          title: ar.projectName,
        });
      } else {
        targetWs = await syncEngine.ensureLocalWorkspaceForRemote({ isDefaultWorkspace: true });
      }

      const resolvedDir = targetWs?.localPath || hostServices.workingDirectory.defaultDirectory;
      if (resolvedDir && typeof hostServices.workingDirectory.set === 'function') {
        await hostServices.workingDirectory.set(agent, resolvedDir, signal);
        logger?.info?.(`[dsh-multi-pc] Recovered missing working directory for session ${agent.id} -> ${resolvedDir}`);
      }
    } catch (err) {
      logger?.warn?.(`[dsh-multi-pc] ensureAgentWorkingDirectory skipped: ${err?.message || err}`);
    }
    return undefined;
  }

  return {
    identity,
    configStore,
    vaultManager,
    githubAuth,
    githubApi,
    envBootstrap,
    cloudStateSync,
    cloudProjectSync,
    discovery,
    tunnel,
    peerServer,
    remoteFs,
    remoteTerminal,
    syncEngine,
    mirrorSync,
    agentTools,
    localApi,
    attachHostServices,
    ensureAgentWorkingDirectory,
    syncCloudLoops,
    dispose,
  };
}

/**
 * DSH Cordis Plugin Entry.
 * @param {any} ctx
 * @param {{ dshHome?: string, profile?: string, listenPort?: number, lanDiscovery?: boolean }} [config]
 */
export function apply(ctx, config = {}) {
  const logger = ctx.logger || console;
  const runtimePromise = createMultiPcRuntime({
    dshHome: config.dshHome,
    profile: config.profile,
    listenPort: config.listenPort,
    lanDiscovery: config.lanDiscovery,
    legacyP2pEnabled: config.legacyP2pEnabled,
    cloudAutoStart: config.cloudAutoStart,
    logger,
  });

  let disposed = false;
  ctx.effect(() => () => {
    disposed = true;
    void runtimePromise.then(rt => rt.dispose()).catch(() => {});
  }, 'dsh-multi-pc: lifecycle');

  runtimePromise.then((rt) => {
    if (disposed) {
      void rt.dispose();
      return;
    }

    rt.agentTools.attach(ctx);

    ctx.inject(['webServer'], (webCtx) => {
      if (!webCtx?.webServer) return;
      webCtx.effect(() => rt.localApi.mount(webCtx.webServer), 'dsh-multi-pc: http-api');
    });

    ctx.inject(['storageDomain'], (sdCtx) => {
      if (!sdCtx?.storageDomain) return;
      rt.attachHostServices({ storageDomain: sdCtx.storageDomain });
    });

    ctx.inject(['configEditor'], (ceCtx) => {
      if (ceCtx?.configEditor) rt.attachHostServices({ configEditor: ceCtx.configEditor });
    });

    ctx.inject(['credentials'], (credCtx) => {
      if (credCtx?.credentials) rt.attachHostServices({ credentials: credCtx.credentials });
    });

    if (typeof ctx.on === 'function') {
      ctx.effect(() => ctx.on('agent/status', (payload) => {
        void rt.cloudProjectSync.handleAgentStatus(payload).catch(() => {});
      }), 'dsh-multi-pc: cloud-agent-status');

      for (const evtName of [
        'session/flush',
        'session/disposed',
        'domain/changed',
        'settings/document-updated',
        'plugin-manager/changed',
        'credentials/record-updated',
        'credentials/reference-updated',
        'skills/change',
      ]) {
        ctx.effect(() => ctx.on(evtName, (payload) => {
          rt.cloudStateSync.handleCordisEvent(evtName, payload);
        }), `dsh-multi-pc: cloud-${evtName}`);
      }
    }

    ctx.inject(['workingDirectory', 'sessions'], (wdCtx) => {
      if (!wdCtx?.workingDirectory || !wdCtx?.sessions) return;
      rt.attachHostServices({
        workingDirectory: wdCtx.workingDirectory,
        sessions: wdCtx.sessions,
      });
      if (typeof wdCtx.on === 'function') {
        wdCtx.effect(() => wdCtx.on('agent/created', async ({ agent, signal }) => {
          await rt.ensureAgentWorkingDirectory(agent, signal);
        }), 'dsh-multi-pc: agent-cwd-guard');
      }
    });

    ctx.inject(['workspaceRegistry'], (wsCtx) => {
      if (!wsCtx?.workspaceRegistry) return;
      rt.attachHostServices({ workspaceRegistry: wsCtx.workspaceRegistry });
      wsCtx.effect(() => {
        const timer = setTimeout(() => {
          if (disposed) return;
          void rt.syncEngine.reconcileSyncedWorkspaces({ peerServer: rt.peerServer }).catch((err) => {
            logger?.debug?.(`[dsh-multi-pc] Startup workspace reconcile skipped: ${err?.message || err}`);
          });
        }, 150);
        if (timer.unref) timer.unref();
        return () => clearTimeout(timer);
      }, 'dsh-multi-pc: startup-reconcile');
    });

    logger?.info?.(`[dsh-multi-pc] Ready (deviceId=${rt.identity.deviceId}, port=${rt.peerServer.getPort()})`);
  }).catch((err) => {
    logger?.error?.(`[dsh-multi-pc] Failed to start: ${err?.stack || err?.message || err}`);
  });
}
