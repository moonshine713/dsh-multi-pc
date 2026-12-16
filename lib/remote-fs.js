/**
 * Contained Remote Project Filesystem, Search, and Git Service.
 * Every operation validates project membership, enforces read-only guards,
 * and checks strict containment inside the project root via resolveInsideRoot.
 */
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { sha256Buffer, sha256File } from './crypto.js';
import { PathContainmentError, resolveInsideRoot, toPosixRel, writeFileAtomic } from './paths.js';

const DEFAULT_IGNORES = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'coverage',
  '.DS_Store',
  'Thumbs.db',
]);

function makeError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Simple .gitignore matcher for fallback pure-Node search and tree walks.
 */
function compileSimpleIgnore(lines) {
  const rules = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const dirOnly = line.endsWith('/');
    const clean = line.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!clean) continue;
    const escaped = clean
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]');
    const re = new RegExp(`(^|/)${escaped}($|/)`);
    rules.push({ re, dirOnly });
  }
  return (relPosix, isDir) => {
    for (const r of rules) {
      if (r.dirOnly && !isDir) continue;
      if (r.re.test(relPosix)) return true;
    }
    return false;
  };
}

async function loadProjectIgnore(rootDir) {
  try {
    const txt = await fs.readFile(path.join(rootDir, '.gitignore'), 'utf8');
    return compileSimpleIgnore(txt.split(/\r?\n/));
  } catch {
    return () => false;
  }
}

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export class RemoteFsService {
  /**
   * @param {{ configStore: import('./config-store.js').ConfigStore, logger?: any }} opts
   */
  constructor(opts) {
    this.configStore = opts.configStore;
    this.logger = opts.logger;
  }

  async #requireProject(projectId, { write = false } = {}) {
    await this.configStore.refreshDiscoveredProjects();
    const project = this.configStore.getProject(projectId);
    if (!project) {
      throw makeError(`Shared project not found: ${projectId}`, 'E_PROJECT_NOT_FOUND');
    }
    let st;
    try {
      st = await fs.stat(project.path);
    } catch {
      throw makeError(`Project directory does not exist on disk: ${project.path}`, 'E_PROJECT_MISSING');
    }
    if (!st.isDirectory()) {
      throw makeError(`Project path is not a directory: ${project.path}`, 'E_NOT_DIR');
    }
    if (write && project.readOnly) {
      throw makeError(`Project "${project.name}" is marked read-only`, 'E_READ_ONLY');
    }
    return project;
  }

  async listProjects() {
    await this.configStore.refreshDiscoveredProjects();
    const projects = this.configStore.getSharedProjects();
    const out = [];
    for (const p of projects) {
      let exists = false;
      try {
        const st = await fs.stat(p.path);
        exists = st.isDirectory();
      } catch {
        exists = false;
      }
      out.push({
        id: p.id,
        workspaceId: p.workspaceId || null,
        name: p.name,
        path: p.path,
        readOnly: Boolean(p.readOnly),
        exists,
        platform: process.platform,
      });
    }
    return out;
  }

  async listDir({ projectId, relPath = '', depth = 1, includeHidden = false, maxEntries = 5000 } = {}) {
    const project = await this.#requireProject(projectId);
    const { absPath, relPosix } = await resolveInsideRoot(project.path, relPath, { allowRoot: true });
    const stat = await fs.lstat(absPath);
    if (!stat.isDirectory()) {
      throw makeError(`Not a directory: ${relPosix || '.'}`, 'E_NOT_DIR');
    }

    const entries = [];
    const maxD = Math.max(1, Math.min(Number(depth) || 1, 5));

    const walk = async (dirAbs, dirRel, curDepth) => {
      if (entries.length >= maxEntries) return;
      const dirents = await fs.readdir(dirAbs, { withFileTypes: true });
      dirents.sort((a, b) => {
        const ad = a.isDirectory() ? 0 : 1;
        const bd = b.isDirectory() ? 0 : 1;
        if (ad !== bd) return ad - bd;
        return a.name.localeCompare(b.name);
      });
      for (const d of dirents) {
        if (entries.length >= maxEntries) break;
        if (!includeHidden && d.name.startsWith('.')) continue;
        if (d.name === 'node_modules' || d.name === '.git') {
          if (curDepth > 1 || d.name === '.git') {
            // Show top-level node_modules as a collapsed folder if visible, skip recursing into it
          }
        }
        const childRel = dirRel ? `${dirRel}/${d.name}` : d.name;
        const childAbs = path.join(dirAbs, d.name);
        let type = 'file';
        let size = 0;
        let mtimeMs = 0;
        try {
          const lst = await fs.lstat(childAbs);
          if (lst.isSymbolicLink()) {
            try {
              // Verify symlink does not escape project root
              await resolveInsideRoot(project.path, childRel, { allowRoot: false });
              const targetStat = await fs.stat(childAbs);
              type = targetStat.isDirectory() ? 'dir' : 'file';
              size = targetStat.size;
              mtimeMs = targetStat.mtimeMs;
            } catch {
              type = 'symlink-outside';
            }
          } else if (lst.isDirectory()) {
            type = 'dir';
            mtimeMs = lst.mtimeMs;
          } else {
            type = 'file';
            size = lst.size;
            mtimeMs = lst.mtimeMs;
          }
        } catch {
          continue;
        }
        if (type === 'symlink-outside') continue;
        entries.push({
          name: d.name,
          relPath: childRel,
          type,
          size,
          mtimeMs,
        });
        if (type === 'dir' && curDepth < maxD && d.name !== 'node_modules' && d.name !== '.git') {
          await walk(childAbs, childRel, curDepth + 1);
        }
      }
    };

    await walk(absPath, relPosix, 1);
    return {
      projectId: project.id,
      relPath: relPosix,
      entries,
      truncated: entries.length >= maxEntries,
    };
  }

  async stat({ projectId, relPath = '' } = {}) {
    const project = await this.#requireProject(projectId);
    const { absPath, relPosix } = await resolveInsideRoot(project.path, relPath, { allowRoot: true });
    try {
      const st = await fs.stat(absPath);
      const type = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
      const out = {
        exists: true,
        relPath: relPosix,
        type,
        size: st.size,
        mtimeMs: st.mtimeMs,
      };
      if (type === 'file' && st.size <= 32 * 1024 * 1024) {
        out.sha256 = await sha256File(absPath);
      }
      return out;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { exists: false, relPath: relPosix, type: null, size: 0, mtimeMs: 0 };
      }
      throw err;
    }
  }

  async readFile({ projectId, relPath, offset = 1, limit = 0, maxBytes = 1024 * 1024, encoding = 'utf8' } = {}) {
    const project = await this.#requireProject(projectId);
    const { absPath, relPosix } = await resolveInsideRoot(project.path, relPath, { allowRoot: false });
    const st = await fs.stat(absPath);
    if (!st.isFile()) {
      throw makeError(`Not a regular file: ${relPosix}`, 'E_NOT_FILE');
    }

    const cap = Math.max(1024, Math.min(Number(maxBytes) || 1024 * 1024, 16 * 1024 * 1024));
    const buf = await fs.readFile(absPath);
    const fullSha = sha256Buffer(buf);

    if (encoding === 'base64') {
      const slice = buf.length > cap ? buf.subarray(0, cap) : buf;
      return {
        relPath: relPosix,
        encoding: 'base64',
        isBinary: isBinaryBuffer(buf),
        content: slice.toString('base64'),
        size: buf.length,
        mtimeMs: st.mtimeMs,
        sha256: fullSha,
        truncated: buf.length > cap,
      };
    }

    if (isBinaryBuffer(buf)) {
      return {
        relPath: relPosix,
        encoding: 'binary',
        isBinary: true,
        content: '',
        size: buf.length,
        mtimeMs: st.mtimeMs,
        sha256: fullSha,
        lineCount: 0,
        truncated: false,
      };
    }

    let text = buf.toString('utf8');
    let truncated = false;
    if (buf.length > cap && !(offset > 1 || limit > 0)) {
      text = buf.subarray(0, cap).toString('utf8');
      truncated = true;
    }

    const allLines = text.split(/\r?\n/);
    const totalLines = allLines.length;
    const startLine = Math.max(1, Number(offset) || 1);
    const lineLimit = Number(limit) > 0 ? Number(limit) : 0;
    let outText = text;
    let endLine = totalLines;

    if (startLine > 1 || lineLimit > 0) {
      const sliceEnd = lineLimit > 0 ? Math.min(totalLines, startLine - 1 + lineLimit) : totalLines;
      outText = allLines.slice(startLine - 1, sliceEnd).join('\n');
      endLine = sliceEnd;
      truncated = truncated || sliceEnd < totalLines;
    }
    if (Buffer.byteLength(outText, 'utf8') > cap) {
      outText = Buffer.from(outText, 'utf8').subarray(0, cap).toString('utf8');
      truncated = true;
    }

    return {
      relPath: relPosix,
      encoding: 'utf8',
      isBinary: false,
      content: outText,
      size: buf.length,
      mtimeMs: st.mtimeMs,
      sha256: fullSha,
      lineCount: totalLines,
      startLine,
      endLine,
      truncated,
    };
  }

  async readChunk({ projectId, relPath, offset = 0, length = 256 * 1024 } = {}) {
    const project = await this.#requireProject(projectId);
    const { absPath, relPosix } = await resolveInsideRoot(project.path, relPath, { allowRoot: false });
    const handle = await fs.open(absPath, 'r');
    try {
      const st = await handle.stat();
      if (!st.isFile()) throw makeError(`Not a file: ${relPosix}`, 'E_NOT_FILE');
      const len = Math.min(Math.max(1, Number(length) || 256 * 1024), 4 * 1024 * 1024);
      const pos = Math.max(0, Number(offset) || 0);
      const buf = Buffer.allocUnsafe(Math.min(len, Math.max(0, st.size - pos)));
      const { bytesRead } = buf.length > 0 ? await handle.read(buf, 0, buf.length, pos) : { bytesRead: 0 };
      const chunk = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
      return {
        relPath: relPosix,
        offset: pos,
        bytesRead,
        totalSize: st.size,
        eof: pos + bytesRead >= st.size,
        dataB64: chunk.toString('base64'),
      };
    } finally {
      await handle.close();
    }
  }

  async writeFile({ projectId, relPath, content, encoding = 'utf8', expectedSha256, createParents = true } = {}) {
    const project = await this.#requireProject(projectId, { write: true });
    const { absPath, relPosix } = await resolveInsideRoot(project.path, relPath, { allowRoot: false });

    if (expectedSha256 !== undefined && expectedSha256 !== null) {
      let currentSha = null;
      try {
        currentSha = await sha256File(absPath);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      if (currentSha !== expectedSha256) {
        throw makeError(
          `File ${relPosix} changed on disk (expected sha256 ${expectedSha256}, found ${currentSha})`,
          'E_CONFLICT',
        );
      }
    }

    if (!createParents) {
      await fs.stat(path.dirname(absPath));
    }

    const buf = encoding === 'base64'
      ? Buffer.from(String(content ?? ''), 'base64')
      : Buffer.from(String(content ?? ''), 'utf8');

    await writeFileAtomic(absPath, buf);
    const st = await fs.stat(absPath);
    return {
      relPath: relPosix,
      size: st.size,
      mtimeMs: st.mtimeMs,
      sha256: sha256Buffer(buf),
    };
  }

  async editFile({ projectId, relPath, oldText, newText, replaceAll = false, expectedSha256 } = {}) {
    const project = await this.#requireProject(projectId, { write: true });
    const { absPath, relPosix } = await resolveInsideRoot(project.path, relPath, { allowRoot: false });

    if (typeof oldText !== 'string' || oldText.length === 0) {
      throw makeError('oldText must be a non-empty string', 'E_INVALID_ARGS');
    }
    if (typeof newText !== 'string') {
      throw makeError('newText must be a string', 'E_INVALID_ARGS');
    }

    const raw = await fs.readFile(absPath);
    if (isBinaryBuffer(raw)) {
      throw makeError(`Cannot edit binary file: ${relPosix}`, 'E_BINARY_FILE');
    }
    const shaBefore = sha256Buffer(raw);
    if (expectedSha256 && shaBefore !== expectedSha256) {
      throw makeError(`Conflict editing ${relPosix}: file changed on disk`, 'E_CONFLICT');
    }

    const text = raw.toString('utf8');
    // Normalize CRLF check smoothly if exact match fails only on line endings
    let searchTarget = oldText;
    let replacementText = newText;
    if (!text.includes(searchTarget) && text.includes('\r\n') && !oldText.includes('\r\n')) {
      const crlfOld = oldText.replace(/\n/g, '\r\n');
      if (text.includes(crlfOld)) {
        searchTarget = crlfOld;
        replacementText = newText.replace(/\r?\n/g, '\r\n');
      }
    }

    const parts = text.split(searchTarget);
    const occurrences = parts.length - 1;
    if (occurrences === 0) {
      throw makeError(`oldText was not found in ${relPosix}`, 'E_NO_MATCH');
    }
    if (occurrences > 1 && !replaceAll) {
      throw makeError(
        `oldText matched ${occurrences} times in ${relPosix}; include more context or set replaceAll=true`,
        'E_AMBIGUOUS_MATCH',
      );
    }

    let updated;
    let replacements;
    if (replaceAll) {
      updated = parts.join(replacementText);
      replacements = occurrences;
    } else {
      const idx = text.indexOf(searchTarget);
      updated = text.slice(0, idx) + replacementText + text.slice(idx + searchTarget.length);
      replacements = 1;
    }

    const outBuf = Buffer.from(updated, 'utf8');
    await writeFileAtomic(absPath, outBuf);
    const st = await fs.stat(absPath);
    return {
      relPath: relPosix,
      replacements,
      sha256Before: shaBefore,
      sha256After: sha256Buffer(outBuf),
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
  }

  async mkdir({ projectId, relPath } = {}) {
    const project = await this.#requireProject(projectId, { write: true });
    const { absPath, relPosix } = await resolveInsideRoot(project.path, relPath, { allowRoot: false });
    await fs.mkdir(absPath, { recursive: true });
    return { ok: true, relPath: relPosix };
  }

  async deletePath({ projectId, relPath, recursive = false } = {}) {
    const project = await this.#requireProject(projectId, { write: true });
    const { absPath, relPosix } = await resolveInsideRoot(project.path, relPath, { allowRoot: false });
    const st = await fs.lstat(absPath);
    if (st.isDirectory() && !recursive) {
      const entries = await fs.readdir(absPath);
      if (entries.length > 0) {
        throw makeError(`Directory ${relPosix} is not empty; pass recursive=true`, 'E_DIR_NOT_EMPTY');
      }
    }
    await fs.rm(absPath, { recursive: Boolean(recursive), force: false });
    return { ok: true, relPath: relPosix };
  }

  async renamePath({ projectId, fromPath, toPath } = {}) {
    const project = await this.#requireProject(projectId, { write: true });
    const src = await resolveInsideRoot(project.path, fromPath, { allowRoot: false });
    const dst = await resolveInsideRoot(project.path, toPath, { allowRoot: false });
    await fs.mkdir(path.dirname(dst.absPath), { recursive: true });
    await fs.rename(src.absPath, dst.absPath);
    return { ok: true, fromPath: src.relPosix, toPath: dst.relPosix };
  }

  async searchFiles({
    projectId,
    query,
    isRegex = false,
    caseSensitive = false,
    relPath = '',
    maxResults = 200,
  } = {}) {
    if (typeof query !== 'string' || query.length === 0) {
      throw makeError('Search query must be a non-empty string', 'E_INVALID_ARGS');
    }
    const project = await this.#requireProject(projectId);
    const { absPath, relPosix, rootReal } = await resolveInsideRoot(project.path, relPath, { allowRoot: true });
    const cap = Math.max(1, Math.min(Number(maxResults) || 200, 1000));

    // Try ripgrep first for speed; fallback cleanly to Node walker
    try {
      const rgRes = await this.#searchWithRipgrep(absPath, rootReal, { query, isRegex, caseSensitive, cap });
      if (rgRes) return { projectId: project.id, relPath: relPosix, ...rgRes };
    } catch {
      // Fallback to Node search
    }

    const matches = await this.#searchWithNode(absPath, rootReal, { query, isRegex, caseSensitive, cap });
    return {
      projectId: project.id,
      relPath: relPosix,
      matches,
      truncated: matches.length >= cap,
      engine: 'node',
    };
  }

  async #searchWithRipgrep(searchAbs, rootReal, { query, isRegex, caseSensitive, cap }) {
    const args = ['--json', '--max-count', '50', '--max-filesize', '2M'];
    if (!isRegex) args.push('--fixed-strings');
    if (!caseSensitive) args.push('--ignore-case');
    args.push('--', query, searchAbs);

    return await new Promise((resolve) => {
      execFile('rg', args, { maxBuffer: 8 * 1024 * 1024, timeout: 10_000, windowsHide: true }, (err, stdout) => {
        if (err && err.code === 'ENOENT') {
          resolve(null);
          return;
        }
        // rg returns code 1 when no matches are found
        if (err && err.code !== 1 && !stdout) {
          resolve(null);
          return;
        }
        const matches = [];
        const lines = String(stdout || '').split(/\r?\n/);
        for (const line of lines) {
          if (!line) continue;
          try {
            const evt = JSON.parse(line);
            if (evt.type !== 'match') continue;
            const fileAbs = evt.data?.path?.text;
            if (!fileAbs) continue;
            const rel = toPosixRel(path.relative(rootReal, fileAbs));
            if (rel.startsWith('..')) continue;
            matches.push({
              relPath: rel,
              line: evt.data.line_number,
              text: String(evt.data.lines?.text || '').replace(/\r?\n$/, '').slice(0, 300),
            });
            if (matches.length >= cap) break;
          } catch {
            // ignore parse glitch
          }
        }
        resolve({ matches, truncated: matches.length >= cap, engine: 'rg' });
      });
    });
  }

  async #searchWithNode(searchAbs, rootReal, { query, isRegex, caseSensitive, cap }) {
    const isIgnored = await loadProjectIgnore(rootReal);
    const flags = caseSensitive ? '' : 'i';
    const regex = isRegex
      ? new RegExp(query, flags)
      : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);

    const matches = [];
    const walk = async (dirAbs) => {
      if (matches.length >= cap) return;
      let entries;
      try {
        entries = await fs.readdir(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (matches.length >= cap) break;
        if (DEFAULT_IGNORES.has(entry.name)) continue;
        const full = path.join(dirAbs, entry.name);
        const rel = toPosixRel(path.relative(rootReal, full));
        if (isIgnored(rel, entry.isDirectory())) continue;

        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          await walk(full);
          continue;
        }
        if (!entry.isFile()) continue;

        let st;
        try {
          st = await fs.stat(full);
        } catch {
          continue;
        }
        if (st.size > 2 * 1024 * 1024) continue;
        let buf;
        try {
          buf = await fs.readFile(full);
        } catch {
          continue;
        }
        if (isBinaryBuffer(buf)) continue;
        const text = buf.toString('utf8');
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) {
            matches.push({
              relPath: rel,
              line: i + 1,
              text: lines[i].slice(0, 300),
            });
            if (matches.length >= cap) break;
          }
        }
      }
    };

    const st = await fs.stat(searchAbs);
    if (st.isFile()) {
      const buf = await fs.readFile(searchAbs);
      if (!isBinaryBuffer(buf)) {
        const rel = toPosixRel(path.relative(rootReal, searchAbs));
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) {
            matches.push({ relPath: rel, line: i + 1, text: lines[i].slice(0, 300) });
            if (matches.length >= cap) break;
          }
        }
      }
    } else {
      await walk(searchAbs);
    }
    return matches;
  }

  async gitInfo({ projectId, action = 'status', args = [] } = {}) {
    const project = await this.#requireProject(projectId);
    const { rootReal } = await resolveInsideRoot(project.path, '', { allowRoot: true });
    const safeArgs = Array.isArray(args)
      ? args.filter(a => typeof a === 'string' && !a.includes('\0') && a.length < 256).slice(0, 12)
      : [];

    let gitArgs;
    switch (action) {
      case 'status':
        gitArgs = ['status', '--porcelain=v1', '-b', ...safeArgs];
        break;
      case 'diff':
        gitArgs = ['diff', ...safeArgs];
        break;
      case 'log':
        gitArgs = ['log', '-n', '20', '--oneline', ...safeArgs];
        break;
      case 'branch':
        gitArgs = ['branch', '-vv', ...safeArgs];
        break;
      default:
        throw makeError(`Unsupported git action: ${action}`, 'E_INVALID_ARGS');
    }

    return await new Promise((resolve, reject) => {
      execFile('git', gitArgs, { cwd: rootReal, maxBuffer: 4 * 1024 * 1024, timeout: 15_000, windowsHide: true }, (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT') {
          reject(makeError('git is not installed on this machine', 'E_NO_GIT'));
          return;
        }
        resolve({
          projectId: project.id,
          action,
          exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      });
    });
  }

  registerHandlers(peerServer) {
    peerServer.registerHandler('fs.listProjects', () => this.listProjects());
    peerServer.registerHandler('fs.listDir', params => this.listDir(params));
    peerServer.registerHandler('fs.stat', params => this.stat(params));
    peerServer.registerHandler('fs.readFile', params => this.readFile(params));
    peerServer.registerHandler('fs.readChunk', params => this.readChunk(params));
    peerServer.registerHandler('fs.writeFile', params => this.writeFile(params));
    peerServer.registerHandler('fs.editFile', params => this.editFile(params));
    peerServer.registerHandler('fs.mkdir', params => this.mkdir(params));
    peerServer.registerHandler('fs.deletePath', params => this.deletePath(params));
    peerServer.registerHandler('fs.renamePath', params => this.renamePath(params));
    peerServer.registerHandler('fs.searchFiles', params => this.searchFiles(params));
    peerServer.registerHandler('fs.gitInfo', params => this.gitInfo(params));
  }
}

export { PathContainmentError };
