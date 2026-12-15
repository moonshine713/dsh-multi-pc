/**
 * Temporary isolated second DSH Multi-PC test peer for live desktop UI verification.
 * Runs a completely sandboxed DSH_HOME in os.tmpdir() on port 48739 so it never
 * modifies the user's real ~/.dsh directory.
 *
 * Usage:
 *   node scripts/test-peer-daemon.mjs [port] [--dir <existingTempRoot>]
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createMultiPcRuntime } from '../lib/index.js';

function parseArgs(argv) {
  let port = 48739;
  let dir = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir' && argv[i + 1]) {
      dir = path.resolve(argv[++i]);
    } else if (/^\d+$/.test(a)) {
      port = Number(a);
    }
  }
  return { port, dir };
}

const { port: PORT, dir: EXPLICIT_DIR } = parseArgs(process.argv.slice(2));

function tryGitInit(projectDir) {
  try {
    execFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test-peer@example.local'], { cwd: projectDir, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test PC 2'], { cwd: projectDir, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['add', '.'], { cwd: projectDir, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['commit', '-m', 'Initial demo-remote-app commit'], { cwd: projectDir, stdio: 'ignore', windowsHide: true });
  } catch {
    // Git optional if unavailable
  }
}

async function main() {
  const preserveDir = Boolean(EXPLICIT_DIR);
  const tmpRoot = EXPLICIT_DIR || await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-test-peer-'));
  const dshHome = path.join(tmpRoot, 'dsh-home');
  const projectDir = path.join(tmpRoot, 'demo-remote-app');
  const alreadyInitialized = existsSync(path.join(dshHome, 'multi-pc', 'identity.json'));

  if (!alreadyInitialized) {
    await fs.mkdir(path.join(dshHome, 'sessions', '--demo-remote--'), { recursive: true });
    await fs.mkdir(path.join(dshHome, 'skills', 'remote-demo-skill'), { recursive: true });
    await fs.mkdir(path.join(dshHome, 'storages'), { recursive: true });
    await fs.mkdir(path.join(projectDir, 'src'), { recursive: true });

    await fs.writeFile(
      path.join(dshHome, 'sessions', '--demo-remote--', 'session-demo.jsonl'),
      JSON.stringify({ type: 'init', cwd: projectDir, note: 'Demo session from Test-PC-2' }) + '\n',
    );
    await fs.writeFile(
      path.join(dshHome, 'skills', 'remote-demo-skill', 'SKILL.md'),
      '# Remote Demo Skill\nSample skill stored on Test-PC-2 for previewing Sync Everything.\n',
    );
    await fs.writeFile(
      path.join(dshHome, 'desktop-theme.json'),
      JSON.stringify({ theme: 'dark', source: 'Test-PC-2' }, null, 2) + '\n',
    );
    await fs.writeFile(
      path.join(dshHome, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: { workspaceIds: ['ws-demo-2'], archivedSessionIds: [], pinnedSessionIds: [] },
        tables: {
          workspaces: {
            'ws-demo-2': { path: projectDir, title: 'demo-remote-app', sessionIds: [] },
          },
        },
      }, null, 2),
    );

    await fs.writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'demo-remote-app', version: '1.0.0', type: 'module' }, null, 2) + '\n',
    );
    await fs.writeFile(
      path.join(projectDir, 'README.md'),
      '# demo-remote-app (Hosted on Test-PC-2)\n\nEdit this file from your real DeepSeek Harness Desktop window!\n',
    );
    await fs.writeFile(
      path.join(projectDir, 'src', 'index.js'),
      "import { greet } from './utils.js';\n\nconsole.log(greet('DeepSeek Harness'));\n",
    );
    await fs.writeFile(
      path.join(projectDir, 'src', 'utils.js'),
      "export function greet(name) {\n  return `Hello from Test-PC-2, ${name}!`;\n}\n",
    );

    tryGitInit(projectDir);

    // Add an unstaged tweak so Git Status & Git Diff show live changes right away
    await fs.appendFile(
      path.join(projectDir, 'README.md'),
      '\nUnstaged change on Test-PC-2 for Git Status / Diff preview.\n',
    );
  }

  const rt = await createMultiPcRuntime({
    dshHome,
    listenPort: PORT,
    lanDiscovery: false,
  });

  await rt.configStore.update((s) => {
    s.deviceName = 'Test-PC-2';
  });

  const boundPort = rt.peerServer.getPort();
  const loopbackWsUrl = `ws://127.0.0.1:${boundPort}/ws`;
  const origGetUrls = rt.peerServer.getAdvertisedUrls.bind(rt.peerServer);
  rt.peerServer.getAdvertisedUrls = () => {
    const others = origGetUrls();
    return [loopbackWsUrl, ...others.filter(u => u !== loopbackWsUrl)];
  };

  const invite = rt.peerServer.createInvite({ ttlMs: 30 * 60 * 1000 });

  const outInfo = {
    pid: process.pid,
    deviceName: 'Test-PC-2',
    deviceId: rt.identity.deviceId,
    fingerprint: rt.identity.fingerprint,
    port: boundPort,
    healthUrl: `http://127.0.0.1:${boundPort}/health`,
    wsUrl: loopbackWsUrl,
    tempRoot: tmpRoot,
    projectDir,
    shortCode: invite.shortCode,
    expiresAt: new Date(invite.expiresAt).toISOString(),
    token: invite.token,
  };
  await fs.writeFile(path.join(tmpRoot, 'peer-info.json'), JSON.stringify(outInfo, null, 2) + '\n');

  console.log('=== TEST PEER READY ===');
  console.log(JSON.stringify(outInfo, null, 2));

  let cleaning = false;
  const shutdown = async () => {
    if (cleaning) return;
    cleaning = true;
    try {
      await rt.dispose();
    } catch {
      // ignore
    }
    if (!preserveDir) {
      try {
        await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // ignore
      }
    }
    process.exit(0);
  };

  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
  // Keep alive
  setInterval(() => {}, 60_000);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
