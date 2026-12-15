/**
 * E2EE mutual-authenticated WebSocket peer channel protocol.
 * Handshake:
 *   1. Initiator -> Responder: JSON `hello` (Ed25519 identity + X25519 ephemeral + optional invite HMAC proof)
 *   2. Responder -> Initiator: JSON `hello-ack` (Ed25519 signature over full transcript + X25519 ephemeral)
 *   3. Both sides derive directional AES-256-GCM keys via HKDF-SHA256
 *   4. Initiator -> Responder: Encrypted `ready`
 *   5. Responder -> Initiator: Encrypted `ready-ack`
 * All post-handshake messages are encrypted binary frames with strict monotonic sequence counters.
 */
import crypto from 'node:crypto';
import {
  computeDeviceId,
  computePairingProof,
  deriveSessionKeys,
  generateEphemeralX25519,
  SessionCipher,
  signData,
  verifyPairingProof,
  verifySignature,
} from './crypto.js';

const PROTOCOL_VERSION = 1;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const HEARTBEAT_TIMEOUT_MS = 45_000;

function canonicalHello(msg) {
  return JSON.stringify({
    v: msg.v,
    deviceId: msg.deviceId,
    deviceName: msg.deviceName,
    platform: msg.platform,
    pubKey: msg.pubKey,
    ephPub: msg.ephPub,
    nonce: msg.nonce,
    urls: Array.isArray(msg.urls) ? msg.urls : [],
  });
}

/**
 * Authenticated, end-to-end encrypted RPC + streaming channel over a WebSocket.
 */
export class EncryptedPeerChannel {
  /**
   * @param {{
   *   ws: import('ws').WebSocket,
   *   cipher: SessionCipher,
   *   peerInfo: { deviceId: string, deviceName: string, platform: string, pubKey: string, urls: string[], fingerprint: string },
   *   handlers: Map<string, (params: any, ctx: any) => Promise<any> | any>,
   *   logger?: any,
   * }} opts
   */
  constructor(opts) {
    this.ws = opts.ws;
    this.cipher = opts.cipher;
    this.peerInfo = opts.peerInfo;
    this.handlers = opts.handlers;
    this.logger = opts.logger;

    this.nextReqId = 1;
    this.pending = new Map();
    this.streamListeners = new Map();
    this.eventListeners = new Set();
    this.closeListeners = new Set();
    this.closed = false;
    this.lastActivityAt = Date.now();
    this.latencyMs = null;

    this.ws.on('message', (data, isBinary) => this.#onWireMessage(data, isBinary));
    this.ws.on('close', (code, reason) => this.#onClose(code, reason?.toString?.() || ''));
    this.ws.on('error', (err) => {
      this.logger?.debug?.(`[dsh-multi-pc] Peer ${this.peerInfo.deviceName} ws error: ${err?.message || err}`);
    });

    this.heartbeatTimer = setInterval(() => this.#heartbeat(), HEARTBEAT_INTERVAL_MS);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  onEvent(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onClose(fn) {
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  onStream(streamId, fn) {
    this.streamListeners.set(streamId, fn);
    return () => this.streamListeners.delete(streamId);
  }

  sendRawFrame(obj) {
    if (this.closed || this.ws.readyState !== 1) {
      throw new Error(`Peer ${this.peerInfo.deviceName} is not connected`);
    }
    const packet = this.cipher.encrypt(JSON.stringify(obj));
    this.ws.send(packet, { binary: true });
  }

  /**
   * Call a remote RPC method over the E2EE channel.
   * @param {string} method
   * @param {any} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<any>}
   */
  call(method, params = {}, opts = {}) {
    if (this.closed || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`Peer ${this.peerInfo.deviceName} is offline`));
    }
    const timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    const id = this.nextReqId++;

    return new Promise((resolve, reject) => {
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (opts.signal && onAbort) {
          opts.signal.removeEventListener('abort', onAbort);
        }
        this.pending.delete(id);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error(`RPC call ${method} aborted`));
      };
      if (opts.signal) {
        if (opts.signal.aborted) {
          reject(new Error(`RPC call ${method} aborted`));
          return;
        }
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`RPC call ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (timer.unref) timer.unref();
      }

      this.pending.set(id, {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });

      try {
        this.sendRawFrame({ k: 'req', id, method, params });
      } catch (err) {
        cleanup();
        reject(err);
      }
    });
  }

  sendEvent(topic, payload) {
    if (this.closed || this.ws.readyState !== 1) return;
    this.sendRawFrame({ k: 'evt', topic, payload });
  }

  sendStream(streamId, event, payload) {
    if (this.closed || this.ws.readyState !== 1) return;
    this.sendRawFrame({ k: 'stream', streamId, event, payload });
  }

  #heartbeat() {
    if (this.closed || this.ws.readyState !== 1) return;
    if (Date.now() - this.lastActivityAt > HEARTBEAT_TIMEOUT_MS) {
      this.close(4002, 'heartbeat timeout');
      return;
    }
    try {
      this.sendRawFrame({ k: 'ping', ts: Date.now() });
    } catch {
      // ignore
    }
  }

  #onWireMessage(data, isBinary) {
    if (this.closed) return;
    if (!isBinary && !Buffer.isBuffer(data)) {
      this.close(4003, 'plaintext post-handshake frame rejected');
      return;
    }
    let msg;
    try {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const plaintext = this.cipher.decrypt(buf);
      msg = JSON.parse(plaintext.toString('utf8'));
    } catch (err) {
      this.logger?.warn?.(`[dsh-multi-pc] Decryption/framing error from ${this.peerInfo.deviceName}: ${err?.message || err}`);
      this.close(4004, 'decryption failed');
      return;
    }
    this.lastActivityAt = Date.now();
    this.#dispatch(msg);
  }

  #dispatch(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.k) {
      case 'ping':
        try {
          this.sendRawFrame({ k: 'pong', ts: msg.ts });
        } catch {
          // ignore
        }
        return;

      case 'pong':
        if (typeof msg.ts === 'number') {
          this.latencyMs = Math.max(0, Date.now() - msg.ts);
        }
        return;

      case 'res': {
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        if (msg.ok) {
          waiter.resolve(msg.result);
        } else {
          const err = new Error(msg.error || 'Remote RPC error');
          if (msg.code) err.code = msg.code;
          waiter.reject(err);
        }
        return;
      }

      case 'req': {
        void this.#handleRequest(msg);
        return;
      }

      case 'stream': {
        const listener = this.streamListeners.get(msg.streamId);
        if (listener) {
          try {
            listener(msg.event, msg.payload);
          } catch {
            // ignore
          }
          if (msg.event === 'end' || msg.event === 'error') {
            this.streamListeners.delete(msg.streamId);
          }
        }
        return;
      }

      case 'evt': {
        for (const fn of this.eventListeners) {
          try {
            fn(msg.topic, msg.payload, this);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  async #handleRequest(msg) {
    const handler = this.handlers.get(msg.method);
    if (!handler) {
      try {
        this.sendRawFrame({
          k: 'res',
          id: msg.id,
          ok: false,
          code: 'E_METHOD_NOT_FOUND',
          error: `Unknown RPC method: ${msg.method}`,
        });
      } catch {
        // ignore
      }
      return;
    }
    try {
      const result = await handler(msg.params ?? {}, {
        peer: this.peerInfo,
        channel: this,
      });
      this.sendRawFrame({ k: 'res', id: msg.id, ok: true, result });
    } catch (err) {
      try {
        this.sendRawFrame({
          k: 'res',
          id: msg.id,
          ok: false,
          code: err?.code || 'E_RPC_ERROR',
          error: err?.message || String(err),
        });
      } catch {
        // ignore
      }
    }
  }

  close(code = 1000, reason = 'normal closure') {
    if (this.closed) return;
    try {
      if (this.ws.readyState === 0 || this.ws.readyState === 1) {
        this.ws.close(code, reason);
      }
    } catch {
      // ignore
    }
    this.#onClose(code, reason);
  }

  #onClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const err = new Error(`Peer ${this.peerInfo.deviceName} disconnected (${code}${reason ? `: ${reason}` : ''})`);
    err.code = 'E_PEER_DISCONNECTED';
    for (const waiter of this.pending.values()) {
      waiter.reject(err);
    }
    this.pending.clear();
    for (const listener of this.streamListeners.values()) {
      try {
        listener('error', { message: err.message });
      } catch {
        // ignore
      }
    }
    this.streamListeners.clear();
    for (const fn of this.closeListeners) {
      try {
        fn(code, reason);
      } catch {
        // ignore
      }
    }
    this.closeListeners.clear();
  }
}

/**
 * Perform the client-side (initiator) mutual E2EE handshake on an open WebSocket.
 */
export function performInitiatorHandshake({
  ws,
  identity,
  deviceName,
  urls,
  expectedPeer,
  inviteSecret,
  handlers,
  logger,
  timeoutMs = 15_000,
}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stage = 'await-ack';
    let cipher = null;
    let ackData = null;

    const eph = generateEphemeralX25519();
    const nonce = crypto.randomBytes(16).toString('base64url');
    const hello = {
      t: 'hello',
      v: PROTOCOL_VERSION,
      deviceId: identity.deviceId,
      deviceName,
      platform: process.platform,
      pubKey: identity.publicKeyPem,
      ephPub: eph.publicKeyB64,
      nonce,
      urls,
    };
    const helloCanon = canonicalHello(hello);
    hello.sig = signData(identity.privateKeyPem, helloCanon);
    if (inviteSecret) {
      hello.pairAuth = computePairingProof(inviteSecret, Buffer.from(helloCanon, 'utf8'));
    }

    const timer = setTimeout(() => {
      cleanup();
      try {
        ws.close(4001, 'handshake timeout');
      } catch {
        // ignore
      }
      reject(new Error('Peer handshake timed out'));
    }, timeoutMs);
    if (timer.unref) timer.unref();

    function cleanup() {
      clearTimeout(timer);
      ws.off('message', onMsg);
      ws.off('close', onClose);
      ws.off('error', onErr);
    }

    function fail(err) {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.close(4005, err.message.slice(0, 100));
      } catch {
        // ignore
      }
      reject(err);
    }

    function onClose(code, reason) {
      fail(new Error(`Peer closed during handshake (${code}${reason ? `: ${reason}` : ''})`));
    }

    function onErr(err) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }

    function onMsg(data, isBinary) {
      try {
        if (stage === 'await-ack') {
          if (isBinary) throw new Error('Expected JSON hello-ack');
          const ack = JSON.parse(Buffer.from(data).toString('utf8'));
          if (ack?.t === 'error') {
            throw new Error(ack.error || 'Peer rejected connection');
          }
          if (ack?.t !== 'hello-ack' || ack.v !== PROTOCOL_VERSION) {
            throw new Error('Unexpected handshake response');
          }
          if (computeDeviceId(ack.pubKey) !== ack.deviceId) {
            throw new Error('Peer deviceId/publicKey mismatch');
          }
          if (expectedPeer?.deviceId && ack.deviceId !== expectedPeer.deviceId) {
            throw new Error(`Unexpected peer deviceId ${ack.deviceId}`);
          }
          if (expectedPeer?.pubKey && ack.pubKey !== expectedPeer.pubKey) {
            throw new Error('Peer public key mismatch (possible key change or MITM)');
          }

          const ackCanon = canonicalHello(ack);
          const transcript = Buffer.from(`${helloCanon}\n${ackCanon}`, 'utf8');
          if (!verifySignature(ack.pubKey, transcript, ack.sig)) {
            throw new Error('Peer handshake signature invalid');
          }

          const { txKey, rxKey } = deriveSessionKeys({
            localPrivateKey: eph.privateKey,
            peerPublicKeyB64: ack.ephPub,
            transcriptBuffer: transcript,
            role: 'initiator',
          });
          cipher = new SessionCipher(txKey, rxKey, 'c2s');
          ackData = ack;
          stage = 'await-ready-ack';
          ws.send(cipher.encrypt(JSON.stringify({ t: 'ready' })), { binary: true });
          return;
        }

        if (stage === 'await-ready-ack') {
          if (!isBinary) throw new Error('Expected encrypted ready-ack');
          const plain = cipher.decrypt(Buffer.isBuffer(data) ? data : Buffer.from(data));
          const msg = JSON.parse(plain.toString('utf8'));
          if (msg?.t !== 'ready-ack') {
            throw new Error('Expected ready-ack');
          }
          settled = true;
          cleanup();
          const channel = new EncryptedPeerChannel({
            ws,
            cipher,
            peerInfo: {
              deviceId: ackData.deviceId,
              fingerprint: ackData.deviceId.slice(0, 16).toUpperCase().match(/.{1,4}/g).join('-'),
              deviceName: ackData.deviceName,
              platform: ackData.platform,
              pubKey: ackData.pubKey,
              urls: Array.isArray(ackData.urls) ? ackData.urls : [],
            },
            handlers,
            logger,
          });
          resolve(channel);
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    }

    ws.on('message', onMsg);
    ws.on('close', onClose);
    ws.on('error', onErr);
    ws.send(JSON.stringify(hello));
  });
}

/**
 * Perform the server-side (responder) mutual E2EE handshake on an incoming WebSocket.
 */
export function performResponderHandshake({
  ws,
  identity,
  deviceName,
  getUrls,
  authorizePeer,
  onPaired,
  handlers,
  logger,
  timeoutMs = 15_000,
}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stage = 'await-hello';
    let cipher = null;
    let peerHello = null;
    let pairedViaInvite = null;

    const timer = setTimeout(() => {
      cleanup();
      try {
        ws.close(4001, 'handshake timeout');
      } catch {
        // ignore
      }
      reject(new Error('Incoming peer handshake timed out'));
    }, timeoutMs);
    if (timer.unref) timer.unref();

    function cleanup() {
      clearTimeout(timer);
      ws.off('message', onMsg);
      ws.off('close', onClose);
      ws.off('error', onErr);
    }

    function fail(err) {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        if (ws.readyState === 1 && stage === 'await-hello') {
          ws.send(JSON.stringify({ t: 'error', error: err.message }));
        }
        ws.close(4005, err.message.slice(0, 100));
      } catch {
        // ignore
      }
      reject(err);
    }

    function onClose(code, reason) {
      fail(new Error(`Peer closed during incoming handshake (${code}${reason ? `: ${reason}` : ''})`));
    }

    function onErr(err) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }

    async function onMsg(data, isBinary) {
      try {
        if (stage === 'await-hello') {
          if (isBinary) throw new Error('Expected JSON hello');
          const hello = JSON.parse(Buffer.from(data).toString('utf8'));
          if (hello?.t !== 'hello' || hello.v !== PROTOCOL_VERSION) {
            throw new Error('Invalid hello protocol frame');
          }
          if (hello.deviceId === identity.deviceId) {
            throw new Error('Cannot connect to self');
          }
          if (computeDeviceId(hello.pubKey) !== hello.deviceId) {
            throw new Error('Peer deviceId/publicKey mismatch');
          }
          const helloCanon = canonicalHello(hello);
          if (!verifySignature(hello.pubKey, helloCanon, hello.sig)) {
            throw new Error('Peer hello signature verification failed');
          }

          const auth = await authorizePeer(hello, helloCanon, verifyPairingProof);
          if (!auth || !auth.allowed) {
            throw new Error(auth?.reason || 'Peer is not paired and no matching active pairing invite was provided');
          }
          pairedViaInvite = auth.invite || null;
          peerHello = hello;

          const eph = generateEphemeralX25519();
          const ack = {
            t: 'hello-ack',
            v: PROTOCOL_VERSION,
            deviceId: identity.deviceId,
            deviceName,
            platform: process.platform,
            pubKey: identity.publicKeyPem,
            ephPub: eph.publicKeyB64,
            nonce: crypto.randomBytes(16).toString('base64url'),
            urls: getUrls(),
          };
          const ackCanon = canonicalHello(ack);
          const transcript = Buffer.from(`${helloCanon}\n${ackCanon}`, 'utf8');
          ack.sig = signData(identity.privateKeyPem, transcript);

          const { txKey, rxKey } = deriveSessionKeys({
            localPrivateKey: eph.privateKey,
            peerPublicKeyB64: hello.ephPub,
            transcriptBuffer: transcript,
            role: 'responder',
          });
          cipher = new SessionCipher(txKey, rxKey, 's2c');
          stage = 'await-ready';
          ws.send(JSON.stringify(ack));
          return;
        }

        if (stage === 'await-ready') {
          if (!isBinary) throw new Error('Expected encrypted ready');
          const plain = cipher.decrypt(Buffer.isBuffer(data) ? data : Buffer.from(data));
          const msg = JSON.parse(plain.toString('utf8'));
          if (msg?.t !== 'ready') {
            throw new Error('Expected ready confirmation');
          }

          if (onPaired) {
            await onPaired(peerHello, pairedViaInvite);
          }

          ws.send(cipher.encrypt(JSON.stringify({ t: 'ready-ack' })), { binary: true });
          settled = true;
          cleanup();
          const channel = new EncryptedPeerChannel({
            ws,
            cipher,
            peerInfo: {
              deviceId: peerHello.deviceId,
              fingerprint: peerHello.deviceId.slice(0, 16).toUpperCase().match(/.{1,4}/g).join('-'),
              deviceName: peerHello.deviceName,
              platform: peerHello.platform,
              pubKey: peerHello.pubKey,
              urls: Array.isArray(peerHello.urls) ? peerHello.urls : [],
            },
            handlers,
            logger,
          });
          resolve(channel);
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    }

    ws.on('message', onMsg);
    ws.on('close', onClose);
    ws.on('error', onErr);
  });
}
