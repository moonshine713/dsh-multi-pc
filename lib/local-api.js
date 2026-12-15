/**
 * Local HTTP + SSE Control API mounted on DSH's `webServer` under `/dsh-multi-pc`.
 * Enforces strict loopback / same-origin checks before handling any request.
 */
import { buildLocalWsUrls, listLocalIPv4 } from './discovery.js';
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
    this.logger = opts.logger;
    this.sseClients = new Set();
  }

  async getStatusSnapshot() {
    await this.configStore.refreshDiscoveredProjects();
    const state = this.configStore.getState();
    const port = this.peerServer.getPort();
    const backups = await this.syncEngine.listBackups();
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
      tunnel: this.tunnel.getStatus(),
      discovered: this.discovery.getDiscovered(),
      peers: this.peerServer.getPeersStatus(),
      sharedProjects: state.sharedProjects,
      mirrors: state.mirrors,
      activeRemote: state.activeRemote,
      settings: {
        deviceName: state.deviceName,
        listenPort: state.listenPort,
        lanDiscovery: state.lanDiscovery,
        tunnel: state.tunnel,
        sync: state.sync,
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
        if (next.lanDiscovery) {
          await this.discovery.start();
        } else {
          await this.discovery.stop();
        }
        return { status: await this.getStatusSnapshot() };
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
        const activeRemote = await this.configStore.setActiveRemote(body.activeRemote ?? body);
        return { activeRemote };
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
