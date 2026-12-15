/**
 * Peer mesh server & outgoing connection manager.
 * Binds an HTTP + WebSocket server on 0.0.0.0:<port> for LAN, Tailscale, and
 * Cloudflare Quick Tunnel peer connections, manages pairing invites, maintains
 * live E2EE EncryptedPeerChannel instances, and automatically reconnects peers
 * with multi-URL fallback (LAN -> Tailscale -> Tunnel).
 */
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { createPairingInvite, parsePairingInvite } from './crypto.js';
import { buildLocalWsUrls } from './discovery.js';
import { performInitiatorHandshake, performResponderHandshake } from './peer-protocol.js';

const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
const MAX_ACTIVE_INVITES = 10;

function prioritizeUrls(urls) {
  const unique = Array.from(new Set((urls || []).filter(u => typeof u === 'string' && /^wss?:\/\//i.test(u))));
  const score = (u) => {
    if (u.startsWith('ws://192.168.') || u.startsWith('ws://10.') || /^ws:\/\/172\.(1[6-9]|2\d|3[01])\./.test(u)) return 0;
    if (/^ws:\/\/100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(u)) return 1;
    if (u.startsWith('ws://127.0.0.1') || u.startsWith('ws://localhost')) return 2;
    if (u.startsWith('ws://')) return 3;
    return 4; // wss:// tunnel last unless LAN is unreachable
  };
  return unique.sort((a, b) => score(a) - score(b));
}

export class PeerServer {
  /**
   * @param {{
   *   identity: any,
   *   configStore: import('./config-store.js').ConfigStore,
   *   tunnelManager?: import('./tunnel.js').TunnelManager,
   *   logger?: any,
   * }} opts
   */
  constructor(opts) {
    this.identity = opts.identity;
    this.configStore = opts.configStore;
    this.tunnelManager = opts.tunnelManager;
    this.logger = opts.logger;

    this.handlers = new Map();
    this.channels = new Map(); // deviceId -> EncryptedPeerChannel
    this.invites = new Map(); // shortCode -> invitePayload
    this.reconnectTimers = new Map();
    this.reconnectAttempts = new Map();
    this.connecting = new Map();
    this.statusListeners = new Set();
    this.streamEventListeners = new Set();

    this.httpServer = null;
    this.wss = null;
    this.boundPort = 0;
    this.started = false;
  }

  registerHandler(method, fn) {
    this.handlers.set(method, fn);
  }

  onStatusChange(fn) {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  onPeerEvent(fn) {
    this.streamEventListeners.add(fn);
    return () => this.streamEventListeners.delete(fn);
  }

  #notifyStatus() {
    for (const fn of this.statusListeners) {
      try {
        fn(this.getPeersStatus());
      } catch {
        // ignore
      }
    }
  }

  getPort() {
    return this.boundPort;
  }

  getAdvertisedUrls() {
    const urls = buildLocalWsUrls(this.boundPort);
    const tunnelUrl = this.tunnelManager?.getStatus?.()?.wsUrl;
    if (tunnelUrl) urls.push(tunnelUrl);
    return urls;
  }

  async start() {
    if (this.started) return;
    const state = this.configStore.getState();
    const listenPort = state.listenPort ?? 48731;

    this.httpServer = http.createServer((req, res) => {
      if (req.url === '/health') {
        const cur = this.configStore.getState();
        const body = JSON.stringify({
          ok: true,
          deviceId: this.identity.deviceId,
          fingerprint: this.identity.fingerprint,
          deviceName: cur.deviceName,
          platform: process.platform,
        });
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_PAYLOAD_BYTES,
    });

    this.httpServer.on('upgrade', (req, socket, head) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        void this.#handleIncomingWs(ws);
      });
    });

    await new Promise((resolve, reject) => {
      const tryListen = (portToTry, allowFallback) => {
        this.httpServer.once('error', (err) => {
          if (allowFallback && err?.code === 'EADDRINUSE' && portToTry !== 0) {
            this.logger?.warn?.(`[dsh-multi-pc] Port ${portToTry} in use; binding an ephemeral port`);
            tryListen(0, false);
            return;
          }
          reject(err);
        });
        this.httpServer.listen(portToTry, '0.0.0.0', () => {
          const addr = this.httpServer.address();
          this.boundPort = typeof addr === 'object' && addr ? addr.port : portToTry;
          resolve();
        });
      };
      tryListen(listenPort, true);
    });

    this.started = true;
    // Schedule initial reconnects to already paired peers
    for (const peer of this.configStore.getPeers()) {
      this.#scheduleReconnect(peer.deviceId, 500);
    }
  }

  async #handleIncomingWs(ws) {
    try {
      const cur = this.configStore.getState();
      const channel = await performResponderHandshake({
        ws,
        identity: this.identity,
        deviceName: cur.deviceName,
        getUrls: () => this.getAdvertisedUrls(),
        authorizePeer: (hello, helloCanon, verifyProof) => {
          const trusted = this.configStore.getPeer(hello.deviceId);
          if (trusted) {
            if (trusted.pubKey !== hello.pubKey) {
              return { allowed: false, reason: 'Trusted peer public key mismatch' };
            }
            return { allowed: true, invite: null };
          }
          if (!hello.pairAuth) {
            return { allowed: false, reason: 'Peer not paired and missing pairing proof' };
          }
          const now = Date.now();
          for (const [code, inv] of this.invites.entries()) {
            if (now > inv.expiresAt) {
              this.invites.delete(code);
              continue;
            }
            if (verifyProof(inv.secret, Buffer.from(helloCanon, 'utf8'), hello.pairAuth)) {
              return { allowed: true, invite: inv };
            }
          }
          return { allowed: false, reason: 'Invalid or expired pairing code' };
        },
        onPaired: async (hello, invite) => {
          if (invite) {
            this.invites.delete(invite.shortCode);
          }
          await this.configStore.upsertPeer({
            deviceId: hello.deviceId,
            fingerprint: hello.deviceId.slice(0, 16).toUpperCase().match(/.{1,4}/g).join('-'),
            deviceName: hello.deviceName,
            platform: hello.platform,
            pubKey: hello.pubKey,
            urls: Array.isArray(hello.urls) ? hello.urls : [],
            lastSeenAt: new Date().toISOString(),
          });
        },
        handlers: this.handlers,
        logger: this.logger,
      });

      this.#attachChannel(channel);
    } catch (err) {
      this.logger?.debug?.(`[dsh-multi-pc] Incoming peer connection rejected: ${err?.message || err}`);
    }
  }

  #attachChannel(channel) {
    const id = channel.peerInfo.deviceId;
    const prev = this.channels.get(id);
    if (prev && prev !== channel) {
      prev.close(4000, 'replaced by newer connection');
    }
    this.channels.set(id, channel);
    this.reconnectAttempts.delete(id);
    const t = this.reconnectTimers.get(id);
    if (t) {
      clearTimeout(t);
      this.reconnectTimers.delete(id);
    }

    channel.onEvent((topic, payload) => {
      for (const fn of this.streamEventListeners) {
        try {
          fn(id, topic, payload);
        } catch {
          // ignore
        }
      }
    });

    channel.onClose(() => {
      // Only remove if this exact channel is still the active one
      if (this.channels.get(id) === channel) {
        this.channels.delete(id);
        this.#notifyStatus();
        if (this.started && this.configStore.getPeer(id)) {
          this.#scheduleReconnect(id);
        }
      }
    });

    void this.configStore.upsertPeer({
      deviceId: id,
      deviceName: channel.peerInfo.deviceName,
      platform: channel.peerInfo.platform,
      pubKey: channel.peerInfo.pubKey,
      urls: channel.peerInfo.urls,
      lastSeenAt: new Date().toISOString(),
    }).catch(() => {});

    this.#notifyStatus();
  }

  #scheduleReconnect(deviceId, explicitDelayMs) {
    if (!this.started) return;
    if (this.channels.has(deviceId)) return;
    if (this.reconnectTimers.has(deviceId)) return;
    const peer = this.configStore.getPeer(deviceId);
    if (!peer || !Array.isArray(peer.urls) || peer.urls.length === 0) return;

    const attempt = (this.reconnectAttempts.get(deviceId) || 0) + 1;
    this.reconnectAttempts.set(deviceId, attempt);
    const delayMs = explicitDelayMs ?? Math.min(30_000, 1500 * Math.pow(2, Math.min(attempt - 1, 4)));

    const timer = setTimeout(() => {
      this.reconnectTimers.delete(deviceId);
      if (!this.started) return;
      const latestPeer = this.configStore.getPeer(deviceId);
      if (!latestPeer || this.channels.has(deviceId)) return;
      this.connectPeer(deviceId).catch(() => {
        this.#scheduleReconnect(deviceId);
      });
    }, delayMs);
    if (timer.unref) timer.unref();
    this.reconnectTimers.set(deviceId, timer);
  }

  /**
   * Generate a new pairing invite code (default 5-minute TTL) for another PC to consume.
   * @param {{ ttlMs?: number }} [opts]
   */
  createInvite(opts = {}) {
    const now = Date.now();
    for (const [k, v] of this.invites.entries()) {
      if (now > v.expiresAt) this.invites.delete(k);
    }
    if (this.invites.size >= MAX_ACTIVE_INVITES) {
      const oldest = this.invites.keys().next().value;
      if (oldest) this.invites.delete(oldest);
    }
    const state = this.configStore.getState();
    const invite = createPairingInvite({
      identity: this.identity,
      deviceName: state.deviceName,
      platform: process.platform,
      urls: this.getAdvertisedUrls(),
      ...(typeof opts?.ttlMs === 'number' ? { ttlMs: opts.ttlMs } : {}),
    });
    this.invites.set(invite.shortCode, invite.payload);
    return {
      token: invite.token,
      shortCode: invite.shortCode,
      expiresAt: invite.expiresAt,
      urls: invite.payload.urls,
    };
  }

  /**
   * Pair with another PC using its `dsh-pair://...` token (or optional override URL).
   * @param {string} inviteInput
   * @param {string} [overrideUrl]
   */
  async pairWithInvite(inviteInput, overrideUrl) {
    const invite = parsePairingInvite(inviteInput);
    if (invite.deviceId === this.identity.deviceId) {
      throw new Error('Cannot pair a device with itself');
    }
    const candidateUrls = overrideUrl
      ? [overrideUrl, ...(invite.urls || [])]
      : (invite.urls || []);
    const orderedUrls = prioritizeUrls(candidateUrls);
    if (orderedUrls.length === 0) {
      throw new Error('Pairing invite contains no reachable WebSocket URLs (enable LAN or Cloudflare tunnel on the host PC)');
    }

    const channel = await this.#dialAnyUrl({
      urls: orderedUrls,
      expectedPeer: { deviceId: invite.deviceId, pubKey: invite.pubKey },
      inviteSecret: invite.secret,
    });

    await this.configStore.upsertPeer({
      deviceId: invite.deviceId,
      fingerprint: invite.fingerprint,
      deviceName: channel.peerInfo.deviceName || invite.deviceName,
      platform: channel.peerInfo.platform || invite.platform,
      pubKey: invite.pubKey,
      urls: Array.from(new Set([...orderedUrls, ...(channel.peerInfo.urls || [])])),
      lastSeenAt: new Date().toISOString(),
    });
    this.#attachChannel(channel);
    return this.getPeerStatus(invite.deviceId);
  }

  /**
   * Connect (or return existing active channel) to a paired peer.
   */
  async connectPeer(deviceId, extraUrl) {
    const existing = this.channels.get(deviceId);
    if (existing && !existing.closed && existing.ws.readyState === 1) {
      return existing;
    }
    if (this.connecting.has(deviceId)) {
      return this.connecting.get(deviceId);
    }

    const peer = this.configStore.getPeer(deviceId);
    if (!peer) throw new Error(`Unknown paired peer: ${deviceId}`);

    const urls = prioritizeUrls([
      ...(extraUrl ? [extraUrl] : []),
      ...(peer.urls || []),
    ]);
    if (urls.length === 0) {
      throw new Error(`No URLs recorded for peer ${peer.deviceName}`);
    }

    const promise = (async () => {
      try {
        const channel = await this.#dialAnyUrl({
          urls,
          expectedPeer: { deviceId: peer.deviceId, pubKey: peer.pubKey },
        });
        this.#attachChannel(channel);
        return channel;
      } finally {
        this.connecting.delete(deviceId);
      }
    })();

    this.connecting.set(deviceId, promise);
    return promise;
  }

  async #dialAnyUrl({ urls, expectedPeer, inviteSecret }) {
    const cur = this.configStore.getState();
    const errors = [];
    for (const url of urls) {
      try {
        const ws = await new Promise((resolve, reject) => {
          const sock = new WebSocket(url, { handshakeTimeout: 5000, maxPayload: MAX_PAYLOAD_BYTES });
          const timer = setTimeout(() => {
            try {
              sock.terminate();
            } catch {
              // ignore
            }
            reject(new Error(`Connect timeout to ${url}`));
          }, 5500);
          if (timer.unref) timer.unref();

          sock.once('open', () => {
            clearTimeout(timer);
            resolve(sock);
          });
          sock.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });

        const channel = await performInitiatorHandshake({
          ws,
          identity: this.identity,
          deviceName: cur.deviceName,
          urls: this.getAdvertisedUrls(),
          expectedPeer,
          inviteSecret,
          handlers: this.handlers,
          logger: this.logger,
        });
        return channel;
      } catch (err) {
        errors.push(`${url}: ${err?.message || err}`);
      }
    }
    throw new Error(`Could not connect to peer (${errors.join(' | ')})`);
  }

  getChannel(deviceId) {
    const ch = this.channels.get(deviceId);
    if (!ch || ch.closed || ch.ws.readyState !== 1) return null;
    return ch;
  }

  async ensureChannel(deviceId) {
    const active = this.getChannel(deviceId);
    if (active) return active;
    return this.connectPeer(deviceId);
  }

  async callPeer(deviceId, method, params = {}, opts = {}) {
    const ch = await this.ensureChannel(deviceId);
    return ch.call(method, params, opts);
  }

  getPeerStatus(deviceId) {
    const peer = this.configStore.getPeer(deviceId);
    if (!peer) return null;
    const ch = this.getChannel(deviceId);
    return {
      ...peer,
      online: Boolean(ch),
      latencyMs: ch?.latencyMs ?? null,
    };
  }

  getPeersStatus() {
    return this.configStore.getPeers().map((p) => {
      const ch = this.getChannel(p.deviceId);
      return {
        ...p,
        online: Boolean(ch),
        latencyMs: ch?.latencyMs ?? null,
      };
    });
  }

  async disconnectAndRemovePeer(deviceId) {
    const t = this.reconnectTimers.get(deviceId);
    if (t) {
      clearTimeout(t);
      this.reconnectTimers.delete(deviceId);
    }
    const ch = this.channels.get(deviceId);
    if (ch) {
      this.channels.delete(deviceId);
      ch.close(1000, 'peer removed');
    }
    await this.configStore.removePeer(deviceId);
    this.#notifyStatus();
  }

  async stop() {
    this.started = false;
    for (const t of this.reconnectTimers.values()) {
      clearTimeout(t);
    }
    this.reconnectTimers.clear();
    this.reconnectAttempts.clear();

    for (const ch of this.channels.values()) {
      ch.close(1001, 'server shutting down');
    }
    this.channels.clear();

    if (this.wss) {
      await new Promise((resolve) => {
        try {
          this.wss.close(() => resolve());
        } catch {
          resolve();
        }
      });
      this.wss = null;
    }
    if (this.httpServer) {
      await new Promise((resolve) => {
        try {
          this.httpServer.close(() => resolve());
        } catch {
          resolve();
        }
      });
      this.httpServer = null;
    }
    this.boundPort = 0;
  }
}
