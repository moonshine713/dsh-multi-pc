import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { GitHubApiClient, encodeGitRefBranch } from '../lib/github-api.js';
import { GitHubAuthManager, withGitAskPass } from '../lib/github-auth.js';

function mockResponse(status, body, headersObj = {}) {
  const hdrs = new Map(Object.entries(headersObj).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const text = body === null || body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get(name) {
        return hdrs.get(String(name).toLowerCase()) ?? null;
      },
    },
    async text() {
      return text;
    },
    async json() {
      return text ? JSON.parse(text) : {};
    },
  };
}

describe('GitHubApiClient & GitHubAuthManager', () => {
  it('encodes branch segments cleanly while preserving slashes', () => {
    assert.equal(encodeGitRefBranch('ws/abc-123'), 'ws/abc-123');
    assert.equal(encodeGitRefBranch('ws/a b/c'), 'ws/a%20b/c');
  });

  it('enforces private-only repos, caches ETags (304), lists branches, and tracks rate-limit backoff', async () => {
    const requests = [];
    let pollCalls = 0;

    const fakeFetch = async (url, init = {}) => {
      requests.push({ url, method: init.method || 'GET', headers: init.headers || {}, body: init.body });

      if (url.endsWith('/user')) {
        return mockResponse(200, { login: 'octocat', id: 42, name: 'Octo', avatar_url: 'https://a/b' }, {
          'x-oauth-scopes': 'repo, read:user',
          'x-ratelimit-limit': '5000',
          'x-ratelimit-remaining': '4999',
        });
      }

      if (url.endsWith('/repos/octocat/public-existing')) {
        return mockResponse(200, { id: 1, name: 'public-existing', private: false });
      }

      if (url.endsWith('/repos/octocat/dsh-sync-state') && init.method === 'GET') {
        return mockResponse(404, { message: 'Not Found' });
      }

      if (url.endsWith('/user/repos') && init.method === 'POST') {
        const parsed = JSON.parse(init.body);
        return mockResponse(201, { id: 100, name: parsed.name, private: true, clone_url: `https://github.com/octocat/${parsed.name}.git` });
      }

      if (url.endsWith('/repos/octocat/dsh-sync-projects') && init.method === 'GET') {
        return mockResponse(200, { id: 101, name: 'dsh-sync-projects', private: true });
      }

      if (url.includes('/git/ref/heads/main')) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return mockResponse(200, { object: { sha: 'sha-111' } }, {
            etag: '"etag-1"',
            'x-ratelimit-remaining': '4998',
          });
        }
        if (init.headers['If-None-Match'] === '"etag-1"' && pollCalls === 2) {
          return mockResponse(304, null, { etag: '"etag-1"', 'x-ratelimit-remaining': '4998' });
        }
        return mockResponse(200, { object: { sha: 'sha-222' } }, { etag: '"etag-2"' });
      }

      if (url.includes('/git/matching-refs/heads/ws/')) {
        return mockResponse(200, [
          { ref: 'refs/heads/ws/ws-1', object: { sha: 'sha-ws1' } },
          { ref: 'refs/heads/ws/ws-2', object: { sha: 'sha-ws2' } },
        ], { etag: '"etag-ws"' });
      }

      if (url.endsWith('/rate-limit-test')) {
        return mockResponse(429, { message: 'API rate limit exceeded' }, {
          'retry-after': '15',
          'x-ratelimit-remaining': '0',
        });
      }

      return mockResponse(404, { message: 'Not Found' });
    };

    const api = new GitHubApiClient({
      getToken: () => 'ghp_testtoken123456',
      fetchImpl: fakeFetch,
    });

    const user = await api.getAuthenticatedUser();
    assert.equal(user.login, 'octocat');
    assert.deepEqual(user.scopes, ['repo', 'read:user']);

    await assert.rejects(
      () => api.ensurePrivateRepo('octocat', 'public-existing'),
      /PUBLIC/i,
    );

    const ensured = await api.ensureSyncRepos('octocat');
    assert.equal(ensured.stateRepo.created, true);
    assert.equal(ensured.stateRepo.repo.private, true);
    assert.equal(ensured.projectsRepo.created, false);

    // Poll ref: 200 -> 304 -> 200
    const p1 = await api.pollBranchRef('octocat', 'dsh-sync-state', 'main');
    assert.equal(p1.status, 200);
    assert.equal(p1.modified, true);
    assert.equal(p1.sha, 'sha-111');

    const p2 = await api.pollBranchRef('octocat', 'dsh-sync-state', 'main');
    assert.equal(p2.status, 304);
    assert.equal(p2.notModified, true);
    assert.equal(p2.modified, false);
    assert.equal(p2.sha, 'sha-111');

    const p3 = await api.pollBranchRef('octocat', 'dsh-sync-state', 'main');
    assert.equal(p3.status, 200);
    assert.equal(p3.modified, true);
    assert.equal(p3.prevSha, 'sha-111');
    assert.equal(p3.sha, 'sha-222');

    // Workspace branches
    const branchesRes = await api.listWorkspaceBranches('octocat', 'dsh-sync-projects');
    assert.equal(branchesRes.branches.length, 2);
    assert.equal(branchesRes.branches[0].workspaceId, 'ws-1');

    // Rate-limit backoff tracking
    await assert.rejects(() => api.request('GET', '/rate-limit-test'), /429/);
    assert.equal(api.getRateLimitState().inBackoff, true);
    await assert.rejects(() => api.getAuthenticatedUser(), /backoff/i);
  });

  it('supports gh CLI detection, OAuth device flow, PAT persistence, and cleans up ephemeral GIT_ASKPASS', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-gh-auth-'));
    try {
      let pollCount = 0;
      const fakeFetch = async (url, init = {}) => {
        if (url.endsWith('/login/device/code')) {
          return mockResponse(200, {
            device_code: 'dev-code-1',
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 5,
          });
        }
        if (url.endsWith('/login/oauth/access_token')) {
          pollCount += 1;
          if (pollCount === 1) {
            return mockResponse(200, { error: 'authorization_pending' });
          }
          return mockResponse(200, { access_token: 'gho_device_token_xyz', scope: 'repo' });
        }
        if (url.endsWith('/user')) {
          const auth = init.headers?.Authorization || '';
          if (auth.includes('gho_device_token_xyz') || auth.includes('ghp_pat_123') || auth.includes('gho_cli_999')) {
            return mockResponse(200, { login: 'devuser', id: 77, name: 'Dev User' }, { 'x-oauth-scopes': 'repo' });
          }
          return mockResponse(401, { message: 'Bad credentials' });
        }
        return mockResponse(404, {});
      };

      const authMgr = new GitHubAuthManager({
        dshHome: tmp,
        fetchImpl: fakeFetch,
        execFileImpl: async () => ({ ok: true, stdout: 'gho_cli_999\n', stderr: '' }),
      });

      const ghProbe = await authMgr.detectGhCli();
      assert.equal(ghProbe.available, true);
      assert.equal(ghProbe.login, 'devuser');
      assert.equal(authMgr.getStatus().authenticated, false);

      // Device flow
      const started = await authMgr.startDeviceFlow({ clientId: 'client-id-123' });
      assert.equal(started.userCode, 'ABCD-1234');
      const p1 = await authMgr.pollDeviceFlowOnce({ deviceCode: started.deviceCode, clientId: started.clientId });
      assert.equal(p1.status, 'pending');
      const p2 = await authMgr.pollDeviceFlowOnce({ deviceCode: started.deviceCode, clientId: started.clientId });
      assert.equal(p2.status, 'authorized');
      assert.equal(p2.auth.source, 'device-flow');
      assert.equal(p2.auth.login, 'devuser');
      assert.equal(p2.auth.token, undefined);

      // Reload & PAT connect
      const authReload = new GitHubAuthManager({ dshHome: tmp, fetchImpl: fakeFetch });
      const loadedStatus = await authReload.load();
      assert.equal(loadedStatus.authenticated, true);
      assert.equal(loadedStatus.login, 'devuser');

      await authReload.connectWithPat('ghp_pat_123');
      assert.equal(authReload.getStatus().source, 'pat');

      // Ephemeral GIT_ASKPASS creates script during callback and cleans up afterwards
      let capturedAskPass = '';
      await authReload.withAskPass(async (envPatch) => {
        capturedAskPass = envPatch.GIT_ASKPASS;
        assert.equal(envPatch.GIT_TERMINAL_PROMPT, '0');
        assert.equal(envPatch.DSH_GIT_TOKEN, 'ghp_pat_123');
        const st = await fs.stat(capturedAskPass);
        assert.equal(st.isFile(), true);
      });
      await assert.rejects(() => fs.stat(path.dirname(capturedAskPass)));

      // Direct withGitAskPass cleanup on thrown error
      let errAskPass = '';
      await assert.rejects(() => withGitAskPass('tok-abc', async (envPatch) => {
        errAskPass = envPatch.GIT_ASKPASS;
        throw new Error('boom');
      }), /boom/);
      await assert.rejects(() => fs.stat(path.dirname(errAskPass)));

      await authReload.disconnect();
      assert.equal(authReload.getStatus().authenticated, false);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
