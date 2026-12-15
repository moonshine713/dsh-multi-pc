/**
 * LAN network enumeration and optional UDP broadcast discovery beacon.
 * Enumerates local IPv4 addresses (including Tailscale 100.64.0.0/10 interfaces)
 * and discovers sibling DSH Multi-PC instances on the local subnet.
 */
import dgram from 'node:dgram';
import os from 'node:os';

export const DISCOVERY_PORT = 48732;
const BEACON_INTERVAL_MS = 5000;
const PEER_EXPIRE_MS = 20000;

/**
 * List non-loopback IPv4 addresses on this machine.
 * Prioritizes private LAN (192.168/16, 10/8, 172.16/12) and Tailscale CGNAT (100.64/10).
 * @returns {Array<{ address: string, netmask: string, iface: string, kind: 'lan' | 'tailscale' | 'other' }>}
 */
export function listLocalIPv4() {
  const ifaces = os.networkInterfaces();
  const results = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!Array.isArray(addrs)) continue;
    for (const info of addrs) {
      if (!info || info.family !== 'IPv4' || info.internal) continue;
      const addr = info.address;
      // Skip link-local APIPA 169.254.x.x
      if (addr.startsWith('169.254.')) continue;
      let kind = 'other';
      const parts = addr.split('.').map(Number);
      if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
        kind = 'tailscale';
      } else if (
        parts[0] === 10
        || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
        || (parts[0] === 192 && parts[1] === 168)
      ) {
        kind = 'lan';
      }
      results.push({ address: addr, netmask: info.netmask || '255.255.255.0', iface: name, kind });
    }
  }
  results.sort((a, b) => {
    const order = { lan: 0, tailscale: 1, other: 2 };
    return (order[a.kind] ?? 3) - (order[b.kind] ?? 3);
  });
  return results;
}

/**
 * Compute subnet broadcast address for an IPv4 + netmask.
 */
function broadcastAddress(address, netmask) {
  const a = address.split('.').map(Number);
  const m = netmask.split('.').map(Number);
  if (a.length !== 4 || m.length !== 4) return '255.255.255.255';
  return a.map((octet, idx) => (octet | (~m[idx] & 255))).join('.');
}

/**
 * Build WebSocket URLs for reaching this machine's peer port.
 * @param {number} port
 * @returns {string[]}
 */
export function buildLocalWsUrls(port) {
  if (!port || port <= 0) return [];
  const ips = listLocalIPv4();
  return ips.map(entry => `ws://${entry.address}:${port}/ws`);
}

export class LanDiscovery {
  /**
   * @param {{
   *   identity: { deviceId: string, fingerprint: string },
   *   getMeta: () => { deviceName: string, port: number, enabled: boolean },
   *   logger?: any,
   *   discoveryPort?: number
   * }} opts
   */
  constructor(opts) {
    this.identity = opts.identity;
    this.getMeta = opts.getMeta;
    this.logger = opts.logger;
    this.discoveryPort = opts.discoveryPort ?? DISCOVERY_PORT;
    this.socket = null;
    this.timer = null;
    this.discovered = new Map();
    this.listeners = new Set();
    this.running = false;
  }

  onUpdate(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  #notify() {
    const list = this.getDiscovered();
    for (const fn of this.listeners) {
      try {
        fn(list);
      } catch {
        // ignore listener failure
      }
    }
  }

  getDiscovered() {
    const now = Date.now();
    const out = [];
    for (const [id, entry] of this.discovered.entries()) {
      if (now - entry.lastSeenAt > PEER_EXPIRE_MS) {
        this.discovered.delete(id);
        continue;
      }
      out.push({ ...entry });
    }
    return out;
  }

  async start() {
    if (this.running) return;
    const meta = this.getMeta();
    if (!meta.enabled) return;
    this.running = true;

    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.socket = sock;
      sock.on('error', (err) => {
        this.logger?.debug?.(`[dsh-multi-pc] LAN discovery socket note: ${err?.message || err}`);
      });
      sock.on('message', (msg, rinfo) => {
        this.#handleMessage(msg, rinfo);
      });
      await new Promise((resolve) => {
        sock.once('listening', () => {
          try {
            sock.setBroadcast(true);
          } catch {
            // Ignore broadcast flag errors on restricted NICs
          }
          resolve();
        });
        sock.once('error', () => resolve());
        sock.bind(this.discoveryPort);
      });

      this.#broadcastOnce();
      this.timer = setInterval(() => this.#broadcastOnce(), BEACON_INTERVAL_MS);
      if (this.timer.unref) this.timer.unref();
    } catch (err) {
      this.logger?.debug?.(`[dsh-multi-pc] LAN discovery unavailable: ${err?.message || err}`);
    }
  }

  #handleMessage(msg, rinfo) {
    try {
      const data = JSON.parse(msg.toString('utf8'));
      if (!data || data.magic !== 'dsh-multi-pc-v1' || !data.deviceId || data.deviceId === this.identity.deviceId) {
        return;
      }
      if (!Number.isInteger(data.port) || data.port <= 0 || data.port > 65535) return;
      const url = `ws://${rinfo.address}:${data.port}/ws`;
      this.discovered.set(data.deviceId, {
        deviceId: data.deviceId,
        deviceName: String(data.deviceName || rinfo.address),
        fingerprint: String(data.fingerprint || ''),
        platform: String(data.platform || 'unknown'),
        address: rinfo.address,
        port: data.port,
        wsUrl: url,
        lastSeenAt: Date.now(),
      });
      this.#notify();
    } catch {
      // Ignore malformed UDP datagrams
    }
  }

  #broadcastOnce() {
    if (!this.socket || !this.running) return;
    const meta = this.getMeta();
    if (!meta.enabled || !meta.port) return;
    const payload = Buffer.from(JSON.stringify({
      magic: 'dsh-multi-pc-v1',
      deviceId: this.identity.deviceId,
      fingerprint: this.identity.fingerprint,
      deviceName: meta.deviceName,
      platform: process.platform,
      port: meta.port,
    }), 'utf8');

    const targets = new Set(['255.255.255.255']);
    for (const entry of listLocalIPv4()) {
      if (entry.kind === 'lan') {
        targets.add(broadcastAddress(entry.address, entry.netmask));
      }
    }
    for (const target of targets) {
      try {
        this.socket.send(payload, 0, payload.length, this.discoveryPort, target);
      } catch {
        // Ignore transient send errors
      }
    }
  }

  async stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      await new Promise((resolve) => {
        try {
          sock.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    this.discovered.clear();
  }
}
