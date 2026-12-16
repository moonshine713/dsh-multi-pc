/**
 * 3-Layer New-PC Environment & Dependency Bootstrap Engine for DSH Cloud Sync.
 *
 * Layer 1: Per-project lockfile detection (`pnpm`, `bun`, `yarn`, `npm`, `uv`, `pip`, `composer`, `cargo`, `go`)
 *          including nested sub-packages (e.g. `.opencode/`) and lockfile-drift tracking.
 * Layer 2: Declarative `environment/toolchain.json` scan + New-PC Preflight Doctor + OS installer mapping.
 * Layer 3: Opt-in portable dotfiles (`~/.gitconfig`, AI CLI non-secret configs) with strict secret blocking.
 *
 * Security invariant: Never silently executes install scripts or `postBootstrap` commands during background sync.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256File } from './crypto.js';
import { assertSafeRelativePath, resolveCloudSyncDir, resolveDshHome, toPosixRel, writeFileAtomic } from './paths.js';

export const CANONICAL_SYSTEM_TOOLS = Object.freeze([
  { id: 'git', bin: 'git', winget: 'Git.Git', scoop: 'git', brew: 'git', apt: 'git', mise: null },
  { id: 'gh', bin: 'gh', winget: 'GitHub.cli', scoop: 'gh', brew: 'gh', apt: 'gh', mise: 'gh' },
  { id: 'ripgrep', bin: 'rg', winget: 'BurntSushi.ripgrep.MSVC', scoop: 'ripgrep', brew: 'ripgrep', apt: 'ripgrep', mise: 'ripgrep' },
  { id: 'jq', bin: 'jq', winget: 'jqlang.jq', scoop: 'jq', brew: 'jq', apt: 'jq', mise: 'jq' },
  { id: 'ffmpeg', bin: 'ffmpeg', winget: 'Gyan.FFmpeg', scoop: 'ffmpeg', brew: 'ffmpeg', apt: 'ffmpeg', mise: null },
  { id: 'cloudflared', bin: 'cloudflared', winget: 'Cloudflare.cloudflared', scoop: 'cloudflared', brew: 'cloudflared', apt: 'cloudflared', mise: null },
  { id: 'mise', bin: 'mise', winget: 'jdx.mise', scoop: 'mise', brew: 'mise', apt: null, mise: null },
  {
    id: 'docker',
    bin: 'docker',
    winget: 'Docker.DockerDesktop',
    brewCask: 'docker',
    manualOnly: true,
    downloadUrl: 'https://www.docker.com/products/docker-desktop/',
    manualHint: 'Install Docker Desktop and start the Docker daemon manually.',
  },
  {
    id: 'postgresql',
    bin: 'psql',
    winget: 'PostgreSQL.PostgreSQL',
    brew: 'postgresql@16',
    apt: 'postgresql',
    manualOnly: true,
    downloadUrl: 'https://www.postgresql.org/download/',
    manualHint: 'Install PostgreSQL service and configure local database credentials manually.',
  },
  {
    id: 'redis',
    bin: 'redis-server',
    brew: 'redis',
    apt: 'redis-server',
    manualOnly: true,
    downloadUrl: 'https://redis.io/docs/latest/operate/oss_and_stack/install/',
    manualHint: 'Install and start Redis service manually.',
  },
]);

const SKIP_WALK_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.next',
  '.nuxt',
  'build',
  '.venv',
  'venv',
  'target',
  'vendor',
  '.cache',
  'out',
]);

const ALLOWED_BOOTSTRAP_BINS = new Set([
  'pnpm',
  'npm',
  'bun',
  'yarn',
  'uv',
  'pip',
  'composer',
  'cargo',
  'go',
]);

const JS_MANAGER_PRIORITY = ['pnpm', 'bun', 'yarn', 'npm'];

const PORTABLE_DOTFILE_ALLOWLIST = new Set([
  '.gitconfig',
  '.claude/settings.json',
  '.codex/config.toml',
  '.config/opencode/opencode.json',
]);

function defaultExec(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      cwd: opts.cwd,
      timeout: opts.timeoutMs ?? 120_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      shell: opts.shell ?? (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd) === false && !path.isAbsolute(cmd)),
      env: { ...process.env, ...(opts.env || {}) },
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? (err.message || String(err)) : null,
      });
    });
  });
}

function defaultStreamExec(cmd, args, opts = {}) {
  return defaultExec(cmd, args, opts).then((res) => {
    if (opts.onLog && res.stdout) opts.onLog({ stream: 'stdout', chunk: res.stdout });
    if (opts.onLog && res.stderr) opts.onLog({ stream: 'stderr', chunk: res.stderr });
    return res;
  });
}

async function defaultProbeBin(binName) {
  const probeArgs = ['--version'];
  const res = await defaultExec(binName, probeArgs, { timeoutMs: 5000 });
  if (res.ok) {
    const firstLine = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || '';
    const m = firstLine.match(/(\d+\.\d+(?:\.\d+)?)/);
    return { installed: true, version: m ? m[1] : 'installed', raw: firstLine };
  }
  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  const w = await defaultExec(whichCmd, [binName], { timeoutMs: 4000, shell: false });
  if (w.ok && w.stdout.trim()) {
    return { installed: true, version: 'installed', raw: w.stdout.trim().split(/\r?\n/)[0] };
  }
  return { installed: false, version: null, raw: '' };
}

function parsePackageManagerField(raw) {
  const str = String(raw || '').trim();
  if (!str) return null;
  const at = str.indexOf('@');
  if (at > 0) {
    return {
      manager: str.slice(0, at).toLowerCase(),
      version: str.slice(at + 1).split('+')[0],
    };
  }
  return { manager: str.toLowerCase(), version: null };
}

/**
 * Layer 1: Detect root & nested sub-package manifests/lockfiles and SHA-256 hashes.
 * @param {string} projectDir
 * @param {{ maxDepth?: number }} [opts]
 */
export async function detectProjectBootstrap(projectDir, opts = {}) {
  const maxDepth = opts.maxDepth ?? 3;
  const packageManagers = [];
  const requiredClisSet = new Set();
  const engines = {};

  if (!projectDir || !existsSync(projectDir)) {
    return { packageManagers: [], requiredClis: [], engines: {}, postBootstrap: [] };
  }

  const dirs = [];
  const walkDirs = async (dir, depth) => {
    dirs.push(dir);
    if (depth >= maxDepth) return;
    let dirents;
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (!d.isDirectory() || d.isSymbolicLink()) continue;
      if (SKIP_WALK_DIRS.has(d.name)) continue;
      await walkDirs(path.join(dir, d.name), depth + 1);
    }
  };
  await walkDirs(projectDir, 0);

  for (const dir of dirs) {
    const subdir = toPosixRel(path.relative(projectDir, dir)) || '.';
    let pkgJson = null;
    const pkgPath = path.join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        pkgJson = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
      } catch {
        pkgJson = null;
      }
    }

    const pmField = parsePackageManagerField(pkgJson?.packageManager);
    if (subdir === '.' && pkgJson?.engines && typeof pkgJson.engines === 'object') {
      Object.assign(engines, pkgJson.engines);
    }

    const jsDetected = [];
    const checkJsLock = async (lockfile, manager, command, fallbackCommand = null) => {
      const abs = path.join(dir, lockfile);
      if (!existsSync(abs)) return;
      jsDetected.push({
        subdir,
        manager,
        lockfile,
        lockfileSha256: await sha256File(abs),
        command,
        fallbackCommand,
        packageManagerSpec: pmField?.manager === manager ? pkgJson.packageManager : null,
      });
    };

    await checkJsLock('pnpm-lock.yaml', 'pnpm', ['pnpm', 'install']);
    await checkJsLock('bun.lock', 'bun', ['bun', 'install']);
    if (!existsSync(path.join(dir, 'bun.lock'))) {
      await checkJsLock('bun.lockb', 'bun', ['bun', 'install']);
    }
    await checkJsLock('yarn.lock', 'yarn', ['yarn', 'install']);
    await checkJsLock('package-lock.json', 'npm', ['npm', 'ci'], ['npm', 'install']);

    if (jsDetected.length === 0 && pkgJson) {
      const mgr = pmField?.manager && JS_MANAGER_PRIORITY.includes(pmField.manager) ? pmField.manager : 'npm';
      jsDetected.push({
        subdir,
        manager: mgr,
        lockfile: 'package.json',
        lockfileSha256: await sha256File(pkgPath),
        command: [mgr, 'install'],
        fallbackCommand: null,
        packageManagerSpec: pmField ? pkgJson.packageManager : null,
      });
    }

    if (jsDetected.length > 0) {
      requiredClisSet.add('node');
      let primaryIdx = 0;
      if (pmField?.manager) {
        const idx = jsDetected.findIndex(x => x.manager === pmField.manager);
        if (idx >= 0) primaryIdx = idx;
      } else {
        for (const prio of JS_MANAGER_PRIORITY) {
          const idx = jsDetected.findIndex(x => x.manager === prio);
          if (idx >= 0) {
            primaryIdx = idx;
            break;
          }
        }
      }
      jsDetected.forEach((item, idx) => {
        item.primary = idx === primaryIdx;
        packageManagers.push(item);
        requiredClisSet.add(item.manager);
      });
    }

    // Python / PHP / Rust / Go
    if (existsSync(path.join(dir, 'uv.lock'))) {
      packageManagers.push({
        subdir,
        manager: 'uv',
        lockfile: 'uv.lock',
        lockfileSha256: await sha256File(path.join(dir, 'uv.lock')),
        primary: true,
        command: ['uv', 'sync'],
        fallbackCommand: null,
      });
      requiredClisSet.add('python');
      requiredClisSet.add('uv');
    } else if (existsSync(path.join(dir, 'pyproject.toml'))) {
      packageManagers.push({
        subdir,
        manager: 'uv',
        lockfile: 'pyproject.toml',
        lockfileSha256: await sha256File(path.join(dir, 'pyproject.toml')),
        primary: true,
        command: ['uv', 'sync'],
        fallbackCommand: ['pip', 'install', '-e', '.'],
      });
      requiredClisSet.add('python');
      requiredClisSet.add('uv');
    } else if (existsSync(path.join(dir, 'requirements.txt'))) {
      packageManagers.push({
        subdir,
        manager: 'pip',
        lockfile: 'requirements.txt',
        lockfileSha256: await sha256File(path.join(dir, 'requirements.txt')),
        primary: true,
        command: ['pip', 'install', '-r', 'requirements.txt'],
        fallbackCommand: null,
      });
      requiredClisSet.add('python');
    }

    if (existsSync(path.join(dir, 'composer.lock'))) {
      packageManagers.push({
        subdir,
        manager: 'composer',
        lockfile: 'composer.lock',
        lockfileSha256: await sha256File(path.join(dir, 'composer.lock')),
        primary: true,
        command: ['composer', 'install'],
        fallbackCommand: null,
      });
      requiredClisSet.add('composer');
    }
    if (existsSync(path.join(dir, 'Cargo.toml'))) {
      const lf = existsSync(path.join(dir, 'Cargo.lock')) ? 'Cargo.lock' : 'Cargo.toml';
      packageManagers.push({
        subdir,
        manager: 'cargo',
        lockfile: lf,
        lockfileSha256: await sha256File(path.join(dir, lf)),
        primary: true,
        command: ['cargo', 'fetch'],
        fallbackCommand: null,
      });
      requiredClisSet.add('cargo');
    }
    if (existsSync(path.join(dir, 'go.mod'))) {
      const lf = existsSync(path.join(dir, 'go.sum')) ? 'go.sum' : 'go.mod';
      packageManagers.push({
        subdir,
        manager: 'go',
        lockfile: lf,
        lockfileSha256: await sha256File(path.join(dir, lf)),
        primary: true,
        command: ['go', 'mod', 'download'],
        fallbackCommand: null,
      });
      requiredClisSet.add('go');
    }
  }

  return {
    packageManagers,
    requiredClis: Array.from(requiredClisSet),
    engines,
    postBootstrap: [],
  };
}

/**
 * Compare current detected lockfile SHA-256 hashes against the last local bootstrap record.
 * @param {Awaited<ReturnType<typeof detectProjectBootstrap>>} detectedBootstrap
 * @param {any} savedRecord
 * @param {{ treatMissingRecordAsDrift?: boolean }} [opts]
 */
export function detectLockfileDrift(detectedBootstrap, savedRecord, opts = {}) {
  const entries = Array.isArray(detectedBootstrap?.packageManagers) ? detectedBootstrap.packageManagers : [];
  if (entries.length === 0) {
    return { hasDrift: false, neverRecorded: !savedRecord, drifted: [], unchanged: [] };
  }
  const prevMap = savedRecord?.installedLockfiles;
  if (!prevMap || typeof prevMap !== 'object') {
    if (opts.treatMissingRecordAsDrift) {
      return {
        hasDrift: true,
        neverRecorded: true,
        drifted: entries.map(e => ({ ...e, reason: 'not-installed' })),
        unchanged: [],
      };
    }
    return { hasDrift: false, neverRecorded: true, drifted: [], unchanged: entries };
  }

  const drifted = [];
  const unchanged = [];
  for (const item of entries) {
    const key = `${item.subdir}:${item.lockfile}`;
    const prevSha = prevMap[key];
    if (!prevSha) {
      drifted.push({ ...item, prevSha: null, reason: 'lockfile-added' });
    } else if (prevSha !== item.lockfileSha256) {
      drifted.push({ ...item, prevSha, reason: 'lockfile-changed' });
    } else {
      unchanged.push(item);
    }
  }
  return {
    hasDrift: drifted.length > 0,
    neverRecorded: false,
    drifted,
    unchanged,
  };
}

/**
 * Execute approved Layer 1 lockfile package installs (and optionally explicitly approved postBootstrap steps).
 * Rejects unapproved calls to prevent silent RCE from synced repository metadata.
 * @param {string} projectDir
 * @param {Array<{ subdir: string, manager: string, lockfile: string, command?: string[], fallbackCommand?: string[] | null }>} targets
 * @param {{
 *   approved?: boolean,
 *   trustedLockfileOnly?: boolean,
 *   allowPostBootstrap?: boolean,
 *   postBootstrap?: string[],
 *   onLog?: (evt: { stream: string, chunk: string, target?: any }) => void,
 *   execImpl?: Function,
 * }} [opts]
 */
export async function runProjectBootstrapInstall(projectDir, targets, opts = {}) {
  const approved = opts.approved === true;
  const trustedLockfileOnly = opts.trustedLockfileOnly === true;

  if (!approved && !trustedLockfileOnly) {
    throw new Error('Explicit user approval is required before executing project dependency installs');
  }
  if (Array.isArray(opts.postBootstrap) && opts.postBootstrap.length > 0 && (!approved || !opts.allowPostBootstrap)) {
    throw new Error('Explicit user approval (approved + allowPostBootstrap) is required to run postBootstrap scripts');
  }

  const execFn = opts.execImpl || defaultStreamExec;
  const list = Array.isArray(targets) ? targets : [];
  const results = [];

  for (const t of list) {
    const cmdArr = Array.isArray(t.command) && t.command.length > 0 ? t.command : [t.manager, 'install'];
    const bin = cmdArr[0];
    if (!ALLOWED_BOOTSTRAP_BINS.has(bin)) {
      throw new Error(`Disallowed package manager command: ${bin}`);
    }
    const targetDir = t.subdir && t.subdir !== '.'
      ? path.resolve(projectDir, ...t.subdir.split('/'))
      : projectDir;

    let res = await execFn(bin, cmdArr.slice(1), {
      cwd: targetDir,
      onLog: evt => opts.onLog?.({ ...evt, target: t }),
    });

    if (!res.ok && Array.isArray(t.fallbackCommand) && ALLOWED_BOOTSTRAP_BINS.has(t.fallbackCommand[0])) {
      opts.onLog?.({ stream: 'stdout', chunk: `Retrying with ${t.fallbackCommand.join(' ')}...\n`, target: t });
      res = await execFn(t.fallbackCommand[0], t.fallbackCommand.slice(1), {
        cwd: targetDir,
        onLog: evt => opts.onLog?.({ ...evt, target: t }),
      });
    }

    results.push({
      subdir: t.subdir || '.',
      manager: t.manager,
      lockfile: t.lockfile,
      ok: Boolean(res.ok),
      exitCode: res.exitCode ?? (res.ok ? 0 : 1),
      error: res.error || null,
    });
    if (!res.ok) break;
  }

  return {
    ok: results.every(r => r.ok),
    results,
  };
}

/**
 * Normalize an `environment/toolchain.json` document into canonical Section 5.2 schema.
 * @param {any} raw
 */
export function normalizeToolchainJson(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const runtimes = {};
  if (input.runtimes && typeof input.runtimes === 'object') {
    for (const [k, v] of Object.entries(input.runtimes)) {
      if (typeof v === 'string' && v.trim()) {
        runtimes[k.trim().toLowerCase()] = v.trim();
      }
    }
  }

  const globalNpm = Array.isArray(input.globalNpm)
    ? input.globalNpm
        .filter(x => x && typeof x.pkg === 'string' && x.pkg.trim())
        .map(x => ({
          pkg: x.pkg.trim(),
          version: typeof x.version === 'string' && x.version.trim() ? x.version.trim() : 'latest',
          manager: typeof x.manager === 'string' && ['npm', 'pnpm', 'bun'].includes(x.manager) ? x.manager : 'npm',
          enabled: x.enabled !== false,
        }))
    : [];

  const globalUvTools = Array.isArray(input.globalUvTools)
    ? Array.from(new Set(input.globalUvTools.map(x => String(x || '').trim()).filter(Boolean)))
    : [];

  const systemTools = Array.isArray(input.systemTools)
    ? input.systemTools
        .filter(x => x && typeof x.id === 'string' && x.id.trim())
        .map((x) => {
          const canon = CANONICAL_SYSTEM_TOOLS.find(c => c.id === x.id.trim());
          return {
            ...(canon || {}),
            ...x,
            id: x.id.trim(),
            enabled: x.enabled !== false,
          };
        })
    : [];

  return {
    schemaVersion: 1,
    updatedByDeviceName: typeof input.updatedByDeviceName === 'string' ? input.updatedByDeviceName : (os.hostname() || 'DSH-PC'),
    updatedAt: typeof input.updatedAt === 'string' ? input.updatedAt : new Date().toISOString(),
    preferredToolManager: typeof input.preferredToolManager === 'string' && input.preferredToolManager.trim()
      ? input.preferredToolManager.trim()
      : 'mise',
    runtimes,
    globalNpm,
    globalUvTools,
    systemTools,
  };
}

/**
 * Resolve a safe cross-OS install command preview for a runtime, CLI, or system tool.
 * @param {any} item
 * @param {{ platform?: string, preferredToolManager?: string, availableManagers?: string[] }} [opts]
 */
export function resolveInstallCommand(item, opts = {}) {
  const platform = opts.platform || process.platform;
  const preferred = opts.preferredToolManager || 'mise';
  const avail = new Set(opts.availableManagers || []);

  if (item.category === 'runtime') {
    const id = item.id;
    const ver = item.desiredVersion && item.desiredVersion !== 'latest' ? item.desiredVersion : 'latest';
    if (preferred === 'mise' && (avail.has('mise') || avail.size === 0)) {
      return { command: ['mise', 'use', '-g', `${id}@${ver}`], commandText: `mise use -g ${id}@${ver}`, manualOnly: false };
    }
    if (id === 'pnpm' || id === 'yarn') {
      if (avail.has('corepack')) {
        const spec = ver === 'latest' ? id : `${id}@${ver}`;
        return { command: ['corepack', 'prepare', spec, '--activate'], commandText: `corepack prepare ${spec} --activate`, manualOnly: false };
      }
      const spec = ver === 'latest' ? id : `${id}@${ver}`;
      return { command: ['npm', 'install', '-g', spec], commandText: `npm install -g ${spec}`, manualOnly: false };
    }
    if (id === 'bun') {
      if (platform === 'darwin' && avail.has('brew')) {
        return { command: ['brew', 'install', 'oven-sh/tap/bun'], commandText: 'brew install oven-sh/tap/bun', manualOnly: false };
      }
      if (platform === 'win32' && avail.has('winget')) {
        return { command: ['winget', 'install', '-e', '--id', 'Oven-sh.Bun'], commandText: 'winget install -e --id Oven-sh.Bun', manualOnly: false };
      }
      return { command: ['npm', 'install', '-g', 'bun'], commandText: 'npm install -g bun', manualOnly: false };
    }
    if (id === 'node') {
      if (platform === 'win32') return { command: ['winget', 'install', '-e', '--id', 'OpenJS.NodeJS.LTS'], commandText: 'winget install -e --id OpenJS.NodeJS.LTS', manualOnly: false };
      if (platform === 'darwin') return { command: ['brew', 'install', 'node'], commandText: 'brew install node', manualOnly: false };
      return { command: ['sudo', 'apt-get', 'install', '-y', 'nodejs'], commandText: 'sudo apt-get install -y nodejs', manualOnly: false };
    }
    if (id === 'python') {
      if (platform === 'win32') return { command: ['winget', 'install', '-e', '--id', 'Python.Python.3.12'], commandText: 'winget install -e --id Python.Python.3.12', manualOnly: false };
      if (platform === 'darwin') return { command: ['brew', 'install', 'python@3.12'], commandText: 'brew install python@3.12', manualOnly: false };
      return { command: ['sudo', 'apt-get', 'install', '-y', 'python3'], commandText: 'sudo apt-get install -y python3', manualOnly: false };
    }
    if (id === 'uv') {
      if (platform === 'win32') return { command: ['winget', 'install', '-e', '--id', 'astral-sh.uv'], commandText: 'winget install -e --id astral-sh.uv', manualOnly: false };
      if (platform === 'darwin') return { command: ['brew', 'install', 'uv'], commandText: 'brew install uv', manualOnly: false };
      return { command: ['pip', 'install', 'uv'], commandText: 'pip install uv', manualOnly: false };
    }
    return { command: null, commandText: null, manualOnly: true, manualHint: `Install runtime ${id} (${ver}) manually.` };
  }

  if (item.category === 'globalNpm') {
    const mgr = ['npm', 'pnpm', 'bun'].includes(item.manager) ? item.manager : 'npm';
    const spec = item.desiredVersion && item.desiredVersion !== 'latest' ? `${item.pkg}@${item.desiredVersion}` : item.pkg;
    const args = mgr === 'pnpm' ? ['add', '-g', spec] : ['install', '-g', spec];
    return { command: [mgr, ...args], commandText: `${mgr} ${args.join(' ')}`, manualOnly: false };
  }

  if (item.category === 'globalUv') {
    return { command: ['uv', 'tool', 'install', item.pkg], commandText: `uv tool install ${item.pkg}`, manualOnly: false };
  }

  // System tool
  if (item.manualOnly) {
    let hintCmd = '';
    if (platform === 'win32' && item.winget) hintCmd = `winget install -e --id ${item.winget}`;
    else if (platform === 'darwin' && item.brewCask) hintCmd = `brew install --cask ${item.brewCask}`;
    else if (platform === 'darwin' && item.brew) hintCmd = `brew install ${item.brew}`;
    else if (platform === 'linux' && item.apt) hintCmd = `sudo apt-get install -y ${item.apt}`;
    return {
      command: null,
      commandText: hintCmd || null,
      manualOnly: true,
      manualHint: item.manualHint || `Install ${item.id} manually.`,
      downloadUrl: item.downloadUrl || null,
    };
  }

  if (preferred === 'mise' && item.mise && avail.has('mise')) {
    return { command: ['mise', 'use', '-g', item.mise], commandText: `mise use -g ${item.mise}`, manualOnly: false };
  }
  if (platform === 'win32') {
    if (item.scoop && avail.has('scoop') && !avail.has('winget')) {
      return { command: ['scoop', 'install', item.scoop], commandText: `scoop install ${item.scoop}`, manualOnly: false };
    }
    if (item.winget) {
      return { command: ['winget', 'install', '-e', '--id', item.winget], commandText: `winget install -e --id ${item.winget}`, manualOnly: false };
    }
  }
  if (platform === 'darwin') {
    if (item.brewCask) {
      return { command: ['brew', 'install', '--cask', item.brewCask], commandText: `brew install --cask ${item.brewCask}`, manualOnly: false };
    }
    if (item.brew) {
      return { command: ['brew', 'install', item.brew], commandText: `brew install ${item.brew}`, manualOnly: false };
    }
  }
  if (platform === 'linux') {
    if (item.brew && avail.has('brew')) {
      return { command: ['brew', 'install', item.brew], commandText: `brew install ${item.brew}`, manualOnly: false };
    }
    if (item.apt) {
      return { command: ['sudo', 'apt-get', 'install', '-y', item.apt], commandText: `sudo apt-get install -y ${item.apt}`, manualOnly: false };
    }
  }
  return {
    command: null,
    commandText: null,
    manualOnly: true,
    manualHint: item.manualHint || `Install ${item.id} manually for ${platform}.`,
    downloadUrl: item.downloadUrl || null,
  };
}

/**
 * Layer 2: Scan local machine runtimes, project pins, global JS/Python CLIs, and canonical system tools.
 * @param {{ workspaceDirs?: string[], execImpl?: Function, probeImpl?: Function, deviceName?: string }} [opts]
 */
export async function scanLocalToolchain(opts = {}) {
  const execFn = opts.execImpl || defaultExec;
  const probeFn = opts.probeImpl || defaultProbeBin;
  const runtimes = {};

  for (const [id, bin] of [['node', 'node'], ['pnpm', 'pnpm'], ['bun', 'bun'], ['python', 'python'], ['uv', 'uv']]) {
    let res = await probeFn(bin);
    if (!res.installed && id === 'python') {
      res = await probeFn('python3');
    }
    if (res.installed && res.version && res.version !== 'installed') {
      runtimes[id] = res.version;
    }
  }

  // Inspect project runtime pins if provided
  for (const wsDir of (opts.workspaceDirs || [])) {
    if (!wsDir || !existsSync(wsDir)) continue;
    for (const pinFile of ['.nvmrc', '.node-version']) {
      const p = path.join(wsDir, pinFile);
      if (existsSync(p)) {
        const v = (await fs.readFile(p, 'utf8').catch(() => '')).trim().replace(/^v/, '');
        if (v) runtimes.node = v;
      }
    }
    const pkgPath = path.join(wsDir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
        const pm = parsePackageManagerField(pkg.packageManager);
        if (pm?.manager && pm?.version) {
          runtimes[pm.manager] = pm.version;
        }
      } catch {
        // ignore
      }
    }
    const tvPath = path.join(wsDir, '.tool-versions');
    if (existsSync(tvPath)) {
      const lines = (await fs.readFile(tvPath, 'utf8').catch(() => '')).split(/\r?\n/);
      for (const l of lines) {
        const [tool, ver] = l.trim().split(/\s+/);
        if (tool && ver && !tool.startsWith('#')) runtimes[tool] = ver;
      }
    }
  }

  const globalNpm = [];
  const seenNpm = new Set();
  const parseNpmJson = (stdout, manager) => {
    try {
      const data = JSON.parse(stdout);
      const deps = data?.dependencies || {};
      for (const [pkg, info] of Object.entries(deps)) {
        if (pkg === 'npm' || pkg === 'corepack') continue;
        if (seenNpm.has(`${manager}:${pkg}`)) continue;
        seenNpm.add(`${manager}:${pkg}`);
        globalNpm.push({
          pkg,
          version: info?.version || 'latest',
          manager,
          enabled: true,
        });
      }
    } catch {
      // ignore
    }
  };

  const npmList = await execFn('npm', ['list', '-g', '--depth=0', '--json'], { timeoutMs: 8000 });
  if (npmList.ok) parseNpmJson(npmList.stdout, 'npm');

  const pnpmList = await execFn('pnpm', ['list', '-g', '--depth=0', '--json'], { timeoutMs: 8000 });
  if (pnpmList.ok) {
    try {
      const parsed = JSON.parse(pnpmList.stdout);
      const doc = Array.isArray(parsed) ? parsed[0] : parsed;
      parseNpmJson(JSON.stringify(doc || {}), 'pnpm');
    } catch {
      // ignore
    }
  }

  const globalUvTools = [];
  const uvList = await execFn('uv', ['tool', 'list'], { timeoutMs: 6000 });
  if (uvList.ok) {
    for (const line of uvList.stdout.split(/\r?\n/)) {
      const m = line.match(/^([a-zA-Z0-9._-]+)\s+v?\d/);
      if (m) globalUvTools.push(m[1]);
    }
  }

  const systemTools = [];
  for (const canon of CANONICAL_SYSTEM_TOOLS) {
    const p = await probeFn(canon.bin);
    if (p.installed) {
      systemTools.push({ ...canon, enabled: true });
    }
  }

  const hasMise = (await probeFn('mise')).installed;
  return normalizeToolchainJson({
    updatedByDeviceName: opts.deviceName || os.hostname() || 'DSH-PC',
    updatedAt: new Date().toISOString(),
    preferredToolManager: hasMise ? 'mise' : (process.platform === 'win32' ? 'winget' : 'brew'),
    runtimes,
    globalNpm,
    globalUvTools,
    systemTools,
  });
}

/**
 * Compare synced `toolchain.json` + project `requiredClis` against local `PATH`.
 * @param {any} toolchainJson
 * @param {{ projectRequiredClis?: string[], platform?: string, probeImpl?: Function, availableManagers?: string[] }} [opts]
 */
export async function runPreflightDoctor(toolchainJson, opts = {}) {
  const tc = normalizeToolchainJson(toolchainJson);
  const platform = opts.platform || process.platform;
  const probeFn = opts.probeImpl || defaultProbeBin;

  const avail = new Set(opts.availableManagers || []);
  if (!opts.availableManagers) {
    for (const mgr of ['mise', 'corepack', 'winget', 'scoop', 'brew', 'apt']) {
      if ((await probeFn(mgr)).installed) avail.add(mgr);
    }
  }
  const availableManagers = Array.from(avail);

  const items = [];
  const seenKeys = new Set();

  const addItem = async ({ id, category, name, bin, desiredVersion, extra }) => {
    const uniq = `${category}:${id}`;
    if (seenKeys.has(uniq)) return;
    seenKeys.add(uniq);

    const probe = await probeFn(bin || id);
    const resolved = resolveInstallCommand(
      { id, category, desiredVersion, ...(extra || {}) },
      { platform, preferredToolManager: tc.preferredToolManager, availableManagers },
    );
    let status = 'ok';
    if (!probe.installed) {
      status = resolved.manualOnly || !resolved.command ? 'manual' : 'missing-installable';
    }
    items.push({
      id,
      category,
      name: name || id,
      bin: bin || id,
      desiredVersion: desiredVersion || 'latest',
      installedVersion: probe.installed ? (probe.version || 'installed') : null,
      status,
      command: resolved.command,
      installCommand: resolved.commandText,
      manualOnly: Boolean(resolved.manualOnly),
      manualHint: resolved.manualHint || null,
      downloadUrl: resolved.downloadUrl || null,
    });
  };

  for (const [id, ver] of Object.entries(tc.runtimes || {})) {
    const bin = id === 'python' ? 'python' : id;
    await addItem({ id, category: 'runtime', name: id, bin, desiredVersion: ver });
  }

  for (const g of tc.globalNpm || []) {
    if (g.enabled === false) continue;
    const binGuess = g.pkg.startsWith('@') ? g.pkg.split('/').pop() : g.pkg;
    await addItem({
      id: `npm:${g.pkg}`,
      category: 'globalNpm',
      name: g.pkg,
      bin: binGuess,
      desiredVersion: g.version,
      extra: { pkg: g.pkg, manager: g.manager },
    });
  }

  for (const pkg of tc.globalUvTools || []) {
    await addItem({
      id: `uv:${pkg}`,
      category: 'globalUv',
      name: pkg,
      bin: pkg,
      desiredVersion: 'latest',
      extra: { pkg },
    });
  }

  for (const tool of tc.systemTools || []) {
    if (tool.enabled === false) continue;
    const canon = CANONICAL_SYSTEM_TOOLS.find(c => c.id === tool.id) || {};
    await addItem({
      id: tool.id,
      category: 'systemTool',
      name: tool.id,
      bin: tool.bin || canon.bin || tool.id,
      desiredVersion: 'latest',
      extra: { ...canon, ...tool },
    });
  }

  for (const cli of opts.projectRequiredClis || []) {
    const clean = String(cli || '').trim().toLowerCase();
    if (!clean) continue;
    if (seenKeys.has(`runtime:${clean}`) || seenKeys.has(`systemTool:${clean}`)) continue;
    const canon = CANONICAL_SYSTEM_TOOLS.find(c => c.id === clean || c.bin === clean);
    if (canon) {
      await addItem({
        id: canon.id,
        category: 'systemTool',
        name: canon.id,
        bin: canon.bin,
        desiredVersion: 'latest',
        extra: canon,
      });
    } else {
      await addItem({
        id: clean,
        category: 'runtime',
        name: clean,
        bin: clean,
        desiredVersion: 'latest',
      });
    }
  }

  const summary = {
    total: items.length,
    ok: items.filter(i => i.status === 'ok').length,
    installable: items.filter(i => i.status === 'missing-installable').length,
    manual: items.filter(i => i.status === 'manual').length,
  };

  return {
    platform,
    preferredToolManager: tc.preferredToolManager,
    summary,
    items,
  };
}

/**
 * Execute user-approved Preflight Doctor installs (`status === 'missing-installable'`).
 * Rejects unapproved calls and refuses `manualOnly` items.
 */
export async function installSelectedToolchainItems(selectedIds, preflightReport, opts = {}) {
  if (opts.approved !== true) {
    throw new Error('Explicit user approval (approved: true) is required before installing toolchain items');
  }
  const idSet = new Set(Array.isArray(selectedIds) ? selectedIds : []);
  const execFn = opts.execImpl || defaultStreamExec;
  const results = [];

  for (const item of (preflightReport?.items || [])) {
    if (!idSet.has(item.id)) continue;
    if (item.manualOnly || !Array.isArray(item.command) || item.command.length === 0) {
      throw new Error(`Item "${item.id}" requires manual installation and cannot be auto-installed`);
    }
    const [bin, ...args] = item.command;
    const res = await execFn(bin, args, {
      onLog: evt => opts.onLog?.({ ...evt, itemId: item.id }),
    });
    results.push({
      id: item.id,
      ok: Boolean(res.ok),
      exitCode: res.exitCode ?? (res.ok ? 0 : 1),
      error: res.error || null,
    });
    if (!res.ok) break;
  }

  return {
    ok: results.every(r => r.ok),
    results,
  };
}

/**
 * Strip `[credential]` sections from `.gitconfig` so only portable identity & aliases sync.
 */
export function sanitizeGitConfigForSync(rawText) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let skipSection = false;
  for (const line of lines) {
    const secMatch = line.match(/^\s*\[([^\]]+)\]/);
    if (secMatch) {
      const secName = secMatch[1].trim().toLowerCase();
      skipSection = secName === 'credential' || secName.startsWith('credential ') || secName === 'http' || secName.startsWith('url ');
    }
    if (!skipSection) out.push(line);
  }
  return out.join('\n').trimEnd() + '\n';
}

export function isDisallowedDotfilePath(relPath) {
  const norm = toPosixRel(relPath).toLowerCase();
  if (!norm) return true;
  if (norm === '.ssh' || norm.startsWith('.ssh/')) return true;
  if (norm === '.netrc' || norm === '.npmrc' || norm === '.pypirc' || norm.startsWith('.aws/') || norm.startsWith('.kube/')) return true;
  if (/id_(rsa|dsa|ecdsa|ed25519)/i.test(norm) || norm.endsWith('.pem') || norm.endsWith('.key')) return true;
  return !PORTABLE_DOTFILE_ALLOWLIST.has(norm);
}

/**
 * Layer 3: Collect strictly allowlisted portable dotfiles from `homeDir`.
 * @param {string} homeDir
 */
export async function collectPortableDotfiles(homeDir = os.homedir()) {
  const out = {};
  for (const rel of PORTABLE_DOTFILE_ALLOWLIST) {
    const abs = path.join(homeDir, ...rel.split('/'));
    if (!existsSync(abs)) continue;
    try {
      let text = await fs.readFile(abs, 'utf8');
      if (rel === '.gitconfig') {
        text = sanitizeGitConfigForSync(text);
      }
      out[rel] = text;
    } catch {
      // skip unreadable
    }
  }
  return out;
}

/**
 * Layer 3: Apply allowlisted portable dotfiles to `homeDir` (rejecting secret files like `.ssh/*`).
 * @param {string} homeDir
 * @param {Record<string, string>} files
 */
export async function applyPortableDotfiles(homeDir = os.homedir(), files = {}) {
  const applied = [];
  const rejected = [];
  for (const [rel, content] of Object.entries(files || {})) {
    const clean = assertSafeRelativePath(rel, { allowEmpty: false });
    if (isDisallowedDotfilePath(clean)) {
      rejected.push(clean);
      continue;
    }
    const text = clean === '.gitconfig' ? sanitizeGitConfigForSync(content) : String(content ?? '');
    const dest = path.join(homeDir, ...clean.split('/'));
    await writeFileAtomic(dest, text);
    applied.push(clean);
  }
  return { applied, rejected };
}

export class EnvBootstrapManager {
  /**
   * @param {{ dshHome?: string, logger?: any }} [opts]
   */
  constructor(opts = {}) {
    this.dshHome = resolveDshHome(opts.dshHome);
    this.cloudSyncDir = resolveCloudSyncDir(this.dshHome);
    this.bootstrapStatePath = path.join(this.cloudSyncDir, 'bootstrap-state.json');
    this.localToolchainPath = path.join(this.cloudSyncDir, 'local-toolchain.json');
    this.remoteToolchainPath = path.join(this.cloudSyncDir, 'remote-toolchain.json');
    this.logger = opts.logger;
    this.state = { version: 1, projects: {} };
  }

  async load() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.bootstrapStatePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.projects) {
        this.state = { version: 1, projects: parsed.projects };
      }
    } catch {
      this.state = { version: 1, projects: {} };
    }
    return this.state;
  }

  async #saveState() {
    await writeFileAtomic(this.bootstrapStatePath, JSON.stringify(this.state, null, 2) + '\n');
  }

  getProjectRecord(workspaceId) {
    return this.state.projects?.[workspaceId] || null;
  }

  async recordProjectBootstrap(workspaceId, detectedBootstrap) {
    const installedLockfiles = {};
    for (const pm of (detectedBootstrap?.packageManagers || [])) {
      installedLockfiles[`${pm.subdir}:${pm.lockfile}`] = pm.lockfileSha256;
    }
    this.state.projects = this.state.projects || {};
    this.state.projects[workspaceId] = {
      installedLockfiles,
      updatedAt: new Date().toISOString(),
    };
    await this.#saveState();
    return this.state.projects[workspaceId];
  }

  async checkProjectDrift(workspaceId, projectDir, opts = {}) {
    const detected = await detectProjectBootstrap(projectDir);
    const saved = this.getProjectRecord(workspaceId);
    const drift = detectLockfileDrift(detected, saved, opts);
    return { detected, drift, saved };
  }

  async saveLocalToolchain(toolchainJson) {
    const normalized = normalizeToolchainJson(toolchainJson);
    await writeFileAtomic(this.localToolchainPath, JSON.stringify(normalized, null, 2) + '\n');
    return normalized;
  }

  async getEffectiveToolchain() {
    for (const p of [this.remoteToolchainPath, this.localToolchainPath]) {
      if (existsSync(p)) {
        try {
          return normalizeToolchainJson(JSON.parse(await fs.readFile(p, 'utf8')));
        } catch {
          // ignore
        }
      }
    }
    return normalizeToolchainJson({});
  }

  async scanAndSaveLocalToolchain(opts = {}) {
    const scanned = await scanLocalToolchain(opts);
    return await this.saveLocalToolchain(scanned);
  }

  async runPreflight(opts = {}) {
    const tc = opts.toolchain || (await this.getEffectiveToolchain());
    return await runPreflightDoctor(tc, opts);
  }

  async collectPortableDotfiles(homeDir) {
    return await collectPortableDotfiles(homeDir);
  }

  async applyPortableDotfiles(homeDir, files) {
    return await applyPortableDotfiles(homeDir, files);
  }
}
