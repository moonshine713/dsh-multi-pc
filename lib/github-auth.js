/**
 * GitHub authentication & ephemeral GIT_ASKPASS credential bridge for DSH Cloud Sync.
 *
 * Priority order:
 *   1. `gh` CLI (`gh auth token`)
 *   2. GitHub OAuth Device Flow (`login/device/code` + `login/oauth/access_token`)
 *   3. Personal Access Token (PAT)
 *
 * Credentials are stored strictly in `<DSH_HOME>/cloud-sync/github-auth.json` (mode 0600)
 * and never persisted into `state.json` or `.git/config`.
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { resolveCloudSyncDir, resolveDshHome, writeFileAtomic } from './paths.js';

function defaultExecFile(cmd, args, opts) {
  return new Promise((resolve) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err?.code ?? 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? (err.message || String(err)) : null,
      });
    });
  });
}

/**
 * Run an async callback with an ephemeral `GIT_ASKPASS` script & env patch containing `token`.
 * Temp directory is created with mode 0700 and always deleted in `finally`.
 * @template T
 * @param {string} token
 * @param {(envPatch: Record<string, string>) => Promise<T>} fn
 * @param {{ tmpBaseDir?: string }} [opts]
 * @returns {Promise<T>}
 */
export async function withGitAskPass(token, fn, opts = {}) {
  if (!token || typeof token !== 'string') {
    throw new Error('withGitAskPass requires a non-empty token');
  }
  const baseTmp = opts.tmpBaseDir || os.tmpdir();
  const tempDir = await fs.mkdtemp(path.join(baseTmp, 'dsh-git-askpass-'));
  try {
    if (process.platform !== 'win32') {
      await fs.chmod(tempDir, 0o700).catch(() => {});
    }
    const helperPath = path.join(tempDir, 'askpass-helper.mjs');
    const helperSource = [
      'const prompt = String(process.argv[2] || "");',
      'if (/username/i.test(prompt)) {',
      '  process.stdout.write("x-access-token\\n");',
      '} else {',
      '  process.stdout.write((process.env.DSH_GIT_TOKEN || "") + "\\n");',
      '}',
      '',
    ].join('\n');
    await fs.writeFile(helperPath, helperSource, { encoding: 'utf8', mode: 0o700 });

    let wrapperPath;
    if (process.platform === 'win32') {
      wrapperPath = path.join(tempDir, 'askpass.cmd');
      const cmdBody = `@echo off\r\n"${process.execPath}" "${helperPath}" "%~1"\r\n`;
      await fs.writeFile(wrapperPath, cmdBody, 'utf8');
    } else {
      wrapperPath = path.join(tempDir, 'askpass.sh');
      const shBody = `#!/bin/sh\nexec "${process.execPath}" "${helperPath}" "$1"\n`;
      await fs.writeFile(wrapperPath, shBody, { encoding: 'utf8', mode: 0o700 });
      await fs.chmod(wrapperPath, 0o700).catch(() => {});
    }

    const envPatch = {
      GIT_ASKPASS: wrapperPath,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      DSH_GIT_TOKEN: token,
    };
    return await fn(envPatch);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
  }
}

export class GitHubAuthManager {
  /**
   * @param {{
   *   dshHome?: string,
   *   fetchImpl?: typeof globalThis.fetch,
   *   execFileImpl?: (cmd: string, args: string[], opts: any) => Promise<any>,
   *   apiBase?: string,
   *   oauthBase?: string,
   *   oauthClientId?: string,
   *   logger?: any,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.dshHome = resolveDshHome(opts.dshHome);
    this.cloudSyncDir = resolveCloudSyncDir(this.dshHome);
    this.authFilePath = path.join(this.cloudSyncDir, 'github-auth.json');
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    this.execFileImpl = opts.execFileImpl || defaultExecFile;
    this.apiBase = String(opts.apiBase || 'https://api.github.com').replace(/\/+$/, '');
    this.oauthBase = String(opts.oauthBase || 'https://github.com').replace(/\/+$/, '');
    this.oauthClientId = opts.oauthClientId || '';
    this.logger = opts.logger;
    this.record = null;
  }

  async load() {
    try {
      const raw = await fs.readFile(this.authFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.token === 'string' && parsed.token.trim()) {
        this.record = {
          token: parsed.token.trim(),
          source: parsed.source || 'pat',
          login: parsed.login || '',
          userId: parsed.userId ?? null,
          name: parsed.name || '',
          avatarUrl: parsed.avatarUrl || '',
          scopes: Array.isArray(parsed.scopes) ? parsed.scopes : [],
          updatedAt: parsed.updatedAt || new Date().toISOString(),
        };
        return this.getStatus();
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        this.logger?.warn?.(`[dsh-multi-pc] Failed to read github-auth.json: ${err?.message || err}`);
      }
    }
    this.record = null;
    return this.getStatus();
  }

  getStatus() {
    if (!this.record?.token) {
      return {
        authenticated: false,
        source: null,
        login: null,
        userId: null,
        name: null,
        avatarUrl: null,
        scopes: [],
        updatedAt: null,
      };
    }
    return {
      authenticated: true,
      source: this.record.source,
      login: this.record.login || null,
      userId: this.record.userId ?? null,
      name: this.record.name || null,
      avatarUrl: this.record.avatarUrl || null,
      scopes: [...(this.record.scopes || [])],
      updatedAt: this.record.updatedAt || null,
    };
  }

  getToken() {
    return this.record?.token || '';
  }

  async #saveRecord(record) {
    this.record = record;
    await writeFileAtomic(this.authFilePath, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
    if (process.platform !== 'win32') {
      await fs.chmod(this.authFilePath, 0o600).catch(() => {});
    }
    return this.getStatus();
  }

  async disconnect() {
    this.record = null;
    await fs.rm(this.authFilePath, { force: true }).catch(() => {});
    return this.getStatus();
  }

  async #validateTokenWithGitHub(token) {
    const clean = String(token || '').trim();
    if (!clean) {
      throw new Error('GitHub token must not be empty');
    }
    const res = await this.fetchImpl(`${this.apiBase}/user`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${clean}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'dsh-multi-pc/2.0',
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.login) {
      throw new Error(data?.message ? `GitHub auth failed (${res.status}): ${data.message}` : `GitHub auth failed (HTTP ${res.status})`);
    }
    const rawScopes = res.headers?.get?.('x-oauth-scopes') || '';
    const scopes = rawScopes
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    return {
      token: clean,
      login: data.login,
      userId: data.id ?? null,
      name: data.name || data.login,
      avatarUrl: data.avatar_url || '',
      scopes,
    };
  }

  /**
   * Probe `gh auth token` without saving credentials locally.
   */
  async detectGhCli() {
    try {
      const execRes = await this.execFileImpl('gh', ['auth', 'token'], {
        timeout: 10_000,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GH_PROMPT_DISABLED: '1',
        },
      });
      if (!execRes?.ok || !execRes.stdout?.trim()) {
        return {
          available: false,
          reason: execRes?.stderr?.trim() || execRes?.error || 'gh CLI is not logged in',
        };
      }
      const token = execRes.stdout.trim();
      const user = await this.#validateTokenWithGitHub(token);
      return {
        available: true,
        ...user,
      };
    } catch (err) {
      return {
        available: false,
        reason: err?.message || String(err),
      };
    }
  }

  async connectWithGhCli() {
    const detected = await this.detectGhCli();
    if (!detected.available) {
      throw new Error(`gh CLI authentication unavailable: ${detected.reason}`);
    }
    return await this.#saveRecord({
      token: detected.token,
      source: 'gh-cli',
      login: detected.login,
      userId: detected.userId,
      name: detected.name,
      avatarUrl: detected.avatarUrl,
      scopes: detected.scopes,
      updatedAt: new Date().toISOString(),
    });
  }

  async connectWithPat(token) {
    const validated = await this.#validateTokenWithGitHub(token);
    return await this.#saveRecord({
      token: validated.token,
      source: 'pat',
      login: validated.login,
      userId: validated.userId,
      name: validated.name,
      avatarUrl: validated.avatarUrl,
      scopes: validated.scopes,
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * Initiate GitHub OAuth Device Flow.
   * @param {{ clientId?: string, scope?: string }} [opts]
   */
  async startDeviceFlow(opts = {}) {
    const clientId = String(opts.clientId || this.oauthClientId || process.env.DSH_GITHUB_CLIENT_ID || '').trim();
    if (!clientId) {
      throw new Error(
        'GitHub OAuth Client ID is not configured. Provide a clientId (or set DSH_GITHUB_CLIENT_ID), or sign in via `gh` CLI or Personal Access Token.',
      );
    }
    const scope = String(opts.scope || 'repo').trim();
    const res = await this.fetchImpl(`${this.oauthBase}/login/device/code`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'dsh-multi-pc/2.0',
      },
      body: JSON.stringify({ client_id: clientId, scope }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.device_code || !data?.user_code) {
      throw new Error(data?.error_description || data?.error || `Failed to start GitHub Device Flow (HTTP ${res.status})`);
    }
    return {
      clientId,
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUri: data.verification_uri || 'https://github.com/login/device',
      expiresIn: Number(data.expires_in) || 900,
      interval: Number(data.interval) || 5,
    };
  }

  /**
   * Poll GitHub OAuth Device Flow once.
   * @param {{ deviceCode: string, clientId?: string }} opts
   */
  async pollDeviceFlowOnce({ deviceCode, clientId }) {
    const resolvedClientId = String(clientId || this.oauthClientId || process.env.DSH_GITHUB_CLIENT_ID || '').trim();
    if (!resolvedClientId) {
      throw new Error('GitHub OAuth Client ID is required to poll device flow');
    }
    if (!deviceCode) {
      throw new Error('deviceCode is required');
    }
    const res = await this.fetchImpl(`${this.oauthBase}/login/oauth/access_token`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'dsh-multi-pc/2.0',
      },
      body: JSON.stringify({
        client_id: resolvedClientId,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok && !data?.error) {
      throw new Error(`Device flow poll failed (HTTP ${res.status})`);
    }
    if (data?.access_token) {
      const validated = await this.#validateTokenWithGitHub(data.access_token);
      const scopes = data.scope
        ? String(data.scope).split(/[,\s]+/).map(s => s.trim()).filter(Boolean)
        : validated.scopes;
      const auth = await this.#saveRecord({
        token: validated.token,
        source: 'device-flow',
        login: validated.login,
        userId: validated.userId,
        name: validated.name,
        avatarUrl: validated.avatarUrl,
        scopes,
        updatedAt: new Date().toISOString(),
      });
      return { status: 'authorized', auth };
    }
    if (data?.error === 'authorization_pending') {
      return { status: 'pending', interval: Number(data.interval) || 5 };
    }
    if (data?.error === 'slow_down') {
      return { status: 'slow_down', interval: (Number(data.interval) || 5) + 5 };
    }
    if (data?.error === 'expired_token' || data?.error === 'access_denied') {
      return {
        status: data.error,
        error: data.error_description || data.error,
      };
    }
    throw new Error(data?.error_description || data?.error || 'Unexpected response during GitHub device flow');
  }

  /**
   * Execute `fn(envPatch)` with an ephemeral GIT_ASKPASS helper bound to the current token.
   * @template T
   * @param {(envPatch: Record<string, string>) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async withAskPass(fn) {
    const token = this.getToken();
    if (!token) {
      throw new Error('GitHub authentication required before running Git remote operation');
    }
    return await withGitAskPass(token, fn);
  }
}
