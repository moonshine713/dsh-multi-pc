/**
 * GitHub REST API client for DSH Cloud Sync.
 *
 * Uses Node's built-in `fetch` with:
 * - Private-only repository creation & enforcement (refuses public sync repos)
 * - Conditional ETag (`If-None-Match` -> `304 Not Modified`) ref polling (zero quota burn)
 * - Rate-limit header inspection and exponential/header-driven backoff
 */

/**
 * Encode a Git branch path segment-by-segment so slashes like `ws/<id>` remain intact.
 * @param {string} branch
 * @returns {string}
 */
export function encodeGitRefBranch(branch) {
  return String(branch || '')
    .split('/')
    .map(seg => encodeURIComponent(seg))
    .join('/');
}

export class GitHubApiClient {
  /**
   * @param {{
   *   getToken: () => (string | Promise<string>),
   *   fetchImpl?: typeof globalThis.fetch,
   *   apiBase?: string,
   *   logger?: any,
   * }} opts
   */
  constructor(opts) {
    if (typeof opts?.getToken !== 'function') {
      throw new Error('GitHubApiClient requires a getToken function');
    }
    this.getToken = opts.getToken;
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    this.apiBase = String(opts.apiBase || 'https://api.github.com').replace(/\/+$/, '');
    this.logger = opts.logger;
    this.refCache = new Map(); // key -> { etag, sha, branches }
    this.rateLimit = {
      limit: null,
      remaining: null,
      resetAt: null,
      retryAfterSec: null,
      backoffUntilMs: 0,
      lastStatus: null,
      lastUpdatedAt: null,
    };
  }

  getRateLimitState() {
    return {
      ...this.rateLimit,
      inBackoff: Date.now() < (this.rateLimit.backoffUntilMs || 0),
    };
  }

  clearCache() {
    this.refCache.clear();
  }

  #updateRateLimit(res) {
    const getHeader = name => res.headers?.get?.(name) ?? null;
    const limitRaw = getHeader('x-ratelimit-limit');
    const remainingRaw = getHeader('x-ratelimit-remaining');
    const resetRaw = getHeader('x-ratelimit-reset');
    const retryAfterRaw = getHeader('retry-after');

    const limit = limitRaw !== null && limitRaw !== '' ? Number(limitRaw) : this.rateLimit.limit;
    const remaining = remainingRaw !== null && remainingRaw !== '' ? Number(remainingRaw) : this.rateLimit.remaining;
    const resetEpochSec = resetRaw !== null && resetRaw !== '' ? Number(resetRaw) : null;
    const retryAfterSec = retryAfterRaw !== null && retryAfterRaw !== '' ? Number(retryAfterRaw) : null;

    let backoffUntilMs = this.rateLimit.backoffUntilMs || 0;
    if (Date.now() >= backoffUntilMs) {
      backoffUntilMs = 0;
    }

    const isRateLimited = res.status === 429
      || (res.status === 403 && (remaining === 0 || retryAfterSec !== null));

    if (isRateLimited) {
      if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
        backoffUntilMs = Date.now() + retryAfterSec * 1000;
      } else if (Number.isFinite(resetEpochSec) && resetEpochSec > 0) {
        backoffUntilMs = Math.max(Date.now() + 5000, resetEpochSec * 1000);
      } else {
        backoffUntilMs = Date.now() + 60_000;
      }
    }

    this.rateLimit = {
      limit: Number.isFinite(limit) ? limit : null,
      remaining: Number.isFinite(remaining) ? remaining : null,
      resetAt: Number.isFinite(resetEpochSec) ? new Date(resetEpochSec * 1000).toISOString() : this.rateLimit.resetAt,
      retryAfterSec: Number.isFinite(retryAfterSec) ? retryAfterSec : null,
      backoffUntilMs,
      lastStatus: res.status,
      lastUpdatedAt: new Date().toISOString(),
    };
  }

  async request(method, endpointPath, opts = {}) {
    if (Date.now() < (this.rateLimit.backoffUntilMs || 0)) {
      const waitSec = Math.ceil((this.rateLimit.backoffUntilMs - Date.now()) / 1000);
      const err = new Error(`GitHub API rate-limit backoff active; retry after ${waitSec}s`);
      err.status = 429;
      err.retryAfterSec = waitSec;
      throw err;
    }

    const token = String(await this.getToken() || '').trim();
    if (!token) {
      throw new Error('GitHub authentication required');
    }

    const url = endpointPath.startsWith('http')
      ? endpointPath
      : `${this.apiBase}${endpointPath.startsWith('/') ? '' : '/'}${endpointPath}`;

    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'dsh-multi-pc/2.0',
      ...(opts.headers || {}),
    };
    if (opts.etag) {
      headers['If-None-Match'] = opts.etag;
    }
    let bodyStr;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyStr = JSON.stringify(opts.body);
    }

    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: bodyStr,
    });
    this.#updateRateLimit(res);

    const etag = res.headers?.get?.('etag') || null;
    if (res.status === 304) {
      return { status: 304, ok: false, data: null, etag, headers: res.headers };
    }

    let data = null;
    if (res.status !== 204) {
      const text = await res.text().catch(() => '');
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { raw: text };
        }
      }
    }

    const allowedStatuses = Array.isArray(opts.allowStatuses) ? opts.allowStatuses : [];
    if (!res.ok && !allowedStatuses.includes(res.status)) {
      const msg = data?.message
        ? `GitHub API ${method} ${endpointPath} failed (${res.status}): ${data.message}`
        : `GitHub API ${method} ${endpointPath} failed (HTTP ${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      throw err;
    }

    return { status: res.status, ok: res.ok, data, etag, headers: res.headers };
  }

  async getAuthenticatedUser() {
    const res = await this.request('GET', '/user');
    const rawScopes = res.headers?.get?.('x-oauth-scopes') || '';
    return {
      login: res.data?.login || '',
      id: res.data?.id ?? null,
      name: res.data?.name || res.data?.login || '',
      avatarUrl: res.data?.avatar_url || '',
      scopes: rawScopes.split(',').map(s => s.trim()).filter(Boolean),
    };
  }

  async getRepo(owner, repo) {
    const res = await this.request(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      { allowStatuses: [404] },
    );
    if (res.status === 404) return null;
    return res.data;
  }

  /**
   * Ensure a private GitHub repository exists under `owner`.
   * Rejects with a security error if an existing repository with the same name is public.
   * @param {string} owner
   * @param {string} repoName
   * @param {{ description?: string, autoInit?: boolean }} [opts]
   */
  async ensurePrivateRepo(owner, repoName, opts = {}) {
    const existing = await this.getRepo(owner, repoName);
    if (existing) {
      if (existing.private !== true) {
        throw new Error(
          `Security error: repository "${owner}/${repoName}" already exists and is PUBLIC. Refusing to store DSH sync data in a public repository.`,
        );
      }
      return { created: false, repo: existing };
    }

    const res = await this.request('POST', '/user/repos', {
      body: {
        name: repoName,
        private: true,
        auto_init: Boolean(opts.autoInit),
        description: opts.description || 'DSH Cloud Sync private storage repository',
      },
    });
    if (res.data && res.data.private === false) {
      throw new Error(`Security error: created repository "${owner}/${repoName}" is not private`);
    }
    return { created: true, repo: res.data };
  }

  async ensureSyncRepos(owner, opts = {}) {
    const stateRepoName = opts.stateRepoName || 'dsh-sync-state';
    const projectsRepoName = opts.projectsRepoName || 'dsh-sync-projects';
    const stateRepo = await this.ensurePrivateRepo(owner, stateRepoName, {
      description: 'DSH Cloud Sync private client state, sessions, settings & encrypted vault',
      autoInit: false,
    });
    const projectsRepo = await this.ensurePrivateRepo(owner, projectsRepoName, {
      description: 'DSH Cloud Sync private workspace deltas & snapshots',
      autoInit: false,
    });
    return { stateRepo, projectsRepo };
  }

  /**
   * Poll a single branch ref using ETag `If-None-Match` caching.
   * 304 Not Modified returns `{ modified: false, notModified: true }` with zero GitHub rate-limit usage.
   * @param {string} owner
   * @param {string} repo
   * @param {string} branch
   * @param {{ etag?: string }} [opts]
   */
  async pollBranchRef(owner, repo, branch, opts = {}) {
    const cacheKey = `ref:${owner}/${repo}#${branch}`;
    const cached = this.refCache.get(cacheKey) || null;
    const reqEtag = opts.etag !== undefined ? opts.etag : cached?.etag;

    const res = await this.request(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeGitRefBranch(branch)}`,
      {
        etag: reqEtag || undefined,
        allowStatuses: [404, 409],
      },
    );

    if (res.status === 304) {
      return {
        status: 304,
        modified: false,
        notModified: true,
        missing: false,
        sha: cached?.sha || null,
        prevSha: cached?.sha || null,
        etag: res.etag || cached?.etag || null,
        rateLimit: this.getRateLimitState(),
      };
    }

    if (res.status === 404 || res.status === 409) {
      return {
        status: res.status,
        modified: false,
        notModified: false,
        missing: true,
        sha: null,
        prevSha: cached?.sha || null,
        etag: null,
        rateLimit: this.getRateLimitState(),
      };
    }

    const sha = res.data?.object?.sha || null;
    const prevSha = cached?.sha || null;
    const modified = sha !== prevSha;
    const nextEtag = res.etag || null;
    this.refCache.set(cacheKey, { etag: nextEtag, sha });

    return {
      status: res.status,
      modified,
      notModified: false,
      missing: false,
      sha,
      prevSha,
      etag: nextEtag,
      rateLimit: this.getRateLimitState(),
    };
  }

  /**
   * List workspace branches (`ws/<workspaceId>`) using ETag caching.
   * @param {string} owner
   * @param {string} repo
   * @param {string} [prefix]
   */
  async listWorkspaceBranches(owner, repo, prefix = 'ws/') {
    const cacheKey = `matching:${owner}/${repo}#${prefix}`;
    const cached = this.refCache.get(cacheKey) || null;

    const res = await this.request(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/matching-refs/heads/${encodeGitRefBranch(prefix)}`,
      {
        etag: cached?.etag || undefined,
        allowStatuses: [404, 409],
      },
    );

    if (res.status === 304) {
      return {
        status: 304,
        notModified: true,
        branches: cached?.branches || [],
        etag: res.etag || cached?.etag || null,
        rateLimit: this.getRateLimitState(),
      };
    }

    if (res.status === 404 || res.status === 409) {
      return {
        status: res.status,
        notModified: false,
        branches: [],
        etag: null,
        rateLimit: this.getRateLimitState(),
      };
    }

    const arr = Array.isArray(res.data) ? res.data : [];
    const branches = arr
      .map((item) => {
        const ref = String(item?.ref || '');
        const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
        const workspaceId = branch.startsWith(prefix) ? branch.slice(prefix.length) : branch;
        return {
          ref,
          branch,
          workspaceId,
          sha: item?.object?.sha || null,
        };
      })
      .filter(b => Boolean(b.branch));

    const nextEtag = res.etag || null;
    this.refCache.set(cacheKey, { etag: nextEtag, branches });

    return {
      status: res.status,
      notModified: false,
      branches,
      etag: nextEtag,
      rateLimit: this.getRateLimitState(),
    };
  }
}
