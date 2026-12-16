/**
 * Shared DSH portability, YAML/JSON merging, bundle reconciliation, pnpm runner,
 * and safety backup helpers shared between Legacy P2P SyncEngine and CloudStateSync.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { sha256File } from './crypto.js';
import { assertSafeRelativePath, resolveProfileDir, toPosixRel, writeFileAtomic } from './paths.js';

export const PLUGIN_INSTALL_TIMEOUT_MS = 240_000;
export const MAX_PORTABLE_TARBALL_BYTES = 25 * 1024 * 1024;

export const HARD_EXCLUDE_ROOT_DIRS = new Set([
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

export const CLOUD_EXCLUDE_ROOT_DIRS = new Set([
  ...HARD_EXCLUDE_ROOT_DIRS,
  'cloud-sync',
  'dsh-sync',
  'dsh-config-manager',
]);

export const HARD_EXCLUDE_FILES = new Set([
  'desktop-window-state.json',
  '.anonymous-user-id',
  '.dsh-remote-install-id',
  'unlag-reload.log',
  'proactive-cooldown.json',
  'remote-web-ui-relay-bridge.json',
  'remote-web-ui-tunnel-child.json',
  '.credentials.yaml',
]);

export const CLOUD_EXCLUDE_FILES = new Set([
  ...HARD_EXCLUDE_FILES,
  'config-sync-gh.json',
  'free-search-activity.json',
  'free-search-payloads.json',
]);

export const CREDENTIAL_FILES = new Set([
  '.credentials.yaml',
  'storages/agy-next-oauth.json',
]);

export const SETTINGS_ROOT_FILES = new Set([
  'desktop-locale.json',
  'desktop-theme.json',
  'desktop-preferences.json',
  'desktop-preferences-extra.json',
  'orchestrator-workers.json',
  'config-sync-gh.json',
]);

export const CLOUD_SETTINGS_ROOT_FILES = new Set([
  'desktop-locale.json',
  'desktop-theme.json',
  'desktop-preferences.json',
  'desktop-preferences-extra.json',
  'orchestrator-workers.json',
]);

export const AGY_LOCAL_EXCLUDES = new Set([
  '.link-endpoint.json',
  '.last-installed-fingerprint.json',
]);

export function isExcludedName(name) {
  if (!name) return true;
  if (name === 'node_modules' || name === '.git' || name === 'cache') return true;
  if (name.endsWith('.tmp') || name.endsWith('.lock') || name === 'lockfile' || name === 'pnpm-lock.yaml' || name === 'hub.log') return true;
  if (name === '.workbuddy-device.json' || name === '.workbuddy-device-profiles.json') return true;
  return false;
}

export function isCloudExcludedName(name) {
  if (isExcludedName(name)) return true;
  if (CLOUD_EXCLUDE_ROOT_DIRS.has(name) || CLOUD_EXCLUDE_FILES.has(name)) return true;
  if (name === '.plugin-manager' || name === '.dsh-market') return true;
  if (name === 'desktop-next.cordis.patch.json' || name === 'desktop-next.runtime.patch.json') return true;
  if (name.startsWith('package.json.bak-')) return true;
  if (/^\.workbuddy-.*\.json$/i.test(name)) return true;
  return false;
}

export function isCloudExcludedStorageRel(rel) {
  const clean = toPosixRel(rel);
  if (!clean) return true;
  if (clean === 'agy-next-oauth.json') return true;
  if (clean === 'workspace.json') return true; // synced via canonical workspaces/workspaces.json
  if (clean === 'session_projcache' || clean.startsWith('session_projcache/')) return true;
  if (clean === 'community_market' || clean.startsWith('community_market/')) return true;
  if (clean.split('/').some(seg => isCloudExcludedName(seg))) return true;
  return false;
}

export function isExcludedAgyAccountFile(name) {
  if (AGY_LOCAL_EXCLUDES.has(name)) return true;
  if (name.endsWith('.pid') || name.endsWith('.sock') || name.endsWith('.lock')) return true;
  return false;
}

export async function isRegularFile(filePath) {
  try {
    const st = await fs.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

export async function walkCategoryFiles(baseDir, keyPrefix, filterFn = () => true, excludedNameFn = isExcludedName) {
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
      if (excludedNameFn(d.name)) continue;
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
          key: keyPrefix ? `${keyPrefix}/${rel}` : rel,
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
        return null;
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
 * Merge incoming `.credentials.yaml` into local `.credentials.yaml`.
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
 * Merge `pnpm-workspace.yaml` preserving local entries while adding incoming entries.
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

export function isGitDepSpec(spec) {
  if (typeof spec !== 'string') return false;
  const s = spec.trim().toLowerCase();
  return s.startsWith('github:')
    || s.startsWith('gitlab:')
    || s.startsWith('bitbucket:')
    || s.startsWith('git+')
    || s.startsWith('git://')
    || /\.git(?:#.*)?$/.test(s);
}

export function shouldKeepExistingDepSpec(existingSpec, incomingSpec, preferLocal) {
  if (!existingSpec) return false;
  if (isGitDepSpec(incomingSpec) && !isGitDepSpec(existingSpec)) return true;
  if (preferLocal && !isGitDepSpec(existingSpec)) return true;
  return false;
}

/**
 * Simple YAML-block merger for DSH's `cordis.patch.yml` (`- id:` lists and `- insert:` wrapper lists).
 * @param {string} localText
 * @param {string} remoteText
 * @param {{ preferLocal?: boolean }} [opts]
 * @returns {string}
 */
export function mergeCordisPatchText(localText, remoteText, { preferLocal = false } = {}) {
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

/**
 * Resolve how to invoke pnpm cleanly even on Windows PCs without global pnpm on PATH.
 * @param {string} dshHome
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

/**
 * Rewrite `file:` `.tgz` dependencies in profile `package.json` into portable `dsh-multi-pc-tarball:<name>` specs.
 * @param {string} rawText
 * @param {string} profileDir
 * @param {{ maxTarballBytes?: number }} [opts]
 */
export async function exportPortableProfilePackageJson(rawText, profileDir, opts = {}) {
  const maxTarballBytes = opts.maxTarballBytes ?? MAX_PORTABLE_TARBALL_BYTES;
  const parsed = JSON.parse(rawText);
  const tarballs = [];
  const skippedTarballs = [];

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
            if (st.size <= maxTarballBytes) {
              tarballs.push({ pkgName, fileName, absPath: absTarget, size: st.size });
              nextDeps[pkgName] = `dsh-multi-pc-tarball:${fileName}`;
              continue;
            }
            skippedTarballs.push({ pkgName, fileName, size: st.size, reason: 'exceeds-25mb-limit' });
          }
        } catch {
          // Keep original if missing
        }
      }
      nextDeps[pkgName] = spec;
    }
    parsed.dependencies = nextDeps;
  }

  return { jsonText: JSON.stringify(parsed, null, 2) + '\n', tarballs, skippedTarballs };
}

export async function readPendingBundles(pendingFilePath) {
  try {
    const raw = await fs.readFile(pendingFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string' && x.trim()) : [];
  } catch {
    return [];
  }
}

export async function writePendingBundles(pendingFilePath, list) {
  const dedup = Array.from(new Set((list || []).filter(x => typeof x === 'string' && x.trim())));
  if (dedup.length === 0) {
    await fs.unlink(pendingFilePath).catch(() => {});
    return;
  }
  await writeFileAtomic(pendingFilePath, JSON.stringify(dedup, null, 2) + '\n');
}

export async function isExternalBundleInstalled(profileDir, bundleName) {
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

export async function isBuiltinBundleAvailable(profileDir, bundleName) {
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

export async function reconcilePendingBundles({ dshHome, profile, pendingFilePath }) {
  const pending = await readPendingBundles(pendingFilePath);
  if (pending.length === 0) {
    return { activatedBundles: [], unresolvedBundles: [] };
  }
  const profileDir = resolveProfileDir(dshHome, profile);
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
      ? await isExternalBundleInstalled(profileDir, b)
      : await isBuiltinBundleAvailable(profileDir, b);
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
  await writePendingBundles(pendingFilePath, unresolvedBundles);
  return { activatedBundles, unresolvedBundles };
}

export async function mergePortablePackageJson({
  localPkgPath,
  existingRaw,
  remoteText,
  tarballsDir,
  pendingFilePath,
  preferLocal = false,
  logger = null,
}) {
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
      const localTgz = path.join(tarballsDir, path.basename(fileName));
      nextSpec = `file:${localTgz.replace(/\\/g, '/')}`;
    } else if (typeof spec === 'string' && spec.startsWith('file:')) {
      const rawTarget = spec.slice('file:'.length);
      const absTarget = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(profileDir, rawTarget);
      try {
        await fs.stat(absTarget);
      } catch {
        logger?.warn?.(`[dsh-multi-pc] Skipping missing local file dependency "${pkgName}": ${spec}`);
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
  const pendingSet = new Set(await readPendingBundles(pendingFilePath));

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
      if (await isExternalBundleInstalled(profileDir, b)) {
        mergedBundles.push(b);
        pendingSet.delete(b);
      } else {
        pendingSet.add(b);
      }
    } else if (await isBuiltinBundleAvailable(profileDir, b)) {
      mergedBundles.push(b);
      pendingSet.delete(b);
    } else {
      pendingSet.add(b);
    }
  }

  localPkg.dsh.profile.bundles = mergedBundles;
  await writePendingBundles(pendingFilePath, Array.from(pendingSet));
  return JSON.stringify(localPkg, null, 2) + '\n';
}

export async function installProfilePlugins({ dshHome, profile, pendingFilePath, timeoutMs = PLUGIN_INSTALL_TIMEOUT_MS }) {
  const profileDir = resolveProfileDir(dshHome, profile);
  try {
    await fs.stat(path.join(profileDir, 'package.json'));
  } catch {
    return { ok: false, skipped: true, reason: 'No profile package.json found' };
  }
  const inv = await resolvePnpmInvocation(dshHome);
  const execRes = await new Promise((resolve) => {
    execFile(inv.command, [...inv.argsPrefix, 'install', '--no-frozen-lockfile'], {
      cwd: profileDir,
      timeout: timeoutMs,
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
  const reconciled = await reconcilePendingBundles({ dshHome, profile, pendingFilePath }).catch(() => ({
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

export async function backupFileToDir({ backupsRoot, backupId, relKey, sourceAbsPath, mode }) {
  try {
    await fs.stat(sourceAbsPath);
  } catch {
    return false;
  }
  const safeRel = assertSafeRelativePath(relKey, { allowEmpty: false });
  const backupPath = path.join(backupsRoot, backupId, ...safeRel.split('/'));
  const data = await fs.readFile(sourceAbsPath);
  await writeFileAtomic(backupPath, data, { mode });
  if (mode && process.platform !== 'win32') {
    await fs.chmod(backupPath, mode).catch(() => {});
  }
  return true;
}

export async function listBackupsInDir(backupsRoot) {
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

export async function restoreBackupFromDir({ backupsRoot, backupId, resolveTargetFn }) {
  assertSafeRelativePath(backupId, { allowEmpty: false });
  const backupDir = path.join(backupsRoot, backupId);
  const files = await walkCategoryFiles(backupDir, '');
  if (files.length === 0) {
    throw new Error(`Backup not found or empty: ${backupId}`);
  }
  const restored = [];
  for (const f of files) {
    const key = f.key.replace(/^\/+/, '');
    const { absPath, mode } = resolveTargetFn(key);
    const buf = await fs.readFile(f.absPath);
    await writeFileAtomic(absPath, buf, { mode });
    if (mode && process.platform !== 'win32') {
      await fs.chmod(absPath, mode).catch(() => {});
    }
    restored.push(key);
  }
  return { ok: true, backupId, restoredCount: restored.length, restored };
}

/**
 * Format a conflict copy path `<dir>/<name>.conflict-<device>-<ts><ext>`.
 * @param {string} relPosix
 * @param {string} [deviceTag]
 * @param {string} [timestamp]
 * @returns {string}
 */
export function formatConflictRelPath(relPosix, deviceTag = 'remote', timestamp = '') {
  const cleanRel = toPosixRel(relPosix);
  const dir = path.posix.dirname(cleanRel);
  const base = path.posix.basename(cleanRel);
  const dot = base.lastIndexOf('.');
  const stamp = (timestamp || new Date().toISOString())
    .replace(/[:.]/g, '-')
    .replace(/[^0-9A-Za-zT-]+/g, '')
    .slice(0, 19);
  const tag = String(deviceTag || 'remote')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'remote';
  const taggedName = dot > 0
    ? `${base.slice(0, dot)}.conflict-${tag}-${stamp}${base.slice(dot)}`
    : `${base}.conflict-${tag}-${stamp}`;
  return dir === '.' ? taggedName : `${dir}/${taggedName}`;
}
