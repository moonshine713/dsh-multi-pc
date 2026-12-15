import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { promises as fs } from 'node:fs';
import { apply } from '../lib/index.js';

function createMockCordisContext() {
  const services = new Map();
  const disposers = [];
  const registeredTools = [];
  const registeredPrompts = [];
  const registeredSkills = [];
  const webRoutes = [];

  services.set('tools', {
    register(def) {
      assert.equal(typeof def.name, 'string');
      assert.equal(typeof def.execute, 'function');
      assert.equal(typeof def.output?.render, 'function');
      assert.ok(def.output?.schema);
      registeredTools.push(def);
      return () => {};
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

  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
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
  it('registers all 12 tools, system prompt, skill, and enforces loopback HTTP API', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-host-'));
    const ctx = createMockCordisContext();
    let server;

    try {
      apply(ctx, { dshHome: tmp, listenPort: 0, lanDiscovery: false });
      await new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          if (ctx.webRoutes.length > 0 && ctx.registeredTools.length === 12) {
            clearInterval(t);
            resolve();
          } else if (Date.now() - start > 5000) {
            clearInterval(t);
            reject(new Error('Plugin failed to initialize mock host registrations'));
          }
        }, 25);
      });

      assert.equal(ctx.registeredTools.length, 12);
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

      // Exercise peer_list_devices tool
      const listDevicesTool = ctx.registeredTools.find(t => t.name === 'peer_list_devices');
      const devOut = await listDevicesTool.execute({}, {});
      assert.equal(devOut.activeRemote.projectName, 'my-remote-app');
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
});
