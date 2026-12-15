/**
 * DSH "Sync Everything" Engine:
 * Synchronizes sessions, plugins (+ local plugin tarballs + cordis.patch.yml + pnpm-workspace.yaml),
 * skills, settings/storages, and credentials/API keys over the E2EE peer link.
 * Creates timestamped pre-overwrite backups in <DSH_HOME>/multi-pc/backups/<id>
 * and never syncs machine-private keys or volatile caches.
 */
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { sha256Buffer, sha256File } from './crypto.js';
import { assertSafeRelativePath, resolveMultiPcDir, resolveProfileDir, toPosixRel, writeFileAtomic } from './paths.js';

export const SYNC_CATEGORIES = ['sessions', 'plugins', 'skills', 'settings', 'credentials'];
const CHUNK_BYTES = 256 * 1024;
const PLUGIN_INSTALL_TIMEOUT_MS = 240_000;

const SYMMETRIC_MERGE_KEYS = new Set([
  'credentials/.credentials.yaml',
  'plugins/package.json',
  'plugins/cordis.patch.yml',
  'plugins/pnpm-workspace.yaml',
  'settings/storages/workspace.json',
]);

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

function unquoteYamlKey(raw) {
  const s = String(raw || '').trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    return s.slice(1, -1);
  }
  return s;
}

function isEmptyYamlScalar(val) {
  const s = String(val || '').trim();
  return s === '' || s === '""' || s === "''" || s === 'null' || s === '~' || s === '{}';
}

/**
 * Return true for credential records that are strictly machine-local (never synced or overwritten).
 * @param {string} rawKey
 * @returns {boolean}
 */
export function isMachineLocalCredentialRecord(rawKey) {
  const k = unquoteYamlKey(rawKey);
  return k === 'client-connection/browser-session'
    || k === 'client-remote-connection/browser-session'
    || k === 'deepseek-account-platform/device'
    || k.startsWith('host-authentication-token/');
}

function parseTopLevelYamlSections(rawText) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  let current = null;

  for (const line of lines) {
    const topMatch = line.match(/^(['"][^'"]+['"]|[^\s#-:][^:]*?)\s*:(?:\s*(.*))?$/);
    if (topMatch) {
      if (current) sections.push(current);
      const rawKey = topMatch[1];
      current = {
        key: rawKey,
        normKey: unquoteYamlKey(rawKey),
        headerLine: line,
        inlineValue: (topMatch[2] ?? '').trim(),
        childLines: [],
      };
    } else if (current) {
      current.childLines.push(line);
    }
  }
  if (current) sections.push(current);

  for (const s of sections) {
    while (s.childLines.length > 0 && s.childLines[s.childLines.length - 1].trim() === '') {
      s.childLines.pop();
    }
  }
  return sections;
}

function parseYamlChildMap(childLines) {
  let baseIndent = null;
  for (const line of childLines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const m = line.match(/^([ \t]+)/);
    if (m) {
      baseIndent = m[1];
      break;
    }
    return null;
  }
  if (!baseIndent) return [];

  const entries = [];
  let current = null;
  for (const line of childLines) {
    if (line.startsWith(baseIndent) && !/^[ \t]/.test(line.slice(baseIndent.length))) {
      const rest = line.slice(baseIndent.length);
      if (rest.startsWith('-')) {
        return null; // list, not map
      }
      const m = rest.match(/^(['"][^'"]+['"]|[^\s#:][^:]*?)\s*:(?:\s*(.*))?$/);
      if (m) {
        if (current) entries.push(current);
        current = {
          normKey: unquoteYamlKey(m[1]),
          inlineValue: (m[2] ?? '').trim(),
          lines: [line],
        };
        continue;
      }
    }
    if (current) {
      current.lines.push(line);
    }
  }
  if (current) entries.push(current);
  for (const e of entries) {
    while (e.lines.length > 1 && e.lines[e.lines.length - 1].trim() === '') {
      e.lines.pop();
    }
  }
  return entries;
}

function serializeYamlSections(sections) {
  const out = [];
  for (const sec of sections) {
    if (sec.renderedLines) {
      out.push(...sec.renderedLines);
    } else {
      out.push(sec.headerLine, ...sec.childLines);
    }
  }
  const joined = out.join('\n').trimEnd();
  return joined ? `${joined}\n` : '';
}

/**
 * Strip machine-local records from `.credentials.yaml` so portable API refs & account tokens sync safely.
 * @param {string} rawText
 * @returns {string}
 */
export function exportPortableCredentialsYaml(rawText) {
  if (!rawText || !rawText.trim()) return '';
  const sections = parseTopLevelYamlSections(rawText);
  if (sections.length === 0) return String(rawText).replace(/\r\n/g, '\n').trimEnd() + '\n';

  const kept = [];
  for (const sec of sections) {
    if (sec.normKey === 'records') {
      if (sec.inlineValue === '{}') continue;
      const entries = parseYamlChildMap(sec.childLines);
      if (!entries) {
        kept.push(sec);
        continue;
      }
      const portableEntries = entries.filter(e => !isMachineLocalCredentialRecord(e.normKey));
      if (portableEntries.length === 0) continue;
      kept.push({
        ...sec,
        renderedLines: ['records:', ...portableEntries.flatMap(e => e.lines)],
      });
    } else if (sec.normKey === 'refs') {
      if (sec.inlineValue === '{}') continue;
      const entries = parseYamlChildMap(sec.childLines);
      if (entries && entries.length === 0) continue;
      kept.push(sec);
    } else {
      kept.push(sec);
    }
  }
  return serializeYamlSections(kept);
}

/**
 * Merge incoming `.credentials.yaml` into local `.credentials.yaml`:
 * - Always preserves local machine-local records (browser-session, host-authentication-token, device)
 * - Unions `refs:` API keys (never deletes local keys missing from remote; ignores empty remote placeholders)
 * - Merges portable `records:` (e.g., deepseek-account-platform/default)
 * @param {string} localText
 * @param {string} remoteText
 * @param {{ preferLocal?: boolean }} [opts]
 * @returns {string}
 */
export function mergeCredentialsYaml(localText, remoteText, { preferLocal = false } = {}) {
  if (!localText || !localText.trim()) return exportPortableCredentialsYaml(remoteText);
  if (!remoteText || !remoteText.trim()) return String(localText).replace(/\r\n/g, '\n').trimEnd() + '\n';

  const localSections = parseTopLevelYamlSections(localText);
  const remoteSections = parseTopLevelYamlSections(remoteText);
  if (localSections.length === 0) return exportPortableCredentialsYaml(remoteText);

  const localByKey = new Map(localSections.map(s => [s.normKey, s]));
  const remoteByKey = new Map(remoteSections.map(s => [s.normKey, s]));

  // Merge records
  const mergedRecords = new Map();
  const localRecSec = localByKey.get('records');
  if (localRecSec && localRecSec.inlineValue !== '{}') {
    for (const e of parseYamlChildMap(localRecSec.childLines) || []) {
      mergedRecords.set(e.normKey, e);
    }
  }
  const remoteRecSec = remoteByKey.get('records');
  if (remoteRecSec && remoteRecSec.inlineValue !== '{}') {
    for (const e of parseYamlChildMap(remoteRecSec.childLines) || []) {
      if (isMachineLocalCredentialRecord(e.normKey)) continue;
      if (!mergedRecords.has(e.normKey) || !preferLocal) {
        mergedRecords.set(e.normKey, e);
      }
    }
  }

  // Merge refs (union; never wipe existing keys or overwrite with empty placeholders)
  const mergedRefs = new Map();
  const localRefsSec = localByKey.get('refs');
  if (localRefsSec && localRefsSec.inlineValue !== '{}') {
    for (const e of parseYamlChildMap(localRefsSec.childLines) || []) {
      mergedRefs.set(e.normKey, e);
    }
  }
  const remoteRefsSec = remoteByKey.get('refs');
  if (remoteRefsSec && remoteRefsSec.inlineValue !== '{}') {
    for (const e of parseYamlChildMap(remoteRefsSec.childLines) || []) {
      const isRemoteEmpty = isEmptyYamlScalar(e.inlineValue) && e.lines.length === 1;
      if (!mergedRefs.has(e.normKey)) {
        if (!isRemoteEmpty) mergedRefs.set(e.normKey, e);
      } else if (!preferLocal && !isRemoteEmpty) {
        mergedRefs.set(e.normKey, e);
      }
    }
  }

  const outSections = [];
  const seen = new Set();

  for (const sec of localSections) {
    seen.add(sec.normKey);
    if (sec.normKey === 'records') {
      if (mergedRecords.size > 0) {
        outSections.push({
          normKey: 'records',
          renderedLines: ['records:', ...Array.from(mergedRecords.values()).flatMap(e => e.lines)],
        });
      }
    } else if (sec.normKey === 'refs') {
      if (mergedRefs.size > 0) {
        outSections.push({
          normKey: 'refs',
          renderedLines: ['refs:', ...Array.from(mergedRefs.values()).flatMap(e => e.lines)],
        });
      }
    } else if (sec.normKey === 'version') {
      outSections.push(sec);
    } else {
      const rem = remoteByKey.get(sec.normKey);
      outSections.push(!preferLocal && rem ? rem : sec);
    }
  }

  for (const rem of remoteSections) {
    if (seen.has(rem.normKey)) continue;
    seen.add(rem.normKey);
    if (rem.normKey === 'records') {
      if (mergedRecords.size > 0) {
        outSections.push({
          normKey: 'records',
          renderedLines: ['records:', ...Array.from(mergedRecords.values()).flatMap(e => e.lines)],
        });
      }
    } else if (rem.normKey === 'refs') {
      if (mergedRefs.size > 0) {
        outSections.push({
          normKey: 'refs',
          renderedLines: ['refs:', ...Array.from(mergedRefs.values()).flatMap(e => e.lines)],
        });
      }
    } else {
      outSections.push(rem);
    }
  }

  return serializeYamlSections(outSections);
}

/**
 * Merge `pnpm-workspace.yaml` across PCs:
 * - Unions list entries (`packages`, `minimumReleaseAgeExclude`)
 * - Merges map entries (`allowBuilds`)
 * - Preserves scalar settings (`nodeLinker`, `autoInstallPeers`, etc.)
 * @param {string} localText
 * @param {string} remoteText
 * @param {{ preferLocal?: boolean }} [opts]
 * @returns {string}
 */
export function mergePnpmWorkspaceYaml(localText, remoteText, { preferLocal = false } = {}) {
  if (!localText || !localText.trim()) return String(remoteText || '').replace(/\r\n/g, '\n').trimEnd() + '\n';
  if (!remoteText || !remoteText.trim()) return String(localText).replace(/\r\n/g, '\n').trimEnd() + '\n';

  const localSections = parseTopLevelYamlSections(localText);
  const remoteSections = parseTopLevelYamlSections(remoteText);
  if (localSections.length === 0) return String(remoteText).replace(/\r\n/g, '\n').trimEnd() + '\n';

  const remoteByKey = new Map(remoteSections.map(s => [s.normKey, s]));
  const isListSection = sec => sec.childLines.some(l => /^\s+-\s+/.test(l));
  const extractListItems = sec => sec.childLines.filter(l => /^\s+-\s+/.test(l));

  const mergeSection = (localSec, remoteSec) => {
    if (!remoteSec) return localSec;
    if (!localSec) return remoteSec;
    if (isListSection(localSec) || isListSection(remoteSec)) {
      const seenItems = new Set();
      const items = [];
      for (const line of [...extractListItems(localSec), ...extractListItems(remoteSec)]) {
        const norm = line.trim();
        if (!seenItems.has(norm)) {
          seenItems.add(norm);
          items.push(line);
        }
      }
      return { normKey: localSec.normKey, renderedLines: [`${localSec.key}:`, ...items] };
    }
    const localMap = localSec.childLines.length > 0 ? parseYamlChildMap(localSec.childLines) : null;
    const remoteMap = remoteSec.childLines.length > 0 ? parseYamlChildMap(remoteSec.childLines) : null;
    if ((localMap && localMap.length > 0) || (remoteMap && remoteMap.length > 0)) {
      const merged = new Map();
      for (const e of localMap || []) merged.set(e.normKey, e);
      for (const e of remoteMap || []) {
        if (!merged.has(e.normKey) || !preferLocal) merged.set(e.normKey, e);
      }
      return {
        normKey: localSec.normKey,
        renderedLines: [`${localSec.key}:`, ...Array.from(merged.values()).flatMap(e => e.lines)],
      };
    }
    return preferLocal ? localSec : remoteSec;
  };

  const out = [];
  const seen = new Set();
  for (const sec of localSections) {
    seen.add(sec.normKey);
    out.push(mergeSection(sec, remoteByKey.get(sec.normKey)));
  }
  for (const rem of remoteSections) {
    if (seen.has(rem.normKey)) continue;
    seen.add(rem.normKey);
    out.push(rem);
  }
  return serializeYamlSections(out);
}

function isGitDepSpec(spec) {
  if (typeof spec !== 'string') return false;
  const s = spec.trim().toLowerCase();
  return s.startsWith('github:')
    || s.startsWith('gitlab:')
    || s.startsWith('bitbucket:')
    || s.startsWith('git+')
    || s.startsWith('git://')
    || /\.git(?:#.*)?$/.test(s);
}

function shouldKeepExistingDepSpec(existingSpec, incomingSpec, preferLocal) {
  if (!existingSpec) return false;
  if (isGitDepSpec(incomingSpec) && !isGitDepSpec(existingSpec)) return true;
  if (preferLocal && !isGitDepSpec(existingSpec)) return true;
  return false;
}

async function isRegularFile(filePath) {
  try {
    const st = await fs.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve how to invoke pnpm cleanly even on Windows PCs without global pnpm on PATH,
 * preferring DSH's bundled Node + pnpm.mjs runtime under `<dshHome>/dsh-runtimes`.
 * @param {string} dshHome
 * @returns {Promise<{ command: string, argsPrefix: string[], envPatch: Record<string, string>, shell: boolean, source: string }>}
 */
export async function resolvePnpmInvocation(dshHome) {
  const runtimesRoot = path.join(path.resolve(dshHome || ''), 'dsh-runtimes');
  const candidates = ['dsh-next-primary-runtime'];
  try {
    const dirents = await fs.readdir(runtimesRoot, { withFileTypes: true });
    const extra = dirents.filter(d => d.isDirectory() && d.name !== 'dsh-next-primary-runtime').map(d => d.name).sort();
    candidates.push(...extra);
  } catch {
    // no dsh-runtimes directory
  }

  for (const rtName of candidates) {
    const rtDir = path.join(runtimesRoot, rtName);
    const pnpmScript = path.join(rtDir, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs');
    if (!(await isRegularFile(pnpmScript))) continue;

    const nodeCandidates = process.platform === 'win32'
      ? [
          path.join(rtDir, 'dependencies', 'node', 'bin', 'node.exe'),
          path.join(rtDir, 'dependencies', 'node', 'node.exe'),
        ]
      : [
          path.join(rtDir, 'dependencies', 'node', 'bin', 'node'),
          path.join(rtDir, 'dependencies', 'node', 'node'),
        ];

    for (const nodeBin of nodeCandidates) {
      if (await isRegularFile(nodeBin)) {
        const curPath = process.env.PATH || '';
        return {
          command: nodeBin,
          argsPrefix: [pnpmScript],
          envPatch: { PATH: curPath ? `${path.dirname(nodeBin)}${path.delimiter}${curPath}` : path.dirname(nodeBin) },
          shell: false,
          source: 'bundled-runtime',
        };
      }
    }

    const dshNode = process.env.DSH_NODE_EXECUTABLE;
    if (dshNode && await isRegularFile(dshNode)) {
      const base = path.basename(dshNode).toLowerCase();
      const isPlainNode = base === 'node' || base === 'node.exe';
      return {
        command: dshNode,
        argsPrefix: [pnpmScript],
        envPatch: isPlainNode ? {} : { ELECTRON_RUN_AS_NODE: '1' },
        shell: false,
        source: 'bundled-runtime',
      };
    }

    if (process.versions?.electron) {
      return {
        command: process.execPath,
        argsPrefix: [pnpmScript],
        envPatch: { ELECTRON_RUN_AS_NODE: '1' },
        shell: false,
        source: 'bundled-runtime',
      };
    }
  }

  return {
    command: 'pnpm',
    argsPrefix: [],
    envPatch: {},
    shell: process.platform === 'win32',
    source: 'path',
  };
}

function syncKeyPriority(key) {
  if (key.startsWith('plugins/local-tarballs/')) return 10;
  if (key === 'plugins/pnpm-workspace.yaml') return 20;
  if (key === 'plugins/package.json') return 30;
  if (key === 'plugins/cordis.patch.yml') return 40;
  return 50;
}

/**
 * Simple YAML-block merger for DSH's cordis.patch.yml (supports both top-level `- id:` lists
 * used in desktop profiles and `- insert:` wrapper lists).
 * Preserves existing local rows not present in incoming, updates matching rows by `id`,
 * and appends new rows cleanly. Falls back to raw text merge if non-standard format.
 */
function mergeCordisPatchText(localText, remoteText, { preferLocal = false } = {}) {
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
    if (!byId.has(r.id) || !preferLocal) byId.set(r.id, r);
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
        if (rel === 'package.json' || rel === 'cordis.patch.yml' || rel === 'pnpm-workspace.yaml') {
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
        if (rel.startsWith('workbuddy-vault/')) {
          return { category, rel, absPath: path.join(this.dshHome, ...rel.split('/')), mode: 0o600 };
        }
        if (rel === 'workbuddy-connect/.workbuddy-ai-auth.json') {
          return {
            category,
            rel,
            absPath: path.join(profileDir, '.dsh-workbuddy-connect', '.workbuddy-ai-auth.json'),
            mode: 0o600,
          };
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

      const wsYamlPath = path.join(profileDir, 'pnpm-workspace.yaml');
      try {
        const st = await fs.stat(wsYamlPath);
        if (st.isFile()) {
          items.push({
            key: 'plugins/pnpm-workspace.yaml',
            category: 'plugins',
            size: st.size,
            mtimeMs: st.mtimeMs,
            sha256: await sha256File(wsYamlPath),
          });
        }
      } catch {
        // pnpm-workspace.yaml absent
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
            if (rel === '.credentials.yaml') {
              const rawText = await fs.readFile(abs, 'utf8');
              const portableBuf = Buffer.from(exportPortableCredentialsYaml(rawText), 'utf8');
              items.push({
                key: `credentials/${rel}`,
                category: 'credentials',
                size: portableBuf.length,
                mtimeMs: st.mtimeMs,
                sha256: sha256Buffer(portableBuf),
              });
            } else {
              items.push({
                key: `credentials/${rel}`,
                category: 'credentials',
                size: st.size,
                mtimeMs: st.mtimeMs,
                sha256: await sha256File(abs),
              });
            }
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

      const wbVaultFiles = await walkCategoryFiles(
        path.join(this.dshHome, 'workbuddy-vault'),
        'credentials/workbuddy-vault',
      );
      items.push(...wbVaultFiles.map(i => ({ key: i.key, category: 'credentials', size: i.size, mtimeMs: i.mtimeMs, sha256: i.sha256 })));

      const profileDir = resolveProfileDir(this.dshHome, this.profile);
      const wbAuthPath = path.join(profileDir, '.dsh-workbuddy-connect', '.workbuddy-ai-auth.json');
      try {
        const st = await fs.stat(wbAuthPath);
        if (st.isFile()) {
          items.push({
            key: 'credentials/workbuddy-connect/.workbuddy-ai-auth.json',
            category: 'credentials',
            size: st.size,
            mtimeMs: st.mtimeMs,
            sha256: await sha256File(wbAuthPath),
          });
        }
      } catch {
        // workbuddy auth absent
      }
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
    if (key === 'credentials/.credentials.yaml') {
      const { absPath } = this.#resolveTargetForKey(key);
      const rawText = await fs.readFile(absPath, 'utf8');
      return Buffer.from(exportPortableCredentialsYaml(rawText), 'utf8');
    }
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

  async applyIncomingItem({ key, buffer, backupId, preferLocal = false }) {
    const { category, rel, absPath, mode } = this.#resolveTargetForKey(key);

    if (category === 'plugins' && rel === 'package.json') {
      let existingRaw = '';
      try {
        existingRaw = await fs.readFile(absPath, 'utf8');
      } catch {
        existingRaw = '';
      }
      const nextJson = await this.#mergePortablePackageJson(absPath, existingRaw, buffer.toString('utf8'), { preferLocal });
      if (existingRaw && existingRaw === nextJson) {
        return { applied: false, key, reason: 'identical' };
      }
      await this.#backupExisting(absPath, key, backupId);
      await writeFileAtomic(absPath, nextJson);
      return { applied: true, key };
    }

    if (category === 'plugins' && rel === 'cordis.patch.yml') {
      let localText = '';
      try {
        localText = await fs.readFile(absPath, 'utf8');
      } catch {
        localText = '';
      }
      const merged = mergeCordisPatchText(localText, buffer.toString('utf8'), { preferLocal });
      if (localText && localText === merged) {
        return { applied: false, key, reason: 'identical' };
      }
      await this.#backupExisting(absPath, key, backupId);
      await writeFileAtomic(absPath, merged);
      return { applied: true, key };
    }

    if (category === 'plugins' && rel === 'pnpm-workspace.yaml') {
      let localText = '';
      try {
        localText = await fs.readFile(absPath, 'utf8');
      } catch {
        localText = '';
      }
      const merged = mergePnpmWorkspaceYaml(localText, buffer.toString('utf8'), { preferLocal });
      if (localText && localText.replace(/\r\n/g, '\n') === merged) {
        return { applied: false, key, reason: 'identical' };
      }
      await this.#backupExisting(absPath, key, backupId);
      await writeFileAtomic(absPath, merged);
      return { applied: true, key };
    }

    if (category === 'credentials' && rel === '.credentials.yaml') {
      let localText = '';
      try {
        localText = await fs.readFile(absPath, 'utf8');
      } catch {
        localText = '';
      }
      const merged = mergeCredentialsYaml(localText, buffer.toString('utf8'), { preferLocal });
      if (localText && localText.replace(/\r\n/g, '\n') === merged) {
        return { applied: false, key, reason: 'identical' };
      }
      await this.#backupExisting(absPath, key, backupId);
      await writeFileAtomic(absPath, merged, { mode });
      if (mode && process.platform !== 'win32') {
        await fs.chmod(absPath, mode).catch(() => {});
      }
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

  #pendingBundlesPath() {
    return path.join(this.configStore?.multiPcDir || resolveMultiPcDir(this.dshHome), 'pending-bundles.json');
  }

  async #readPendingBundles() {
    try {
      const raw = await fs.readFile(this.#pendingBundlesPath(), 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string' && x.trim()) : [];
    } catch {
      return [];
    }
  }

  async #writePendingBundles(list) {
    const p = this.#pendingBundlesPath();
    const dedup = Array.from(new Set(list.filter(x => typeof x === 'string' && x.trim())));
    if (dedup.length === 0) {
      await fs.unlink(p).catch(() => {});
      return;
    }
    await writeFileAtomic(p, JSON.stringify(dedup, null, 2) + '\n');
  }

  async #isExternalBundleInstalled(profileDir, bundleName) {
    const pkgJsonPath = path.join(profileDir, 'node_modules', ...String(bundleName).split('/'), 'package.json');
    if (!(await isRegularFile(pkgJsonPath))) return false;
    try {
      const parsed = JSON.parse(await fs.readFile(pkgJsonPath, 'utf8'));
      if (parsed && parsed.dsh && Object.prototype.hasOwnProperty.call(parsed.dsh, 'bundle')) {
        return Boolean(parsed.dsh.bundle);
      }
      return true;
    } catch {
      return true;
    }
  }

  async #isBuiltinBundleAvailable(profileDir, bundleName) {
    if (bundleName.startsWith('@deepseek-ai/') || bundleName.startsWith('@agents-anywhere/')) {
      return true;
    }
    if (await isRegularFile(path.join(profileDir, 'node_modules', ...bundleName.split('/'), 'package.json'))) {
      return true;
    }
    const installDir = process.env.DSH_INSTALL_DIR;
    if (installDir) {
      const builtinPkg = path.join(installDir, 'node_modules', ...bundleName.split('/'), 'package.json');
      if (existsSync(builtinPkg)) return true;
    }
    return false;
  }

  /**
   * Activate any previously staged pending bundles whose packages are now installed in node_modules.
   * Prevents DSH desktop boot crashes (`cannot resolve profile bundle`) when pnpm install fails or lags.
   * @returns {Promise<{ activatedBundles: string[], unresolvedBundles: string[] }>}
   */
  async reconcilePendingBundles() {
    const pending = await this.#readPendingBundles();
    if (pending.length === 0) {
      return { activatedBundles: [], unresolvedBundles: [] };
    }
    const profileDir = resolveProfileDir(this.dshHome, this.profile);
    const pkgPath = path.join(profileDir, 'package.json');
    let localPkg;
    try {
      localPkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
    } catch {
      return { activatedBundles: [], unresolvedBundles: pending };
    }

    localPkg.dsh = localPkg.dsh || {};
    localPkg.dsh.profile = localPkg.dsh.profile || {};
    const bundles = Array.isArray(localPkg.dsh.profile.bundles) ? [...localPkg.dsh.profile.bundles] : [];
    const activatedBundles = [];
    const unresolvedBundles = [];

    for (const b of pending) {
      if (bundles.includes(b)) {
        activatedBundles.push(b);
        continue;
      }
      const hasDep = Boolean(localPkg.dependencies && Object.prototype.hasOwnProperty.call(localPkg.dependencies, b));
      const ready = hasDep
        ? await this.#isExternalBundleInstalled(profileDir, b)
        : await this.#isBuiltinBundleAvailable(profileDir, b);
      if (ready) {
        bundles.push(b);
        activatedBundles.push(b);
      } else {
        unresolvedBundles.push(b);
      }
    }

    if (activatedBundles.length > 0) {
      localPkg.dsh.profile.bundles = bundles;
      await writeFileAtomic(pkgPath, JSON.stringify(localPkg, null, 2) + '\n');
    }
    await this.#writePendingBundles(unresolvedBundles);
    return { activatedBundles, unresolvedBundles };
  }

  async #mergePortablePackageJson(localPkgPath, existingRaw, remoteText, { preferLocal = false } = {}) {
    const profileDir = path.dirname(localPkgPath);
    const remotePkg = JSON.parse(remoteText);
    let localPkg = { name: 'dsh-profile-desktop', private: true, dependencies: {}, dsh: { profile: { bundles: [] } } };
    if (existingRaw) {
      try {
        localPkg = JSON.parse(existingRaw);
      } catch {
        // use default
      }
    }

    localPkg.dependencies = localPkg.dependencies && typeof localPkg.dependencies === 'object' ? localPkg.dependencies : {};
    for (const [pkgName, spec] of Object.entries(remotePkg.dependencies || {})) {
      let nextSpec = spec;
      if (typeof spec === 'string' && spec.startsWith('dsh-multi-pc-tarball:')) {
        const fileName = spec.slice('dsh-multi-pc-tarball:'.length);
        const localTgz = path.join(this.configStore.multiPcDir, 'synced-plugins', path.basename(fileName));
        nextSpec = `file:${localTgz.replace(/\\/g, '/')}`;
      } else if (typeof spec === 'string' && spec.startsWith('file:')) {
        const rawTarget = spec.slice('file:'.length);
        const absTarget = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(profileDir, rawTarget);
        try {
          await fs.stat(absTarget);
        } catch {
          this.logger?.warn?.(`[dsh-multi-pc] Skipping missing local file dependency "${pkgName}": ${spec}`);
          continue;
        }
      }

      const existingSpec = localPkg.dependencies[pkgName];
      if (!shouldKeepExistingDepSpec(existingSpec, nextSpec, preferLocal)) {
        localPkg.dependencies[pkgName] = nextSpec;
      }
    }

    localPkg.dsh = localPkg.dsh || {};
    localPkg.dsh.profile = localPkg.dsh.profile || {};
    const localBundles = Array.isArray(localPkg.dsh.profile.bundles) ? localPkg.dsh.profile.bundles : [];
    const remoteBundles = Array.isArray(remotePkg.dsh?.profile?.bundles) ? remotePkg.dsh.profile.bundles : [];
    const mergedBundles = [...localBundles];
    const pendingSet = new Set(await this.#readPendingBundles());

    for (const b of remoteBundles) {
      if (mergedBundles.includes(b)) {
        pendingSet.delete(b);
        continue;
      }
      const isDeclaredDep = Boolean(
        (remotePkg.dependencies && Object.prototype.hasOwnProperty.call(remotePkg.dependencies, b))
        || (localPkg.dependencies && Object.prototype.hasOwnProperty.call(localPkg.dependencies, b)),
      );
      if (isDeclaredDep) {
        if (await this.#isExternalBundleInstalled(profileDir, b)) {
          mergedBundles.push(b);
          pendingSet.delete(b);
        } else {
          pendingSet.add(b);
        }
      } else if (await this.#isBuiltinBundleAvailable(profileDir, b)) {
        mergedBundles.push(b);
        pendingSet.delete(b);
      } else {
        pendingSet.add(b);
      }
    }

    localPkg.dsh.profile.bundles = mergedBundles;
    await this.#writePendingBundles(Array.from(pendingSet));
    return JSON.stringify(localPkg, null, 2) + '\n';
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
          if (SYMMETRIC_MERGE_KEYS.has(key)) {
            const preferLocal = l.mtimeMs > r.mtimeMs + 1000;
            pull.push({ key, category: r.category, size: r.size, reason: 'merge-both', preferLocal });
            push.push({ key, category: l.category, size: l.size, reason: 'merge-both' });
          } else if (r.mtimeMs > l.mtimeMs + 1000) {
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

    const byPriority = (a, b) => (syncKeyPriority(a.key) - syncKeyPriority(b.key)) || a.key.localeCompare(b.key);
    pull.sort(byPriority);
    push.sort(byPriority);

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
    const results = { pulled: [], pushed: [], skipped: [], errors: [], backupId, pluginInstall: null, remotePluginInstall: null };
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
        const res = await this.applyIncomingItem({
          key: item.key,
          buffer: full,
          backupId,
          preferLocal: Boolean(item.preferLocal),
        });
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
    const hasPendingLocally = (await this.#readPendingBundles()).length > 0;
    if (installPlugins && (pluginsUpdatedLocally || hasPendingLocally)) {
      results.pluginInstall = await this.installProfilePlugins().catch(err => ({
        ok: false,
        error: err?.message || String(err),
      }));
    }
    if (installPlugins && pluginsUpdatedRemotely) {
      try {
        results.remotePluginInstall = await peerServer.callPeer(peerId, 'sync.installPlugins', {}, { timeoutMs: 250_000 });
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
    const inv = await resolvePnpmInvocation(this.dshHome);
    const execRes = await new Promise((resolve) => {
      execFile(inv.command, [...inv.argsPrefix, 'install', '--no-frozen-lockfile'], {
        cwd: profileDir,
        timeout: PLUGIN_INSTALL_TIMEOUT_MS,
        windowsHide: true,
        shell: inv.shell,
        env: { ...process.env, ...inv.envPatch },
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
    const reconciled = await this.reconcilePendingBundles().catch(() => ({
      activatedBundles: [],
      unresolvedBundles: [],
    }));
    return {
      ...execRes,
      pnpmSource: inv.source,
      activatedBundles: reconciled.activatedBundles,
      unresolvedBundles: reconciled.unresolvedBundles,
    };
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
