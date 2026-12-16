import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { promises as fs } from 'node:fs';
import { apply } from '../lib/index.js';

function createMockCordisContext(extraServices = {}) {
  const services = new Map();
  const disposers = [];
  const registeredTools = [];
  const registeredPrompts = [];
  const registeredSkills = [];
  const webRoutes = [];
  const eventListeners = new Map();

  services.set('tools', {
    register(def) {
      assert.equal(typeof def.name, 'string');
      assert.equal(typeof def.execute, 'function');
      assert.equal(typeof def.output?.render, 'function');
      assert.ok(def.output?.schema);
      registeredTools.push(def);
      return () => {
        const idx = registeredTools.indexOf(def);
        if (idx >= 0) registeredTools.splice(idx, 1);
      };
    },
  });
  services.set('systemPrompt', {
    section(sec) {
      registeredPrompts.push(sec);
      return () => {};
    },
  });
  services.set('skills', {
    register(sk) {
      registeredSkills.push(sk);
      return () => {};
    },
  });
  services.set('webServer', {
    register(route) {
      webRoutes.push(route);
      return () => {};
    },
  });
  for (const [k, v] of Object.entries(extraServices)) {
    services.set(k, v);
  }

  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
    },
    on(evtName, fn) {
      if (!eventListeners.has(evtName)) eventListeners.set(evtName, []);
      eventListeners.get(evtName).push(fn);
      return () => {
        const list = eventListeners.get(evtName) || [];
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    async emitEvent(evtName, payload) {
      for (const fn of (eventListeners.get(evtName) || [])) {
        await fn(payload);
      }
    },
    inject(names, cb) {
      const child = {
        ...ctx,
        ...Object.fromEntries(names.map(n => [n, services.get(n)])),
      };
      cb(child);
    },
    async disposeAll() {
      for (const d of disposers.reverse()) await d();
    },
    registeredTools,
    registeredPrompts,
    registeredSkills,
    webRoutes,
  };
  return ctx;
}

describe('DSH Host Plugin & Client Module Integration', () => {
  it('registers 5 cloud_* tools by default, dynamically exposes 12 peer_* tools on Legacy P2P, and enforces loopback HTTP API', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-host-'));
    const ctx = createMockCordisContext();
    let server;

    try {
      apply(ctx, { dshHome: tmp, listenPort: 0, lanDiscovery: false });
      await new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          if (ctx.webRoutes.length > 0 && ctx.registeredTools.length === 5) {
            clearInterval(t);
            resolve();
          } else if (Date.now() - start > 5000) {
            clearInterval(t);
            reject(new Error('Plugin failed to initialize mock host registrations'));
          }
        }, 25);
      });

      assert.equal(ctx.registeredTools.length, 5);
      assert.ok(ctx.registeredTools.some(t => t.name === 'cloud_sync_status'));
      assert.ok(ctx.registeredTools.some(t => t.name === 'cloud_preflight_check'));
      assert.equal(ctx.registeredPrompts.length, 1);
      assert.equal(ctx.registeredSkills.length, 1);
      assert.equal(ctx.registeredSkills[0].name, 'multi-pc-remote');

      // Mount mock webServer HTTP listener to test LocalApiServer routes
      const route = ctx.webRoutes[0];
      assert.equal(route.kind, 'prefix');
      assert.equal(route.path, '/dsh-multi-pc');

      server = http.createServer((req, res) => {
        if ((req.url || '').startsWith(route.path)) {
          route.handler(req, res);
        } else {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();

      // GET /dsh-multi-pc/status
      const statusRes = await fetch(`http://127.0.0.1:${port}/dsh-multi-pc/status`);
      assert.equal(statusRes.status, 200);
      const statusJson = await statusRes.json();
      assert.ok(statusJson.localDevice.deviceId);
      assert.equal(statusJson.cloud.enabled, false);
      assert.equal(statusJson.cloud.legacyP2pEnabled, false);

      // Cloud Sync & Bootstrap HTTP routes
      const cloudStatusRes = await fetch(`http://127.0.0.1:${port}/dsh-multi-pc/cloud/status`);
      assert.equal(cloudStatusRes.status, 200);

      const vaultSetupRes = await fetch(`http://127.0.0.1:${port}/dsh-multi-pc/cloud/vault/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(vaultSetupRes.status, 200);
      const vaultSetupJson = await vaultSetupRes.json();
      assert.match(vaultSetupJson.recoveryKey, /^DSH1-/);
      assert.equal(vaultSetupJson.vault.unlocked, true);

      const preflightRes = await fetch(`http://127.0.0.1:${port}/dsh-multi-pc/bootstrap/preflight`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ toolchain: { runtimes: { node: '22.0.0' }, systemTools: [{ id: 'docker' }] } }),
      });
      assert.equal(preflightRes.status, 200);
      const preflightJson = await preflightRes.json();
      assert.ok(Array.isArray(preflightJson.preflight.items));

      // Exercise cloud_sync_status tool
      const cloudStatusTool = ctx.registeredTools.find(t => t.name === 'cloud_sync_status');
      const cloudToolOut = await cloudStatusTool.execute({}, {});
      assert.equal(cloudToolOut.vault.unlocked, true);

      // Cross-site request must be blocked with 403
      const blockedRes = await fetch(`http://127.0.0.1:${port}/dsh-multi-pc/status`, {
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(blockedRes.status, 403);

      // Raw HTTP header tests: Electron dsh-app://app allowed, evil origin & non-loopback host rejected
      const rawReq = (method, reqPath, headers, bodyStr = '') => new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        r.on('error', reject);
        if (bodyStr) r.write(bodyStr);
        r.end();
      });

      const dshAppRes = await rawReq('POST', '/dsh-multi-pc/invite', {
        host: `127.0.0.1:${port}`,
        origin: 'dsh-app://app',
        'content-type': 'application/json',
      }, '{}');
      assert.equal(dshAppRes.status, 200);

      const evilOriginRes = await rawReq('POST', '/dsh-multi-pc/invite', {
        host: `127.0.0.1:${port}`,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      }, '{}');
      assert.equal(evilOriginRes.status, 403);

      const evilHostRes = await rawReq('GET', '/dsh-multi-pc/status', {
        host: 'evil.example:1234',
      });
      assert.equal(evilHostRes.status, 403);

      // POST /dsh-multi-pc/active-remote updates systemPrompt section!
      await fetch(`http://127.0.0.1:${port}/dsh-multi-pc/active-remote`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          peerId: 'peer-123',
          peerName: 'Work-MacBook',
          projectId: 'proj-99',
          projectName: 'my-remote-app',
          remotePath: '/Users/dev/my-remote-app',
        }),
      });
      const promptText = ctx.registeredPrompts[0].text();
      assert.match(promptText, /Work-MacBook/);
      assert.match(promptText, /my-remote-app/);

      // Binding an active remote dynamically exposes all 12 Legacy P2P tools (5 + 12 = 17)
      assert.equal(ctx.registeredTools.length, 17);
      const listDevicesTool = ctx.registeredTools.find(t => t.name === 'peer_list_devices');
      const devOut = await listDevicesTool.execute({}, {});
      assert.equal(devOut.activeRemote.projectName, 'my-remote-app');

      // Enabling Legacy P2P explicitly keeps all 17 tools active
      await fetch(`http://127.0.0.1:${port}/dsh-multi-pc/cloud/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ legacyP2pEnabled: true }),
      });
      assert.equal(ctx.registeredTools.length, 17);
    } finally {
      if (server) {
        await new Promise(resolve => server.close(resolve));
      }
      await ctx.disposeAll();
      await new Promise(r => setTimeout(r, 80));
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('loads lib/client.js via __ModuleLoader__ and registers all DSH UI slots', async () => {
    const code = await fs.readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loadedEntry = null;
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(entry) {
            loadedEntry = entry;
          },
        },
      },
      fetch: async () => ({ ok: true, json: async () => ({}) }),
      EventSource: class {},
      setInterval,
      clearInterval,
      console,
    };
    vm.runInNewContext(code, sandbox);
    assert.ok(loadedEntry);
    assert.equal(loadedEntry.id, 'dsh-multi-pc');

    const fakeReact = {
      createElement: () => null,
      Fragment: Symbol('Fragment'),
      useState: v => [v, () => {}],
      useEffect: () => {},
      useCallback: fn => fn,
      useMemo: fn => fn(),
      useRef: v => ({ current: v }),
    };
    const pluginDef = loadedEntry.factory(() => fakeReact);
    assert.deepEqual(Array.from(pluginDef.inject), ['slots', 'layout', 'locale']);

    const registeredSlots = [];
    const mockClientCtx = {
      locale: {
        register: () => () => {},
        bind: () => key => key,
      },
      effect: () => {},
      layout: { selectPanel: () => {} },
      slots: {
        inject(_slotName, fn) { fn(); },
        register(spec, comp) {
          registeredSlots.push({ spec, comp });
          return () => {};
        },
      },
    };
    pluginDef.apply(mockClientCtx);
    const names = registeredSlots.map(s => `${s.spec.name}:${s.spec.key || s.spec.id}`);
    assert.ok(names.includes('main:dsh-multi-pc'));
    assert.ok(names.includes('sidebar.panellist:dsh-multi-pc'));
    assert.ok(names.includes('sidebar.panellist.trailing:dsh-multi-pc'));
    assert.ok(names.includes('settings.section:dsh-multi-pc'));
    assert.ok(names.includes('plugins.bundle.config:dsh-multi-pc'));
  });

  it('recovers missing working directories on agent/created and resolves per-session remote proxy context', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-wd-guard-'));
    const existingLocalDir = path.join(tmp, 'existing-project');
    const defaultDir = path.join(tmp, 'default-workspace');
    await fs.mkdir(existingLocalDir, { recursive: true });
    await fs.mkdir(defaultDir, { recursive: true });

    const missingRemoteDir = process.platform === 'win32'
      ? '/Users/remote/missing-repo'
      : 'Z:\\Missing\\Repo';

    const workspacesMap = new Map();
    const projcacheMap = new Map();
    const sessionCwd = new Map();
    const setCalls = [];

    const sessMissing = { id: 'sess-missing', header: { id: 'sess-missing', cwd: missingRemoteDir } };
    const sessOk = { id: 'sess-ok', header: { id: 'sess-ok', cwd: existingLocalDir } };
    const sessProxy = { id: 'sess-proxy', header: { id: 'sess-proxy', cwd: '' } };
    const sessionsById = new Map([
      ['sess-missing', sessMissing],
      ['sess-ok', sessOk],
      ['sess-proxy', sessProxy],
    ]);

    const mockServices = {
      workspaceRegistry: {
        list: () => Array.from(workspacesMap.values()),
        get: id => workspacesMap.get(id),
        async create(dirPath, title) {
          const real = await fs.realpath(dirPath);
          const existing = Array.from(workspacesMap.values()).find(w => w.path === real);
          if (existing) return existing;
          const ws = {
            id: `ws-${workspacesMap.size + 1}`,
            path: real,
            title: title || path.basename(real),
            sessionIds: [],
            async setTitle(next) { this.title = next; },
            async attachSession(sid) { if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid); },
          };
          workspacesMap.set(ws.id, ws);
          return ws;
        },
      },
      storageDomain: {
        get(name) {
          if (name === 'session_projcache') {
            return {
              table: () => ({
                get: k => projcacheMap.get(k),
                async put(k, v) { projcacheMap.set(k, v); },
              }),
            };
          }
          return undefined;
        },
      },
      sessions: {
        get: id => sessionsById.get(id),
      },
      workingDirectory: {
        defaultDirectory: defaultDir,
        get: s => sessionCwd.get(s.id) ?? s.header?.cwd,
        async set(agent, nextDir) {
          setCalls.push({ id: agent.id, dir: nextDir });
          sessionCwd.set(agent.id, nextDir);
        },
      },
    };

    const ctx = createMockCordisContext(mockServices);
    try {
      apply(ctx, { dshHome: tmp, listenPort: 0, lanDiscovery: false, legacyP2pEnabled: true });
      await new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          if (ctx.webRoutes.length > 0 && ctx.registeredTools.length === 17) {
            clearInterval(t);
            resolve();
          } else if (Date.now() - start > 5000) {
            clearInterval(t);
            reject(new Error('Plugin failed to initialize'));
          }
        }, 25);
      });

      // Wait briefly for host injections/startup timer
      await new Promise(r => setTimeout(r, 200));

      // 1. Healthy local session should NOT trigger workingDirectory.set
      await ctx.emitEvent('agent/created', { agent: { id: 'sess-ok' }, source: 'resume' });
      assert.equal(setCalls.length, 0);

      // 2. Synced session with missing directory gets moved to an existing local proxy dir
      await ctx.emitEvent('agent/created', { agent: { id: 'sess-missing' }, source: 'resume' });
      assert.equal(setCalls.length, 1);
      assert.equal(setCalls[0].id, 'sess-missing');
      assert.equal((await fs.stat(setCalls[0].dir)).isDirectory(), true);

      // 3. Per-session remote proxy context works without global activeRemote
      const statePath = path.join(tmp, 'multi-pc', 'state.json');
      const stateJson = JSON.parse(await fs.readFile(statePath, 'utf8'));
      const rawProxyPath = path.join(tmp, 'multi-pc', 'remote-workspaces', 'peer-remote-1', 'ws-r', 'AppRepo');
      await fs.mkdir(rawProxyPath, { recursive: true });
      const proxyPath = await fs.realpath(rawProxyPath);
      stateJson.remoteWorkspaces = [
        ...(stateJson.remoteWorkspaces || []),
        {
          localPath: proxyPath,
          localWorkspaceId: 'ws-proxy-1',
          peerId: 'peer-remote-1',
          peerName: 'Office-Mac',
          remoteWorkspaceId: 'ws-r',
          remoteProjectId: 'proj-apprepo',
          remotePath: '/Users/dev/AppRepo',
          title: 'AppRepo',
          displayTitle: 'AppRepo (Office-Mac)',
          isStub: true,
        },
      ];
      stateJson.activeRemote = null;
      await fs.writeFile(statePath, JSON.stringify(stateJson, null, 2));

      // Reload state via a POST /settings call or direct runtime test; use a fresh runtime via createMultiPcRuntime to test clean reload
      const { createMultiPcRuntime } = await import('../lib/index.js');
      const rt2 = await createMultiPcRuntime({ dshHome: tmp, listenPort: 0, lanDiscovery: false });
      try {
        sessionCwd.set('sess-proxy', proxyPath);
        rt2.attachHostServices(mockServices);

        const promptText = rt2.agentTools.renderPromptSection({ session: sessProxy });
        assert.match(promptText, /SESSION REMOTE WORKSPACE PROXY/);
        assert.match(promptText, /Office-Mac/);
        assert.match(promptText, /\/Users\/dev\/AppRepo/);

        const tools = rt2.agentTools.buildToolDefinitions();
        const listDevices = tools.find(t => t.name === 'peer_list_devices');
        const out = await listDevices.execute({}, { agent: { id: 'sess-proxy' } });
        assert.equal(out.activeRemote, null);
        assert.equal(out.sessionRemoteWorkspace.peerId, 'peer-remote-1');
        assert.equal(out.sessionRemoteWorkspace.projectId, 'proj-apprepo');
      } finally {
        await rt2.dispose();
      }
    } finally {
      await ctx.disposeAll();
      await new Promise(r => setTimeout(r, 80));
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
