/**
 * DSH "Sync Everything" Engine:
 * Synchronizes sessions, plugins (+ local plugin tarballs + cordis.patch.yml),
 * skills, settings/storages, and credentials/API keys over the E2EE peer link.
 * Creates timestamped pre-overwrite backups in <DSH_HOME>/multi-pc/backups/<id>
 * and never syncs machine-private keys or volatile caches.
 */
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { sha256Buffer, sha256File } from './crypto.js';
import { assertSafeRelativePath, resolveProfileDir, toPosixRel, writeFileAtomic } from './paths.js';

export const SYNC_CATEGORIES = ['sessions', 'plugins', 'skills', 'settings', 'credentials'];
const CHUNK_BYTES = 256 * 1024;

const HARD_EXCLUDE_ROOT_DIRS = new Set([
  'electron-user-data',
  'logs',
  'recovery',
  'dsh-runtimes',
  'dsh-market',
  'remote-terminal',
  'remote-web-ui-registry',
  '.ds-harness-remote-migration',
  'multi-pc',
]);

const HARD_EXCLUDE_FILES = new Set([
  'desktop-window-state.json',
  '.anonymous-user-id',
  '.dsh-remote-install-id',
  'unlag-reload.log',
  'proactive-cooldown.json',
  'remote-web-ui-relay-bridge.json',
  'remote-web-ui-tunnel-child.json',
  '.credentials.yaml', // handled strictly under credentials category
]);

const CREDENTIAL_FILES = new Set([
  '.credentials.yaml',
  'storages/agy-next-oauth.json',
]);

const SETTINGS_ROOT_FILES = new Set([
  'desktop-locale.json',
  'desktop-theme.json',
  'desktop-preferences.json',
  'desktop-preferences-extra.json',
  'orchestrator-workers.json',
  'config-sync-gh.json',
]);

function isExcludedName(name) {
  if (!name) return true;
  if (name === 'node_modules' || name === '.git' || name === 'cache') return true;
  if (name.endsWith('.tmp') || name.endsWith('.lock') || name === 'lockfile' || name === 'pnpm-lock.yaml' || name === 'hub.log') return true;
  if (name === '.workbuddy-device.json' || name === '.workbuddy-device-profiles.json') return true;
  return false;
}

async function walkCategoryFiles(baseDir, keyPrefix, filterFn = () => true) {
  const entries = [];
  let st;
  try {
    st = await fs.stat(baseDir);
  } catch {
    return entries;
  }
  if (!st.isDirectory()) return entries;

  const walk = async (dir) => {
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    for (const d of dirents) {
      if (isExcludedName(d.name)) continue;
      const abs = path.join(dir, d.name);
      const rel = toPosixRel(path.relative(baseDir, abs));
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        await walk(abs);
      } else if (d.isFile()) {
        if (!filterFn(rel, d.name)) continue;
        const fst = await fs.stat(abs);
        const hash = await sha256File(abs);
        entries.push({
          key: `${keyPrefix}/${rel}`,
          absPath: abs,
          size: fst.size,
          mtimeMs: fst.mtimeMs,
          sha256: hash,
        });
      }
    }
  };
  await walk(baseDir);
  return entries;
}

function parseLogicalKey(key) {
  const norm = assertSafeRelativePath(key, { allowEmpty: false });
  const slash = norm.indexOf('/');
  if (slash === -1) throw new Error(`Invalid sync key: ${key}`);
  return {
    category: norm.slice(0, slash),
    rel: norm.slice(slash + 1),
  };
}

const AGY_LOCAL_EXCLUDES = new Set([
  '.link-endpoint.json',
  '.last-installed-fingerprint.json',
]);

function isExcludedAgyAccountFile(name) {
  if (AGY_LOCAL_EXCLUDES.has(name)) return true;
  if (name.endsWith('.pid') || name.endsWith('.sock') || name.endsWith('.lock')) return true;
  return false;
}

/**
 * Simple YAML-block merger for DSH's cordis.patch.yml (supports both top-level `- id:` lists
 * used in desktop profiles and `- insert:` wrapper lists).
 * Preserves existing local rows not present in incoming, updates matching rows by `id`,
 * and appends new rows cleanly. Falls back to raw text merge if non-standard format.
 */
function mergeCordisPatchText(localText, remoteText) {
  if (!localText || !localText.trim()) return remoteText;
  if (!remoteText || !remoteText.trim()) return localText;
  if (localText === remoteText) return localText;

  const extractRows = (txt) => {
    const lines = txt.split(/\r?\n/);
    const hasInsert = lines.some(l => /^\s*-\s*insert\s*:/.test(l));
    const rows = [];
    let current = null;
    const header = [];
    let started = !hasInsert;

    for (const line of lines) {
      if (hasInsert && !started) {
        header.push(line);
        if (/^\s*-\s*insert\s*:/.test(line)) started = true;
        continue;
      }
      const m = hasInsert
        ? line.match(/^\s*-\s+id:\s*(.+?)\s*$/)
        : line.match(/^-\s+id:\s*(.+?)\s*$/);
      if (m) {
        if (current) rows.push(current);
        current = { id: m[1].replace(/^['"]|['"]$/g, ''), lines: [line] };
      } else if (current) {
        current.lines.push(line);
      } else if (!hasInsert && (!line.trim() || line.trim().startsWith('#'))) {
        header.push(line);
      } else if (line.trim() && !line.trim().startsWith('#')) {
        return null;
      }
    }
    if (current) rows.push(current);
    if (rows.length === 0) return null;
    return { header, rows, hasInsert };
  };

  const localParsed = extractRows(localText);
  const remoteParsed = extractRows(remoteText);
  if (!localParsed || !remoteParsed || localParsed.hasInsert !== remoteParsed.hasInsert) {
    return remoteText;
  }

  const byId = new Map();
  const order = [];
  for (const r of localParsed.rows) {
    byId.set(r.id, r);
    order.push(r.id);
  }
  for (const r of remoteParsed.rows) {
    if (!byId.has(r.id)) order.push(r.id);
    byId.set(r.id, r);
  }

  const out = [...localParsed.header];
  for (const id of order) {
    out.push(...byId.get(id).lines);
  }
  return out.join('\n').replace(/\n*$/, '\n');
}

export class SyncEngine {
  /**
   * @param {{
   *   configStore: import('./config-store.js').ConfigStore,
   *   logger?: any,
   * }} opts
   */
  constructor(opts) {
    this.configStore = opts.configStore;
    this.dshHome = this.configStore.dshHome;
    this.profile = this.configStore.profile;
    this.logger = opts.logger;
    this.stagingUploads = new Map();
    this.syncListeners = new Set();
  }

  onProgress(fn) {
    this.syncListeners.add(fn);
    return () => this.syncListeners.delete(fn);
  }

  #emitProgress(evt) {
    for (const fn of this.syncListeners) {
      try {
        fn(evt);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Resolve logical sync key -> absolute local filesystem path & metadata.
   */
  #resolveTargetForKey(key) {
    const { category, rel } = parseLogicalKey(key);
    assertSafeRelativePath(rel, { allowEmpty: false });
    const profileDir = resolveProfileDir(this.dshHome, this.profile);

    switch (category) {
      case 'sessions':
        return { category, rel, absPath: path.join(this.dshHome, 'sessions', ...rel.split('/')), mode: undefined };
      case 'skills':
        return { category, rel, absPath: path.join(this.dshHome, 'skills', ...rel.split('/')), mode: undefined };
      case 'plugins': {
        if (rel === 'package.json' || rel === 'cordis.patch.yml') {
          return { category, rel, absPath: path.join(profileDir, rel), mode: undefined };
        }
        if (rel.startsWith('local-tarballs/')) {
          const file = path.basename(rel);
          return {
            category,
            rel,
            absPath: path.join(this.configStore.multiPcDir, 'synced-plugins', file),
            mode: undefined,
          };
        }
        throw new Error(`Disallowed plugins sync path: ${rel}`);
      }
      case 'settings': {
        if (rel === 'storages/workspace.json' || rel === 'storages/agy-next-oauth.json') {
          if (rel === 'storages/agy-next-oauth.json') {
            throw new Error('OAuth tokens belong in credentials category');
          }
        }
        if (HARD_EXCLUDE_FILES.has(rel)) {
          throw new Error(`Excluded settings path: ${rel}`);
        }
        const top = rel.split('/')[0];
        if (HARD_EXCLUDE_ROOT_DIRS.has(top)) {
          throw new Error(`Excluded root dir in settings: ${rel}`);
        }
        return { category, rel, absPath: path.join(this.dshHome, ...rel.split('/')), mode: undefined };
      }
      case 'credentials': {
        if (rel === '.credentials.yaml' || rel === 'storages/agy-next-oauth.json') {
          return { category, rel, absPath: path.join(this.dshHome, ...rel.split('/')), mode: 0o600 };
        }
        if (rel.startsWith('agy-accounts/')) {
          const base = path.posix.basename(rel);
          if (isExcludedAgyAccountFile(base)) {
            throw new Error(`Excluded machine-local credential runtime file: ${rel}`);
          }
          return { category, rel, absPath: path.join(this.dshHome, ...rel.split('/')), mode: 0o600 };
        }
        throw new Error(`Disallowed credentials path: ${rel}`);
      }
      default:
        throw new Error(`Unknown sync category: ${category}`);
    }
  }

  /**
   * Build local manifest of syncable items across requested categories.
   */
  async buildManifest(categories = SYNC_CATEGORIES) {
    const cats = new Set(categories.filter(c => SYNC_CATEGORIES.includes(c)));
    const items = [];

    if (cats.has('sessions')) {
      const sessionFiles = await walkCategoryFiles(path.join(this.dshHome, 'sessions'), 'sessions');
      items.push(...sessionFiles.map(i => ({ key: i.key, category: 'sessions', size: i.size, mtimeMs: i.mtimeMs, sha256: i.sha256 })));
    }

    if (cats.has('skills')) {
      const skillFiles = await walkCategoryFiles(path.join(this.dshHome, 'skills'), 'skills');
      items.push(...skillFiles.map(i => ({ key: i.key, category: 'skills', size: i.size, mtimeMs: i.mtimeMs, sha256: i.sha256 })));
    }

    if (cats.has('plugins')) {
      const profileDir = resolveProfileDir(this.dshHome, this.profile);
      const pkgPath = path.join(profileDir, 'package.json');
      try {
        const pkgRaw = await fs.readFile(pkgPath, 'utf8');
        const normalizedPkg = await this.#exportPortableProfilePackageJson(pkgRaw, profileDir);
        const buf = Buffer.from(normalizedPkg.jsonText, 'utf8');
        const st = await fs.stat(pkgPath);
        items.push({
          key: 'plugins/package.json',
          category: 'plugins',
          size: buf.length,
          mtimeMs: st.mtimeMs,
          sha256: sha256Buffer(buf),
        });
        for (const tb of normalizedPkg.tarballs) {
          const tst = await fs.stat(tb.absPath);
          items.push({
            key: `plugins/local-tarballs/${tb.fileName}`,
            category: 'plugins',
            size: tst.size,
            mtimeMs: tst.mtimeMs,
            sha256: await sha256File(tb.absPath),
            absPathOverride: tb.absPath,
          });
        }
      } catch {
        // profile package.json absent
      }

      const patchPath = path.join(profileDir, 'cordis.patch.yml');
      try {
        const st = await fs.stat(patchPath);
        items.push({
          key: 'plugins/cordis.patch.yml',
          category: 'plugins',
          size: st.size,
          mtimeMs: st.mtimeMs,
          sha256: await sha256File(patchPath),
        });
      } catch {
        // cordis.patch.yml absent
      }
    }

    if (cats.has('settings')) {
      for (const file of SETTINGS_ROOT_FILES) {
        const abs = path.join(this.dshHome, file);
        try {
          const st = await fs.stat(abs);
          if (st.isFile()) {
            items.push({
              key: `settings/${file}`,
              category: 'settings',
              size: st.size,
              mtimeMs: st.mtimeMs,
              sha256: await sha256File(abs),
            });
          }
        } catch {
          // ignore missing
        }
      }
      const storagesDir = path.join(this.dshHome, 'storages');
      const storageFiles = await walkCategoryFiles(storagesDir, 'settings/storages', (rel) => {
        if (rel === 'agy-next-oauth.json') return false; // goes under credentials
        if (rel.startsWith('session_projcache/')) return false;
        return true;
      });
      items.push(...storageFiles.map(i => ({ key: i.key, category: 'settings', size: i.size, mtimeMs: i.mtimeMs, sha256: i.sha256 })));
    }

    if (cats.has('credentials')) {
      for (const rel of CREDENTIAL_FILES) {
        const abs = path.join(this.dshHome, ...rel.split('/'));
        try {
          const st = await fs.stat(abs);
          if (st.isFile()) {
            items.push({
              key: `credentials/${rel}`,
              category: 'credentials',
              size: st.size,
              mtimeMs: st.mtimeMs,
              sha256: await sha256File(abs),
            });
          }
        } catch {
          // ignore missing
        }
      }
      const agyFiles = await walkCategoryFiles(
        path.join(this.dshHome, 'agy-accounts'),
        'credentials/agy-accounts',
        (_rel, name) => !isExcludedAgyAccountFile(name),
      );
      items.push(...agyFiles.map(i => ({ key: i.key, category: 'credentials', size: i.size, mtimeMs: i.mtimeMs, sha256: i.sha256 })));
    }

    // Deduplicate by key
    const map = new Map();
    for (const item of items) {
      map.set(item.key, {
        key: item.key,
        category: item.category,
        size: item.size,
        mtimeMs: item.mtimeMs,
        sha256: item.sha256,
      });
    }
    return {
      generatedAt: Date.now(),
      platform: process.platform,
      items: Array.from(map.values()).sort((a, b) => a.key.localeCompare(b.key)),
    };
  }

  async #exportPortableProfilePackageJson(rawText, profileDir) {
    const parsed = JSON.parse(rawText);
    const tarballs = [];
    if (parsed.dependencies && typeof parsed.dependencies === 'object') {
      const nextDeps = {};
      for (const [pkgName, spec] of Object.entries(parsed.dependencies)) {
        if (typeof spec === 'string' && spec.startsWith('file:')) {
          const rawTarget = spec.slice('file:'.length);
          const absTarget = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(profileDir, rawTarget);
          try {
            const st = await fs.stat(absTarget);
            if (st.isFile() && absTarget.endsWith('.tgz')) {
              const fileName = path.basename(absTarget);
              tarballs.push({ pkgName, fileName, absPath: absTarget });
              nextDeps[pkgName] = `dsh-multi-pc-tarball:${fileName}`;
              continue;
            }
          } catch {
            // Keep original if missing
          }
        }
        nextDeps[pkgName] = spec;
      }
      parsed.dependencies = nextDeps;
    }
    return { jsonText: JSON.stringify(parsed, null, 2) + '\n', tarballs };
  }

  async #readItemBytes(key) {
    if (key === 'plugins/package.json') {
      const profileDir = resolveProfileDir(this.dshHome, this.profile);
      const raw = await fs.readFile(path.join(profileDir, 'package.json'), 'utf8');
      const portable = await this.#exportPortableProfilePackageJson(raw, profileDir);
      return Buffer.from(portable.jsonText, 'utf8');
    }
    if (key.startsWith('plugins/local-tarballs/')) {
      const targetName = path.basename(key);
      const profileDir = resolveProfileDir(this.dshHome, this.profile);
      try {
        const raw = await fs.readFile(path.join(profileDir, 'package.json'), 'utf8');
        const parsed = JSON.parse(raw);
        for (const spec of Object.values(parsed.dependencies || {})) {
          if (typeof spec === 'string' && spec.startsWith('file:')) {
            const p = spec.slice(5);
            const abs = path.isAbsolute(p) ? p : path.resolve(profileDir, p);
            if (path.basename(abs) === targetName) {
              return await fs.readFile(abs);
            }
          }
        }
      } catch {
        // fallback to synced-plugins
      }
    }
    const { absPath } = this.#resolveTargetForKey(key);
    return await fs.readFile(absPath);
  }

  async readItemChunk({ key, offset = 0, length = CHUNK_BYTES }) {
    const buf = await this.#readItemBytes(key);
    const pos = Math.max(0, Number(offset) || 0);
    const len = Math.min(Math.max(1, Number(length) || CHUNK_BYTES), 4 * 1024 * 1024);
    const slice = buf.subarray(pos, pos + len);
    return {
      key,
      offset: pos,
      totalSize: buf.length,
      sha256: sha256Buffer(buf),
      eof: pos + slice.length >= buf.length,
      dataB64: slice.toString('base64'),
    };
  }

  async #backupExisting(absPath, key, backupId) {
    try {
      await fs.stat(absPath);
    } catch {
      return;
    }
    const backupDir = path.join(this.configStore.multiPcDir, 'backups', backupId);
    const backupPath = path.join(backupDir, ...parseLogicalKey(key).category.split('/'), ...parseLogicalKey(key).rel.split('/'));
    const data = await fs.readFile(absPath);
    const mode = key.startsWith('credentials/') ? 0o600 : undefined;
    await writeFileAtomic(backupPath, data, { mode });
  }

  async applyIncomingItem({ key, buffer, backupId }) {
    const { category, rel, absPath, mode } = this.#resolveTargetForKey(key);

    if (category === 'plugins' && rel === 'package.json') {
      await this.#backupExisting(absPath, key, backupId);
      await this.#applyPortablePackageJson(absPath, buffer.toString('utf8'));
      return { applied: true, key };
    }

    if (category === 'plugins' && rel === 'cordis.patch.yml') {
      await this.#backupExisting(absPath, key, backupId);
      let localText = '';
      try {
        localText = await fs.readFile(absPath, 'utf8');
      } catch {
        localText = '';
      }
      const merged = mergeCordisPatchText(localText, buffer.toString('utf8'));
      await writeFileAtomic(absPath, merged);
      return { applied: true, key };
    }

    if (category === 'settings' && rel === 'storages/workspace.json') {
      await this.#backupExisting(absPath, key, backupId);
      await this.#mergeWorkspaceJson(absPath, buffer.toString('utf8'));
      return { applied: true, key };
    }

    if (category === 'sessions') {
      // Safe append-only guard for plain .jsonl logs
      try {
        const existing = await fs.readFile(absPath);
        if (sha256Buffer(existing) === sha256Buffer(buffer)) {
          return { applied: false, key, reason: 'identical' };
        }
        if (key.endsWith('.jsonl') && existing.length > buffer.length && existing.subarray(0, buffer.length).equals(buffer)) {
          return { applied: false, key, reason: 'local-superset' };
        }
      } catch {
        // file doesn't exist locally yet
      }
      await this.#backupExisting(absPath, key, backupId);
      await writeFileAtomic(absPath, buffer);
      return { applied: true, key };
    }

    await this.#backupExisting(absPath, key, backupId);
    await writeFileAtomic(absPath, buffer, { mode });
    if (mode && process.platform !== 'win32') {
      await fs.chmod(absPath, mode).catch(() => {});
    }
    return { applied: true, key };
  }

  async #applyPortablePackageJson(localPkgPath, remoteText) {
    const remotePkg = JSON.parse(remoteText);
    let localPkg = { name: 'dsh-profile-desktop', private: true, dependencies: {}, dsh: { profile: { bundles: [] } } };
    try {
      localPkg = JSON.parse(await fs.readFile(localPkgPath, 'utf8'));
    } catch {
      // use default
    }

    localPkg.dependencies = localPkg.dependencies && typeof localPkg.dependencies === 'object' ? localPkg.dependencies : {};
    for (const [pkgName, spec] of Object.entries(remotePkg.dependencies || {})) {
      if (typeof spec === 'string' && spec.startsWith('dsh-multi-pc-tarball:')) {
        const fileName = spec.slice('dsh-multi-pc-tarball:'.length);
        const localTgz = path.join(this.configStore.multiPcDir, 'synced-plugins', path.basename(fileName));
        localPkg.dependencies[pkgName] = `file:${localTgz.replace(/\\/g, '/')}`;
      } else {
        localPkg.dependencies[pkgName] = spec;
      }
    }

    localPkg.dsh = localPkg.dsh || {};
    localPkg.dsh.profile = localPkg.dsh.profile || {};
    const localBundles = Array.isArray(localPkg.dsh.profile.bundles) ? localPkg.dsh.profile.bundles : [];
    const remoteBundles = Array.isArray(remotePkg.dsh?.profile?.bundles) ? remotePkg.dsh.profile.bundles : [];
    const mergedBundles = [...localBundles];
    for (const b of remoteBundles) {
      if (!mergedBundles.includes(b)) mergedBundles.push(b);
    }
    localPkg.dsh.profile.bundles = mergedBundles;

    await writeFileAtomic(localPkgPath, JSON.stringify(localPkg, null, 2) + '\n');
  }

  async #mergeWorkspaceJson(localPath, remoteText) {
    let remoteWs;
    try {
      remoteWs = JSON.parse(remoteText);
    } catch {
      return;
    }
    let localWs = null;
    try {
      localWs = JSON.parse(await fs.readFile(localPath, 'utf8'));
    } catch {
      // If no local workspace.json exists, only write if local paths exist or mappings exist
    }

    if (!localWs) {
      await writeFileAtomic(localPath, JSON.stringify(remoteWs, null, 2) + '\n');
      return;
    }

    const mappings = this.configStore.getState().sync?.projectMappings || [];
    const mapPath = (srcPath) => {
      for (const m of mappings) {
        if (m.remotePath && m.localPath && srcPath.toLowerCase() === String(m.remotePath).toLowerCase()) {
          return m.localPath;
        }
      }
      return srcPath;
    };

    localWs.global = localWs.global || { workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] };
    localWs.tables = localWs.tables || {};
    localWs.tables.workspaces = localWs.tables.workspaces || {};

    // Merge archived & pinned session IDs
    const archived = new Set([...(localWs.global.archivedSessionIds || []), ...(remoteWs.global?.archivedSessionIds || [])]);
    const pinned = new Set([...(localWs.global.pinnedSessionIds || []), ...(remoteWs.global?.pinnedSessionIds || [])]);
    localWs.global.archivedSessionIds = Array.from(archived);
    localWs.global.pinnedSessionIds = Array.from(pinned);

    for (const [id, rec] of Object.entries(remoteWs.tables?.workspaces || {})) {
      if (!rec || typeof rec.path !== 'string') continue;
      const mappedPath = mapPath(rec.path);
      const existing = localWs.tables.workspaces[id];
      if (existing) {
        const mergedSessions = Array.from(new Set([...(existing.sessionIds || []), ...(rec.sessionIds || [])]));
        existing.sessionIds = mergedSessions;
        if (!existing.title && rec.title) existing.title = rec.title;
      } else {
        // Check if mapped path exists locally or keep mapped entry
        let existsLocally = false;
        try {
          await fs.stat(mappedPath);
          existsLocally = true;
        } catch {
          existsLocally = false;
        }
        if (existsLocally || mappedPath !== rec.path) {
          localWs.tables.workspaces[id] = { ...rec, path: mappedPath };
          if (!localWs.global.workspaceIds.includes(id)) {
            localWs.global.workspaceIds.push(id);
          }
        }
      }
    }

    await writeFileAtomic(localPath, JSON.stringify(localWs, null, 2) + '\n');
  }

  /**
   * Compare local and remote manifests and compute directional sync actions.
   */
  diffManifests(localManifest, remoteManifest, direction = 'both') {
    const localMap = new Map(localManifest.items.map(i => [i.key, i]));
    const remoteMap = new Map(remoteManifest.items.map(i => [i.key, i]));
    const allKeys = Array.from(new Set([...localMap.keys(), ...remoteMap.keys()])).sort();

    const pull = [];
    const push = [];
    const unchanged = [];

    for (const key of allKeys) {
      const l = localMap.get(key);
      const r = remoteMap.get(key);
      if (l && r && l.sha256 === r.sha256) {
        unchanged.push(key);
        continue;
      }
      if (direction === 'pull') {
        if (r) pull.push({ key, category: r.category, size: r.size, reason: l ? 'updated-remote' : 'missing-local' });
      } else if (direction === 'push') {
        if (l) push.push({ key, category: l.category, size: l.size, reason: r ? 'updated-local' : 'missing-remote' });
      } else {
        // 'both' (two-way): missing side gets copied; if both exist & differ, newest mtimeMs wins
        if (!l && r) {
          pull.push({ key, category: r.category, size: r.size, reason: 'missing-local' });
        } else if (l && !r) {
          push.push({ key, category: l.category, size: l.size, reason: 'missing-remote' });
        } else if (l && r) {
          if (r.mtimeMs > l.mtimeMs + 1000) {
            pull.push({ key, category: r.category, size: r.size, reason: 'newer-remote' });
          } else if (l.mtimeMs > r.mtimeMs + 1000) {
            push.push({ key, category: l.category, size: l.size, reason: 'newer-local' });
          } else {
            // Tie-breaker: pull if sizes differ or skip identical timestamp
            if (r.size > l.size) {
              pull.push({ key, category: r.category, size: r.size, reason: 'larger-remote' });
            } else if (l.size > r.size) {
              push.push({ key, category: l.category, size: l.size, reason: 'larger-local' });
            } else {
              pull.push({ key, category: r.category, size: r.size, reason: 'tie-remote' });
            }
          }
        }
      }
    }

    return { pull, push, unchangedCount: unchanged.length };
  }

  /**
   * Preview or execute DSH state sync with a connected peer.
   */
  async syncWithPeer(peerServer, peerId, {
    direction = 'both',
    categories = SYNC_CATEGORIES,
    dryRun = false,
    installPlugins = true,
  } = {}) {
    const localManifest = await this.buildManifest(categories);
    const remoteManifest = await peerServer.callPeer(peerId, 'sync.getManifest', { categories });
    const diff = this.diffManifests(localManifest, remoteManifest, direction);

    if (dryRun) {
      return { dryRun: true, direction, categories, diff };
    }

    const backupId = new Date().toISOString().replace(/[:.]/g, '-');
    const results = { pulled: [], pushed: [], skipped: [], errors: [], backupId, pluginInstall: null };
    const totalOps = diff.pull.length + diff.push.length;
    let completed = 0;

    let pluginsUpdatedLocally = false;
    let pluginsUpdatedRemotely = false;

    // 1. Pull items from peer
    for (const item of diff.pull) {
      try {
        this.#emitProgress({ phase: 'pull', key: item.key, completed, total: totalOps });
        const chunks = [];
        let offset = 0;
        let expectedSha = null;
        while (true) {
          const part = await peerServer.callPeer(peerId, 'sync.readChunk', {
            key: item.key,
            offset,
            length: CHUNK_BYTES,
          });
          expectedSha = part.sha256;
          const buf = Buffer.from(part.dataB64, 'base64');
          chunks.push(buf);
          offset += buf.length;
          if (part.eof || buf.length === 0) break;
        }
        const full = Buffer.concat(chunks);
        if (expectedSha && sha256Buffer(full) !== expectedSha) {
          throw new Error(`SHA-256 verification failed pulling ${item.key}`);
        }
        const res = await this.applyIncomingItem({ key: item.key, buffer: full, backupId });
        if (res.applied) {
          results.pulled.push(item.key);
          if (item.category === 'plugins') pluginsUpdatedLocally = true;
        } else {
          results.skipped.push({ key: item.key, reason: res.reason });
        }
      } catch (err) {
        results.errors.push({ key: item.key, op: 'pull', error: err?.message || String(err) });
      }
      completed += 1;
    }

    // 2. Push items to peer
    for (const item of diff.push) {
      try {
        this.#emitProgress({ phase: 'push', key: item.key, completed, total: totalOps });
        const full = await this.#readItemBytes(item.key);
        const sha256 = sha256Buffer(full);
        const uploadId = crypto.randomBytes(8).toString('hex');
        await peerServer.callPeer(peerId, 'sync.writeBegin', {
          uploadId,
          key: item.key,
          totalSize: full.length,
          sha256,
          backupId,
        });
        for (let pos = 0; pos < full.length; pos += CHUNK_BYTES) {
          const slice = full.subarray(pos, pos + CHUNK_BYTES);
          await peerServer.callPeer(peerId, 'sync.writeChunk', {
            uploadId,
            dataB64: slice.toString('base64'),
          });
        }
        const commitRes = await peerServer.callPeer(peerId, 'sync.writeCommit', { uploadId });
        if (commitRes.applied) {
          results.pushed.push(item.key);
          if (item.category === 'plugins') pluginsUpdatedRemotely = true;
        } else {
          results.skipped.push({ key: item.key, reason: commitRes.reason });
        }
      } catch (err) {
        results.errors.push({ key: item.key, op: 'push', error: err?.message || String(err) });
      }
      completed += 1;
    }

    // 3. Optional pnpm install when plugins changed
    if (installPlugins && pluginsUpdatedLocally) {
      results.pluginInstall = await this.installProfilePlugins().catch(err => ({
        ok: false,
        error: err?.message || String(err),
      }));
    }
    if (installPlugins && pluginsUpdatedRemotely) {
      try {
        results.remotePluginInstall = await peerServer.callPeer(peerId, 'sync.installPlugins', {}, { timeoutMs: 120_000 });
      } catch (err) {
        results.remotePluginInstall = { ok: false, error: err?.message || String(err) };
      }
    }

    this.#emitProgress({ phase: 'done', completed: totalOps, total: totalOps, results });
    return { dryRun: false, direction, categories, diff, results };
  }

  async installProfilePlugins() {
    const profileDir = resolveProfileDir(this.dshHome, this.profile);
    try {
      await fs.stat(path.join(profileDir, 'package.json'));
    } catch {
      return { ok: false, skipped: true, reason: 'No profile package.json found' };
    }
    return await new Promise((resolve) => {
      execFile('pnpm', ['install', '--no-frozen-lockfile'], {
        cwd: profileDir,
        timeout: 120_000,
        windowsHide: true,
        shell: process.platform === 'win32',
      }, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || '').slice(-4000),
          stderr: String(stderr || '').slice(-4000),
          error: err ? (err.message || String(err)) : null,
        });
      });
    });
  }

  async listBackups() {
    const backupsRoot = path.join(this.configStore.multiPcDir, 'backups');
    try {
      const dirs = await fs.readdir(backupsRoot, { withFileTypes: true });
      const out = [];
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const files = await walkCategoryFiles(path.join(backupsRoot, d.name), '');
        out.push({
          id: d.name,
          fileCount: files.length,
          totalBytes: files.reduce((acc, f) => acc + f.size, 0),
        });
      }
      return out.sort((a, b) => b.id.localeCompare(a.id));
    } catch {
      return [];
    }
  }

  async restoreBackup(backupId) {
    assertSafeRelativePath(backupId, { allowEmpty: false });
    const backupDir = path.join(this.configStore.multiPcDir, 'backups', backupId);
    const files = await walkCategoryFiles(backupDir, '');
    if (files.length === 0) {
      throw new Error(`Backup not found or empty: ${backupId}`);
    }
    const restored = [];
    for (const f of files) {
      const key = f.key.replace(/^\/+/, '');
      const { absPath, mode } = this.#resolveTargetForKey(key);
      const buf = await fs.readFile(f.absPath);
      await writeFileAtomic(absPath, buf, { mode });
      restored.push(key);
    }
    return { ok: true, backupId, restoredCount: restored.length, restored };
  }

  registerHandlers(peerServer) {
    peerServer.registerHandler('sync.getManifest', params => this.buildManifest(params?.categories));
    peerServer.registerHandler('sync.readChunk', params => this.readItemChunk(params));
    peerServer.registerHandler('sync.writeBegin', (params) => {
      const { uploadId, key, totalSize, sha256, backupId } = params;
      this.#resolveTargetForKey(key); // validate key eagerly
      this.stagingUploads.set(uploadId, {
        key,
        totalSize,
        sha256,
        backupId: backupId || new Date().toISOString().replace(/[:.]/g, '-'),
        chunks: [],
        received: 0,
      });
      return { ok: true };
    });
    peerServer.registerHandler('sync.writeChunk', ({ uploadId, dataB64 }) => {
      const entry = this.stagingUploads.get(uploadId);
      if (!entry) throw new Error(`Unknown uploadId: ${uploadId}`);
      const buf = Buffer.from(dataB64, 'base64');
      entry.received += buf.length;
      if (entry.received > 256 * 1024 * 1024) {
        this.stagingUploads.delete(uploadId);
        throw new Error('Upload exceeded 256 MiB limit');
      }
      entry.chunks.push(buf);
      return { ok: true, received: entry.received };
    });
    peerServer.registerHandler('sync.writeCommit', async ({ uploadId }) => {
      const entry = this.stagingUploads.get(uploadId);
      if (!entry) throw new Error(`Unknown uploadId: ${uploadId}`);
      this.stagingUploads.delete(uploadId);
      const full = Buffer.concat(entry.chunks);
      if (entry.sha256 && sha256Buffer(full) !== entry.sha256) {
        throw new Error(`SHA-256 verification failed for ${entry.key}`);
      }
      return await this.applyIncomingItem({
        key: entry.key,
        buffer: full,
        backupId: entry.backupId,
      });
    });
    peerServer.registerHandler('sync.installPlugins', () => this.installProfilePlugins());
  }
}
