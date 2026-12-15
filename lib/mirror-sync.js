/**
 * Bidirectional 3-Way Project Mirror Sync Engine.
 * Mirrors a local folder with a remote PC's shared project using a persisted
 * snapshot baseline (`lastSnapshot`) so additions, edits, deletions, and
 * simultaneous conflicting edits are accurately distinguished without data loss.
 */
import fsSync from 'node:fs';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { sha256Buffer, sha256File } from './crypto.js';
import { resolveInsideRoot, toPosixRel, writeFileAtomic } from './paths.js';

const CHUNK_BYTES = 256 * 1024;
const DEFAULT_IGNORE_NAMES = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  'dist',
  'build',
  '.DS_Store',
  'Thumbs.db',
]);

function compileIgnore(lines = []) {
  const rules = [];
  for (const raw of lines) {
    const line = String(raw || '').trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const dirOnly = line.endsWith('/');
    const clean = line.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!clean) continue;
    const escaped = clean
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]');
    rules.push({ re: new RegExp(`(^|/)${escaped}($|/)`), dirOnly });
  }
  return (relPosix, isDir) => {
    for (const r of rules) {
      if (r.dirOnly && !isDir) continue;
      if (r.re.test(relPosix)) return true;
    }
    return false;
  };
}

/**
 * Scan a directory tree into `{ [relPosix]: { sha256, size, mtimeMs } }`.
 */
export async function scanDirectoryTree(rootDir, extraIgnores = []) {
  const files = {};
  let st;
  try {
    st = await fs.stat(rootDir);
  } catch {
    return files;
  }
  if (!st.isDirectory()) return files;

  let gitignoreLines = [];
  try {
    const raw = await fs.readFile(path.join(rootDir, '.gitignore'), 'utf8');
    gitignoreLines = raw.split(/\r?\n/);
  } catch {
    // no .gitignore
  }
  const isIgnored = compileIgnore([...gitignoreLines, ...extraIgnores]);

  const walk = async (dir) => {
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    for (const d of dirents) {
      if (DEFAULT_IGNORE_NAMES.has(d.name)) continue;
      if (d.name.endsWith('.swp') || d.name.endsWith('.tmp')) continue;
      const abs = path.join(dir, d.name);
      const rel = toPosixRel(path.relative(rootDir, abs));
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        if (isIgnored(rel, true)) continue;
        await walk(abs);
      } else if (d.isFile()) {
        if (isIgnored(rel, false)) continue;
        const fst = await fs.stat(abs);
        files[rel] = {
          size: fst.size,
          mtimeMs: fst.mtimeMs,
          sha256: await sha256File(abs),
        };
      }
    }
  };
  await walk(rootDir);
  return files;
}

function conflictFilePath(relPosix, peerTag) {
  const dir = path.posix.dirname(relPosix);
  const base = path.posix.basename(relPosix);
  const dot = base.lastIndexOf('.');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const tag = String(peerTag || 'remote').replace(/[^a-zA-Z0-9_-]+/g, '-');
  const taggedName = dot > 0
    ? `${base.slice(0, dot)}.conflict-${tag}-${stamp}${base.slice(dot)}`
    : `${base}.conflict-${tag}-${stamp}`;
  return dir === '.' ? taggedName : `${dir}/${taggedName}`;
}

export class MirrorSyncService {
  /**
   * @param {{
   *   configStore: import('./config-store.js').ConfigStore,
   *   peerServer: import('./peer-server.js').PeerServer,
   *   logger?: any,
   * }} opts
   */
  constructor(opts) {
    this.configStore = opts.configStore;
    this.peerServer = opts.peerServer;
    this.logger = opts.logger;
    this.watchers = new Map(); // mirrorId -> { watcher, timer }
    this.activeSyncs = new Set();
  }

  registerHandlers(peerServer) {
    peerServer.registerHandler('mirror.scanProject', async ({ projectId, extraIgnores }) => {
      const project = this.configStore.getProject(projectId);
      if (!project) throw new Error(`Shared project not found: ${projectId}`);
      const files = await scanDirectoryTree(project.path, extraIgnores || []);
      return { projectId: project.id, files };
    });
  }

  /**
   * Compute 3-way sync plan between local folder, remote project, and lastSnapshot.
   */
  computePlan({ localFiles, remoteFiles, snapshot = {}, direction = 'both' }) {
    const allPaths = Array.from(new Set([
      ...Object.keys(localFiles),
      ...Object.keys(remoteFiles),
      ...Object.keys(snapshot),
    ])).sort();

    const pull = [];
    const push = [];
    const deleteLocal = [];
    const deleteRemote = [];
    const conflicts = [];

    for (const p of allPaths) {
      // Never auto-propagate conflict copies infinitely unless absent on other side
      const l = localFiles[p];
      const r = remoteFiles[p];
      const b = snapshot[p];

      if (l && r && l.sha256 === r.sha256) continue;

      if (direction === 'pull') {
        if (r && (!l || l.sha256 !== r.sha256)) {
          pull.push({ relPath: p, reason: l ? 'remote-differs' : 'missing-local' });
        } else if (!r && l && b) {
          deleteLocal.push({ relPath: p, reason: 'deleted-remote' });
        }
        continue;
      }

      if (direction === 'push') {
        if (l && (!r || l.sha256 !== r.sha256)) {
          push.push({ relPath: p, reason: r ? 'local-differs' : 'missing-remote' });
        } else if (!l && r && b) {
          deleteRemote.push({ relPath: p, reason: 'deleted-local' });
        }
        continue;
      }

      // Three-way bidirectional ('both')
      const localChanged = Boolean(
        (l && !b) || (!l && b) || (l && b && l.sha256 !== b.sha256),
      );
      const remoteChanged = Boolean(
        (r && !b) || (!r && b) || (r && b && r.sha256 !== b.sha256),
      );

      if (localChanged && !remoteChanged) {
        if (l) push.push({ relPath: p, reason: b ? 'modified-local' : 'added-local' });
        else if (r) deleteRemote.push({ relPath: p, reason: 'deleted-local' });
      } else if (remoteChanged && !localChanged) {
        if (r) pull.push({ relPath: p, reason: b ? 'modified-remote' : 'added-remote' });
        else if (l) deleteLocal.push({ relPath: p, reason: 'deleted-remote' });
      } else if (localChanged && remoteChanged) {
        if (l && r) {
          conflicts.push({ relPath: p, localSha: l.sha256, remoteSha: r.sha256 });
        } else if (l && !r) {
          // Local modified/added, remote deleted -> keep local
          push.push({ relPath: p, reason: 'local-kept-over-delete' });
        } else if (!l && r) {
          // Remote modified/added, local deleted -> keep remote
          pull.push({ relPath: p, reason: 'remote-kept-over-delete' });
        }
      }
    }

    return { pull, push, deleteLocal, deleteRemote, conflicts };
  }

  async #pullRemoteFile(peerId, remoteProjectId, relPath) {
    const chunks = [];
    let offset = 0;
    while (true) {
      const res = await this.peerServer.callPeer(peerId, 'fs.readChunk', {
        projectId: remoteProjectId,
        relPath,
        offset,
        length: CHUNK_BYTES,
      });
      const buf = Buffer.from(res.dataB64, 'base64');
      chunks.push(buf);
      offset += buf.length;
      if (res.eof || buf.length === 0) break;
    }
    return Buffer.concat(chunks);
  }

  async preview(mirrorId, direction = 'both') {
    const mirror = this.configStore.getMirror(mirrorId);
    if (!mirror) throw new Error(`Mirror not found: ${mirrorId}`);
    await fs.mkdir(mirror.localPath, { recursive: true });
    const localFiles = await scanDirectoryTree(mirror.localPath, mirror.ignorePatterns);
    const remote = await this.peerServer.callPeer(mirror.peerId, 'mirror.scanProject', {
      projectId: mirror.remoteProjectId,
      extraIgnores: mirror.ignorePatterns,
    });
    const plan = this.computePlan({
      localFiles,
      remoteFiles: remote.files || {},
      snapshot: mirror.lastSnapshot || {},
      direction,
    });
    return { mirrorId, direction, plan };
  }

  async sync(mirrorId, { direction = 'both' } = {}) {
    if (this.activeSyncs.has(mirrorId)) {
      throw new Error(`Mirror sync already in progress for ${mirrorId}`);
    }
    const mirror = this.configStore.getMirror(mirrorId);
    if (!mirror) throw new Error(`Mirror not found: ${mirrorId}`);

    this.activeSyncs.add(mirrorId);
    try {
      await fs.mkdir(mirror.localPath, { recursive: true });
      const localFiles = await scanDirectoryTree(mirror.localPath, mirror.ignorePatterns);
      const remote = await this.peerServer.callPeer(mirror.peerId, 'mirror.scanProject', {
        projectId: mirror.remoteProjectId,
        extraIgnores: mirror.ignorePatterns,
      });
      const remoteFiles = remote.files || {};
      const plan = this.computePlan({
        localFiles,
        remoteFiles,
        snapshot: mirror.lastSnapshot || {},
        direction,
      });

      const peerInfo = this.configStore.getPeer(mirror.peerId);
      const peerTag = peerInfo?.deviceName || mirror.peerId;
      const summary = {
        pulled: [],
        pushed: [],
        deletedLocal: [],
        deletedRemote: [],
        conflicts: [],
        errors: [],
      };

      for (const item of plan.pull) {
        try {
          const buf = await this.#pullRemoteFile(mirror.peerId, mirror.remoteProjectId, item.relPath);
          const { absPath } = await resolveInsideRoot(mirror.localPath, item.relPath, { allowRoot: false });
          await writeFileAtomic(absPath, buf);
          summary.pulled.push(item.relPath);
        } catch (err) {
          summary.errors.push({ relPath: item.relPath, op: 'pull', error: err?.message || String(err) });
        }
      }

      for (const item of plan.push) {
        try {
          const { absPath } = await resolveInsideRoot(mirror.localPath, item.relPath, { allowRoot: false });
          const buf = await fs.readFile(absPath);
          await this.peerServer.callPeer(mirror.peerId, 'fs.writeFile', {
            projectId: mirror.remoteProjectId,
            relPath: item.relPath,
            content: buf.toString('base64'),
            encoding: 'base64',
            createParents: true,
          });
          summary.pushed.push(item.relPath);
        } catch (err) {
          summary.errors.push({ relPath: item.relPath, op: 'push', error: err?.message || String(err) });
        }
      }

      for (const item of plan.deleteLocal) {
        try {
          const { absPath } = await resolveInsideRoot(mirror.localPath, item.relPath, { allowRoot: false });
          await fs.rm(absPath, { force: true });
          summary.deletedLocal.push(item.relPath);
        } catch (err) {
          summary.errors.push({ relPath: item.relPath, op: 'deleteLocal', error: err?.message || String(err) });
        }
      }

      for (const item of plan.deleteRemote) {
        try {
          await this.peerServer.callPeer(mirror.peerId, 'fs.deletePath', {
            projectId: mirror.remoteProjectId,
            relPath: item.relPath,
            recursive: false,
          });
          summary.deletedRemote.push(item.relPath);
        } catch (err) {
          summary.errors.push({ relPath: item.relPath, op: 'deleteRemote', error: err?.message || String(err) });
        }
      }

      // Preserve conflicts: keep local file intact and save remote copy beside it as <name>.conflict-<peer>-<ts><ext>
      for (const c of plan.conflicts) {
        try {
          const remoteBuf = await this.#pullRemoteFile(mirror.peerId, mirror.remoteProjectId, c.relPath);
          const conflictRel = conflictFilePath(c.relPath, peerTag);
          const { absPath } = await resolveInsideRoot(mirror.localPath, conflictRel, { allowRoot: false });
          await writeFileAtomic(absPath, remoteBuf);
          summary.conflicts.push({
            relPath: c.relPath,
            conflictCopy: conflictRel,
            remoteSha: sha256Buffer(remoteBuf),
          });
        } catch (err) {
          summary.errors.push({ relPath: c.relPath, op: 'conflict', error: err?.message || String(err) });
        }
      }

      // Save updated baseline snapshot of synced state (excluding conflict placeholders)
      const latestLocal = await scanDirectoryTree(mirror.localPath, mirror.ignorePatterns);
      const nextSnapshot = { ...latestLocal };
      for (const c of summary.conflicts) {
        delete nextSnapshot[c.conflictCopy];
        delete nextSnapshot[c.relPath]; // keep unresolved in snapshot so next sync still notices until resolved
      }
      await this.configStore.upsertMirror({
        ...mirror,
        lastSyncAt: new Date().toISOString(),
        lastSnapshot: nextSnapshot,
      });

      return { mirrorId, direction, summary };
    } finally {
      this.activeSyncs.delete(mirrorId);
    }
  }

  refreshWatchers() {
    const mirrors = this.configStore.getMirrors();
    const wantedWatchIds = new Set(mirrors.filter(m => m.mode === 'watch').map(m => m.id));

    for (const [id, rec] of this.watchers.entries()) {
      if (!wantedWatchIds.has(id)) {
        if (rec.timer) clearTimeout(rec.timer);
        try {
          rec.watcher.close();
        } catch {
          // ignore
        }
        this.watchers.delete(id);
      }
    }

    for (const m of mirrors) {
      if (m.mode !== 'watch' || this.watchers.has(m.id)) continue;
      if (!fsSync.existsSync(m.localPath)) continue;
      try {
        const entry = { watcher: null, timer: null };
        const schedule = () => {
          if (this.activeSyncs.has(m.id)) return;
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = setTimeout(() => {
            entry.timer = null;
            if (!this.peerServer.getChannel(m.peerId)) return;
            void this.sync(m.id, { direction: 'both' }).catch((err) => {
              this.logger?.debug?.(`[dsh-multi-pc] Auto-watch sync failed for ${m.id}: ${err?.message || err}`);
            });
          }, 800);
          if (entry.timer.unref) entry.timer.unref();
        };
        entry.watcher = fsSync.watch(m.localPath, { recursive: true }, (_evt, filename) => {
          if (!filename) return;
          const norm = toPosixRel(String(filename));
          if (norm.startsWith('.git/') || norm.includes('/node_modules/') || norm.startsWith('node_modules/')) return;
          schedule();
        });
        entry.watcher.on('error', () => {});
        this.watchers.set(m.id, entry);
      } catch (err) {
        this.logger?.warn?.(`[dsh-multi-pc] Could not watch ${m.localPath}: ${err?.message || err}`);
      }
    }
  }

  dispose() {
    for (const rec of this.watchers.values()) {
      if (rec.timer) clearTimeout(rec.timer);
      try {
        rec.watcher.close();
      } catch {
        // ignore
      }
    }
    this.watchers.clear();
  }
}
