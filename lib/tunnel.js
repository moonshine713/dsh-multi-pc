/**
 * Cloudflare Quick Tunnel (`cloudflared tunnel --url ...`) lifecycle manager.
 * Automatically discovers `cloudflared` from user config, PATH, or DSH profile
 * node_modules, spawns the quick tunnel pointing at the local peer WebSocket
 * port, parses the https://<slug>.trycloudflare.com URL, and converts it to
 * wss://<slug>.trycloudflare.com/ws for remote peer connectivity.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const TRY_CF_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

/**
 * Search common locations for the `cloudflared` binary.
 * @param {{ configuredPath?: string, dshHome?: string }} [opts]
 * @returns {string | null}
 */
export function findCloudflaredBinary({ configuredPath, dshHome } = {}) {
  const candidates = [];
  if (configuredPath && configuredPath.trim()) {
    candidates.push(configuredPath.trim());
  }
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const binCmd = process.platform === 'win32' ? 'cloudflared.CMD' : 'cloudflared';

  if (dshHome) {
    const profilesDir = path.join(dshHome, 'profiles');
    try {
      for (const prof of readdirSync(profilesDir)) {
        const nm = path.join(profilesDir, prof, 'node_modules');
        candidates.push(
          path.join(nm, 'cloudflared', 'bin', exe),
          path.join(nm, '.bin', exe),
          path.join(nm, '.bin', binCmd),
        );
      }
    } catch {
      // profiles directory may not exist in test/isolated runs
    }
  }

  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }

  // Probe PATH
  const probe = spawnSync(exe, ['--version'], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: 3000,
  });
  if (!probe.error) return exe;
  return null;
}

export class TunnelManager {
  /**
   * @param {{ dshHome: string, logger?: any }} opts
   */
  constructor(opts) {
    this.dshHome = opts.dshHome;
    this.logger = opts.logger;
    this.child = null;
    this.status = {
      state: 'off', // 'off' | 'starting' | 'running' | 'error'
      httpUrl: null,
      wsUrl: null,
      binaryPath: null,
      error: null,
      startedAt: null,
    };
    this.listeners = new Set();
    this.stopping = false;
  }

  onStatus(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  getStatus() {
    return { ...this.status };
  }

  #setStatus(patch) {
    this.status = { ...this.status, ...patch };
    const snap = this.getStatus();
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  /**
   * Start Cloudflare Quick Tunnel forwarding to 127.0.0.1:<port>.
   * @param {{ port: number, binaryPath?: string, timeoutMs?: number }} opts
   */
  async start({ port, binaryPath, timeoutMs = 25000 }) {
    if (!port || port <= 0) {
      throw new Error('Cannot start Cloudflare tunnel before peer server port is bound');
    }
    if (this.child && (this.status.state === 'running' || this.status.state === 'starting')) {
      return this.getStatus();
    }

    const bin = findCloudflaredBinary({ configuredPath: binaryPath, dshHome: this.dshHome });
    if (!bin) {
      const msg = 'cloudflared binary not found (install cloudflared or set its path in Multi-PC Settings)';
      this.#setStatus({ state: 'error', error: msg, httpUrl: null, wsUrl: null, binaryPath: null });
      throw new Error(msg);
    }

    this.stopping = false;
    this.#setStatus({
      state: 'starting',
      httpUrl: null,
      wsUrl: null,
      binaryPath: bin,
      error: null,
      startedAt: Date.now(),
    });

    const args = ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'];
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: useShell,
    });
    this.child = child;

    return await new Promise((resolve, reject) => {
      let settled = false;
      const tail = [];
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const msg = `Timed out waiting for Cloudflare Quick Tunnel URL (${tail.slice(-6).join(' | ')})`;
        this.#setStatus({ state: 'error', error: msg });
        void this.stop();
        reject(new Error(msg));
      }, timeoutMs);
      if (timer.unref) timer.unref();

      const handleLine = (line) => {
        if (!line) return;
        tail.push(line.trim());
        if (tail.length > 20) tail.shift();
        const match = line.match(TRY_CF_RE);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          const httpUrl = match[0];
          const wsUrl = httpUrl.replace(/^https:/i, 'wss:') + '/ws';
          this.#setStatus({ state: 'running', httpUrl, wsUrl, error: null });
          resolve(this.getStatus());
        }
      };

      const attachStream = (stream) => {
        let buf = '';
        stream.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? '';
          for (const l of lines) handleLine(l);
        });
      };
      if (child.stdout) attachStream(child.stdout);
      if (child.stderr) attachStream(child.stderr);

      child.once('error', (err) => {
        clearTimeout(timer);
        this.child = null;
        const msg = `cloudflared failed to start: ${err?.message || err}`;
        this.#setStatus({ state: 'error', error: msg, httpUrl: null, wsUrl: null });
        if (!settled) {
          settled = true;
          reject(new Error(msg));
        }
      });

      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        this.child = null;
        if (this.stopping) {
          this.#setStatus({ state: 'off', httpUrl: null, wsUrl: null, error: null });
        } else {
          const msg = `cloudflared exited unexpectedly (code=${code}, signal=${signal})`;
          this.#setStatus({ state: 'error', error: msg, httpUrl: null, wsUrl: null });
          if (!settled) {
            settled = true;
            reject(new Error(msg));
          }
        }
      });
    });
  }

  async stop() {
    this.stopping = true;
    const child = this.child;
    if (!child) {
      this.#setStatus({ state: 'off', httpUrl: null, wsUrl: null, error: null });
      return this.getStatus();
    }
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.child = null;
        this.#setStatus({ state: 'off', httpUrl: null, wsUrl: null, error: null });
        resolve();
      };
      child.once('exit', finish);
      try {
        if (process.platform === 'win32' && child.pid) {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 3000,
          });
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        // ignore kill error
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish();
      }, 2000);
      if (killTimer.unref) killTimer.unref();
    });
    return this.getStatus();
  }
}
