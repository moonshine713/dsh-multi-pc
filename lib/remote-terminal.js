/**
 * Cross-platform Remote Shell & Interactive Terminal Manager.
 * Runs one-shot commands (`runCommand`) or persistent interactive shells
 * (`termCreate`, `termWrite`, `termKill`, `termList`) inside a shared project root.
 */
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { resolveInsideRoot } from './paths.js';

const MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

function pickShell(preferred) {
  if (process.platform === 'win32') {
    if (preferred === 'cmd') return { bin: 'cmd.exe', oneShot: ['/d', '/s', '/c'], interactive: ['/Q'] };
    const hasPwsh = spawnSync('pwsh.exe', ['-v'], { stdio: 'ignore', windowsHide: true, timeout: 1500 });
    const bin = !hasPwsh.error ? 'pwsh.exe' : 'powershell.exe';
    return {
      bin,
      oneShot: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'],
      interactive: ['-NoLogo', '-NoExit'],
    };
  }
  const envShell = process.env.SHELL && existsSync(process.env.SHELL) ? process.env.SHELL : null;
  const bin = preferred || envShell || (existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh');
  return {
    bin,
    oneShot: ['-c'],
    interactive: ['-i'],
  };
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 3000,
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  } catch {
    // ignore cleanup failures
  }
}

export class RemoteTerminalService {
  /**
   * @param {{ configStore: import('./config-store.js').ConfigStore, logger?: any }} opts
   */
  constructor(opts) {
    this.configStore = opts.configStore;
    this.logger = opts.logger;
    this.sessions = new Map(); // termId -> { id, peerId, projectId, child, channel, createdAt, cwd }
  }

  async #resolveProjectCwd(projectId, relCwd = '', { allowWrite = false } = {}) {
    await this.configStore.refreshDiscoveredProjects();
    const project = this.configStore.getProject(projectId);
    if (!project) {
      const err = new Error(`Shared project not found: ${projectId}`);
      err.code = 'E_PROJECT_NOT_FOUND';
      throw err;
    }
    if (allowWrite && project.readOnly) {
      const err = new Error(`Project "${project.name}" is marked read-only`);
      err.code = 'E_READ_ONLY';
      throw err;
    }
    const { absPath, relPosix } = await resolveInsideRoot(project.path, relCwd, { allowRoot: true });
    const st = await fs.stat(absPath);
    if (!st.isDirectory()) {
      throw new Error(`Working directory is not a directory: ${relPosix || '.'}`);
    }
    return { project, absPath, relPosix };
  }

  /**
   * Run a one-shot command inside the shared project directory.
   */
  async runCommand({ projectId, command, relCwd = '', shell, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (typeof command !== 'string' || !command.trim()) {
      throw new Error('Command must be a non-empty string');
    }
    const { absPath } = await this.#resolveProjectCwd(projectId, relCwd, { allowWrite: true });
    const sh = pickShell(shell);
    const start = Date.now();
    const timeout = Math.max(500, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 600_000));

    return await new Promise((resolve) => {
      const args = [...sh.oneShot, command];
      const child = spawn(sh.bin, args, {
        cwd: absPath,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: { ...process.env, TERM: 'xterm-256color', FORCE_COLOR: '0' },
      });

      const outChunks = [];
      const errChunks = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;

      const pushChunk = (list, chunk) => {
        if (totalBytes >= MAX_OUTPUT_BYTES) {
          truncated = true;
          return;
        }
        const remaining = MAX_OUTPUT_BYTES - totalBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        if (slice.length < chunk.length) truncated = true;
        totalBytes += slice.length;
        list.push(slice);
      };

      child.stdout?.on('data', c => pushChunk(outChunks, c));
      child.stderr?.on('data', c => pushChunk(errChunks, c));

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeout);
      if (timer.unref) timer.unref();

      const finish = (code, signal) => {
        clearTimeout(timer);
        resolve({
          exitCode: typeof code === 'number' ? code : (timedOut ? 124 : 1),
          signal: signal || null,
          timedOut,
          truncated,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          durationMs: Date.now() - start,
          cwd: absPath,
          platform: process.platform,
          shell: sh.bin,
        });
      };

      child.once('error', (err) => {
        errChunks.push(Buffer.from(err?.message || String(err), 'utf8'));
        finish(1, null);
      });
      child.once('close', finish);
    });
  }

  /**
   * Spawn an interactive terminal session whose stdout/stderr stream back over the peer channel.
   */
  async createSession({ projectId, relCwd = '', shell } = {}, rpcCtx) {
    const { project, absPath } = await this.#resolveProjectCwd(projectId, relCwd, { allowWrite: true });
    const sh = pickShell(shell);
    const termId = `term-${crypto.randomBytes(6).toString('hex')}`;
    const channel = rpcCtx?.channel;
    const peerId = rpcCtx?.peer?.deviceId || 'local';

    const child = spawn(sh.bin, sh.interactive, {
      cwd: absPath,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: { ...process.env, TERM: 'xterm-256color' },
    });

    const record = {
      id: termId,
      peerId,
      projectId: project.id,
      projectName: project.name,
      cwd: absPath,
      shell: sh.bin,
      child,
      channel,
      createdAt: Date.now(),
    };
    this.sessions.set(termId, record);

    const forward = (streamName, chunk) => {
      try {
        channel?.sendEvent?.('terminal/data', {
          termId,
          stream: streamName,
          data: chunk.toString('utf8'),
        });
      } catch {
        // ignore if peer closed
      }
    };
    child.stdout?.on('data', d => forward('stdout', d));
    child.stderr?.on('data', d => forward('stderr', d));

    const cleanup = (code, signal) => {
      if (this.sessions.get(termId) === record) {
        this.sessions.delete(termId);
      }
      try {
        channel?.sendEvent?.('terminal/exit', { termId, exitCode: code, signal: signal || null });
      } catch {
        // ignore
      }
    };

    child.once('close', cleanup);
    child.once('error', (err) => {
      forward('stderr', Buffer.from(`\r\n[terminal error] ${err?.message || err}\r\n`));
      cleanup(1, null);
    });

    if (channel && typeof channel.onClose === 'function') {
      channel.onClose(() => {
        void this.killSession({ termId });
      });
    }

    return {
      termId,
      projectId: project.id,
      projectName: project.name,
      cwd: absPath,
      shell: sh.bin,
      platform: process.platform,
    };
  }

  writeSession({ termId, input }) {
    const rec = this.sessions.get(termId);
    if (!rec) {
      throw new Error(`Terminal session not found or exited: ${termId}`);
    }
    if (!rec.child.stdin || rec.child.stdin.destroyed) {
      throw new Error(`Terminal stdin closed: ${termId}`);
    }
    rec.child.stdin.write(String(input ?? ''));
    return { ok: true };
  }

  async killSession({ termId }) {
    const rec = this.sessions.get(termId);
    if (!rec) return { ok: true, alreadyClosed: true };
    this.sessions.delete(termId);
    const child = rec.child;
    if (!child || child.exitCode !== null || child.killed) {
      return { ok: true };
    }
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      child.once('close', done);
      child.once('exit', done);
      killProcessTree(child);
      const t = setTimeout(done, 1500);
      if (t.unref) t.unref();
    });
    return { ok: true };
  }

  listSessions() {
    return Array.from(this.sessions.values()).map(s => ({
      termId: s.id,
      projectId: s.projectId,
      projectName: s.projectName,
      cwd: s.cwd,
      shell: s.shell,
      createdAt: s.createdAt,
    }));
  }

  async dispose() {
    const ids = Array.from(this.sessions.keys());
    for (const id of ids) {
      await this.killSession({ termId: id });
    }
  }

  registerHandlers(peerServer) {
    peerServer.registerHandler('term.run', params => this.runCommand(params));
    peerServer.registerHandler('term.create', (params, ctx) => this.createSession(params, ctx));
    peerServer.registerHandler('term.write', params => this.writeSession(params));
    peerServer.registerHandler('term.kill', params => this.killSession(params));
    peerServer.registerHandler('term.list', () => this.listSessions());
  }
}
