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
import { AgentToolsBridge } from './agent-tools.js';
import { ConfigStore } from './config-store.js';
import { loadOrCreateIdentity } from './crypto.js';
import { LanDiscovery } from './discovery.js';
import { LocalApiServer } from './local-api.js';
import { MirrorSyncService } from './mirror-sync.js';
import { resolveMultiPcDir } from './paths.js';
import { PeerServer } from './peer-server.js';
import { RemoteFsService } from './remote-fs.js';
import { RemoteTerminalService } from './remote-terminal.js';
import { SyncEngine } from './sync-engine.js';
import { TunnelManager } from './tunnel.js';

export const name = 'dsh-multi-pc';

/**
 * Create and start a complete Multi-PC runtime (exported for standalone tests & host plugin).
 * @param {{ dshHome?: string, profile?: string, listenPort?: number, lanDiscovery?: boolean, logger?: any }} [opts]
 */
export async function createMultiPcRuntime(opts = {}) {
  const logger = opts.logger || console;
  const configStore = new ConfigStore({
    dshHome: opts.dshHome,
    profile: opts.profile,
    logger,
  });
  await configStore.load();

  if (opts.listenPort !== undefined || opts.lanDiscovery !== undefined) {
    await configStore.update((s) => {
      if (opts.listenPort !== undefined) s.listenPort = opts.listenPort;
      if (opts.lanDiscovery !== undefined) s.lanDiscovery = opts.lanDiscovery;
    });
  }

  const identity = await loadOrCreateIdentity(resolveMultiPcDir(configStore.dshHome));
  const tunnel = new TunnelManager({ dshHome: configStore.dshHome, logger });
  const peerServer = new PeerServer({
    identity,
    configStore,
    tunnelManager: tunnel,
    logger,
  });

  const remoteFs = new RemoteFsService({ configStore, logger });
  const remoteTerminal = new RemoteTerminalService({ configStore, logger });
  const syncEngine = new SyncEngine({ configStore, logger });
  const mirrorSync = new MirrorSyncService({ configStore, peerServer, logger });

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
    logger,
  });

  await peerServer.start();
  await discovery.start();
  mirrorSync.refreshWatchers();

  const initialState = configStore.getState();
  if (initialState.tunnel?.autoStart) {
    void tunnel.start({
      port: peerServer.getPort(),
      binaryPath: initialState.tunnel.binaryPath,
    }).catch((err) => {
      logger?.warn?.(`[dsh-multi-pc] Auto-start Cloudflare tunnel failed: ${err?.message || err}`);
    });
  }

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
  });

  async function dispose() {
    unsubConfig();
    if (autoSyncTimer) {
      clearInterval(autoSyncTimer);
      autoSyncTimer = null;
    }
    mirrorSync.dispose();
    await remoteTerminal.dispose();
    await discovery.stop();
    await tunnel.stop();
    await peerServer.stop();
  }

  return {
    identity,
    configStore,
    discovery,
    tunnel,
    peerServer,
    remoteFs,
    remoteTerminal,
    syncEngine,
    mirrorSync,
    agentTools,
    localApi,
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
      webCtx.effect(() => rt.localApi.mount(webCtx.webServer), 'dsh-multi-pc: http-api');
    });

    logger?.info?.(`[dsh-multi-pc] Ready (deviceId=${rt.identity.deviceId}, port=${rt.peerServer.getPort()})`);
  }).catch((err) => {
    logger?.error?.(`[dsh-multi-pc] Failed to start: ${err?.stack || err?.message || err}`);
  });
}
