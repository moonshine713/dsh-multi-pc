/**
 * DSH AI Agent Integration:
 * - Registers 5 `cloud_*` tools on `ctx.tools` (and dynamically exposes 12 `peer_*` tools when Legacy P2P is enabled or peers are bound)
 * - Injects a dynamic `dsh-multi-pc` systemPrompt section showing Cloud Sync state, paired PCs & any active remote project binding
 * - Registers a runtime skill `multi-pc-remote` on `ctx.skills`
 */
import { CLOUD_STATE_CATEGORIES } from './cloud-state-sync.js';
import { SYNC_CATEGORIES } from './sync-engine.js';

function jsonOutputContract(description = 'Tool result object.') {
  return {
    schema: {
      type: 'object',
      additionalProperties: true,
      description,
    },
    render(_args, value) {
      return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
    },
  };
}

function buildSkillMarkdown() {
  return `# Multi-PC Remote Workspace & Sync

Use the \`cloud_*\` tools whenever the user wants to inspect GitHub Cloud Sync state, trigger a sync, hydrate/configure synced projects, resolve conflicts, or run the read-only Preflight Doctor.

## Cloud Sync Workflow
1. Call \`cloud_sync_status\` to check GitHub account status, client-state sync status, Vault unlock status, and synced projects.
2. Call \`cloud_sync_now\` to push/pull client settings, plugins, sessions, skills, vault, or project deltas immediately.
3. Call \`cloud_sync_projects\` to list synced projects, change sync mode (\`git-delta\` / \`snapshot\` / \`paused\`), configure encrypted \`.env\` paths, or clone a cloud workspace onto this PC.
4. Call \`cloud_sync_resolve_conflict\` when a conflict copy (\`<name>.conflict-<device>-<ts><ext>\`) needs resolution.
5. Call \`cloud_preflight_check\` to check missing runtimes/CLIs and lockfile drift (read-only; users approve installs in the UI).

## Optional Legacy P2P Workflow (when enabled)
1. Call \`peer_list_devices\` to inspect paired PCs, online status, and whether an active remote project is already bound.
2. If you need a project ID on a remote PC, call \`peer_list_projects\` with its \`peerId\`.
3. Use \`peer_list_dir\`, \`peer_search_files\`, \`peer_read_file\`, \`peer_edit_file\`, \`peer_write_file\`, \`peer_delete_path\`, \`peer_git\`, and \`peer_run_command\` to inspect, edit, and run tests/commands on the remote PC just like local tools.
4. Use \`peer_sync_dsh\` (sessions, plugins, skills, settings, credentials) or \`peer_sync_project\` (project folder mirror) when syncing between PCs.
`;
}

export class AgentToolsBridge {
  /**
   * @param {{
   *   configStore: import('./config-store.js').ConfigStore,
   *   peerServer: import('./peer-server.js').PeerServer,
   *   syncEngine: import('./sync-engine.js').SyncEngine,
   *   mirrorSync: import('./mirror-sync.js').MirrorSyncService,
   *   identity: { deviceId: string, fingerprint: string },
   *   logger?: any,
   * }} opts
   */
  constructor(opts) {
    this.configStore = opts.configStore;
    this.peerServer = opts.peerServer;
    this.syncEngine = opts.syncEngine;
    this.mirrorSync = opts.mirrorSync;
    this.vaultManager = opts.vaultManager || null;
    this.githubAuth = opts.githubAuth || null;
    this.githubApi = opts.githubApi || null;
    this.envBootstrap = opts.envBootstrap || null;
    this.cloudStateSync = opts.cloudStateSync || null;
    this.cloudProjectSync = opts.cloudProjectSync || null;
    this.identity = opts.identity;
    this.logger = opts.logger;
    this.hostServices = {
      workingDirectory: null,
      sessions: null,
    };
  }

  /**
   * Attach live DSH host services (`workingDirectory`, `sessions`) for per-session workspace resolution.
   * @param {{ workingDirectory?: any, sessions?: any }} [services]
   */
  attachHostServices(services = {}) {
    if (services.workingDirectory !== undefined && services.workingDirectory !== null) {
      this.hostServices.workingDirectory = services.workingDirectory;
    }
    if (services.sessions !== undefined && services.sessions !== null) {
      this.hostServices.sessions = services.sessions;
    }
  }

  #resolveSessionRemoteWorkspace(sessionOrAgent) {
    if (!sessionOrAgent) return null;
    const session = sessionOrAgent.header
      ? sessionOrAgent
      : (sessionOrAgent.id ? this.hostServices?.sessions?.get?.(sessionOrAgent.id) || sessionOrAgent : null);
    if (!session) return null;

    let cwd;
    try {
      cwd = this.hostServices?.workingDirectory?.get?.(session);
    } catch {
      cwd = undefined;
    }
    if (!cwd) cwd = session?.header?.cwd;
    if (!cwd) return null;

    const rw = this.configStore.findRemoteWorkspaceByLocalPath(cwd);
    if (!rw || !rw.peerId) return null;
    return {
      peerId: rw.peerId,
      peerName: rw.peerName || rw.peerId,
      projectId: rw.remoteProjectId || rw.remoteWorkspaceId || '',
      projectName: rw.title || rw.displayTitle || '',
      remotePath: rw.remotePath,
      localPath: rw.localPath,
      isStub: Boolean(rw.isStub),
    };
  }

  #resolvePeerId(peerIdArg, exec) {
    const peers = this.peerServer.getPeersStatus();
    if (!peerIdArg) {
      const sessionRemote = this.#resolveSessionRemoteWorkspace(exec?.agent);
      if (sessionRemote?.peerId) return sessionRemote.peerId;
      const bound = this.configStore.getState().activeRemote;
      if (bound?.peerId) return bound.peerId;
      if (peers.length === 1) return peers[0].deviceId;
      throw new Error('peerId is required (no active remote project is bound; call peer_list_devices first)');
    }
    const q = String(peerIdArg).trim();
    const exact = peers.find(p => p.deviceId === q);
    if (exact) return exact.deviceId;
    const byPrefixOrName = peers.find(
      p => p.deviceId.startsWith(q) || p.deviceName.toLowerCase() === q.toLowerCase(),
    );
    if (byPrefixOrName) return byPrefixOrName.deviceId;
    throw new Error(`Paired peer not found: ${q}`);
  }

  #resolvePeerAndProject(args = {}, exec = undefined) {
    const sessionRemote = this.#resolveSessionRemoteWorkspace(exec?.agent);
    const peerId = this.#resolvePeerId(args.peerId, exec);
    const bound = this.configStore.getState().activeRemote;
    const projectId = args.projectId
      || (sessionRemote && sessionRemote.peerId === peerId ? sessionRemote.projectId : undefined)
      || (bound && bound.peerId === peerId ? bound.projectId : undefined);
    if (!projectId) {
      throw new Error('projectId is required (call peer_list_projects or bind an active remote project in the Multi-PC panel)');
    }
    return { peerId, projectId };
  }

  shouldExposePeerTools() {
    const state = this.configStore.getState();
    return Boolean(
      state.cloud?.legacyP2pEnabled
      || (state.peers?.length || 0) > 0
      || state.activeRemote
      || (state.remoteWorkspaces?.length || 0) > 0,
    );
  }

  buildCloudToolDefinitions() {
    const out = jsonOutputContract();
    return [
      {
        name: 'cloud_sync_status',
        host: 'independent',
        description: 'Inspect GitHub Cloud Sync status: authenticated account, private sync repos, client-state sync status, Vault status, rate limit, and synced workspaces summary.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {},
        },
        output: out,
        presentCall: () => ({ card: 'generic', title: 'Cloud Sync status', kind: 'other', rawInput: {} }),
        execute: async () => {
          const state = this.configStore.getState();
          const cloudCfg = state.cloud || {};
          const projects = this.cloudProjectSync
            ? await this.cloudProjectSync.discoverCloudWorkspaces().catch(() => [])
            : [];
          return {
            enabled: Boolean(cloudCfg.enabled),
            paused: Boolean(cloudCfg.paused),
            legacyP2pEnabled: Boolean(cloudCfg.legacyP2pEnabled),
            auth: this.githubAuth ? this.githubAuth.getStatus() : { authenticated: false },
            repos: {
              stateRepoName: cloudCfg.stateRepoName || 'dsh-sync-state',
              projectsRepoName: cloudCfg.projectsRepoName || 'dsh-sync-projects',
            },
            vault: this.vaultManager ? this.vaultManager.getStatus() : null,
            rateLimit: this.githubApi ? this.githubApi.getRateLimitState() : null,
            stateSync: this.cloudStateSync ? this.cloudStateSync.getStatus() : null,
            projects: projects.map(p => ({
              workspaceId: p.workspaceId,
              title: p.title,
              mode: p.mode,
              hydratedLocally: p.hydratedLocally,
              localPath: p.localPath,
              dirtyCount: p.dirtyCount,
              unpushedCount: p.unpushedCount,
              conflictCount: (p.conflicts || []).length,
              hasLockfileDrift: Boolean(p.lockfileDrift?.hasDrift),
              status: p.status,
            })),
          };
        },
      },

      {
        name: 'cloud_sync_now',
        host: 'independent',
        description: 'Trigger an immediate GitHub Cloud Sync push/pull for DSH client state, synced projects, or both.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            scope: { type: 'string', enum: ['all', 'state', 'projects'], description: 'What to sync (default all).' },
            workspaceId: { type: 'string', description: 'Optional workspaceId to sync only one project.' },
            categories: {
              type: 'array',
              items: { type: 'string', enum: CLOUD_STATE_CATEGORIES },
              description: 'Optional client-state categories to sync.',
            },
            dryRun: { type: 'boolean', description: 'Preview state sync without writing.' },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: `Cloud Sync (${args?.scope || 'all'})`, kind: 'other', rawInput: args }),
        execute: async (args) => {
          const scope = args?.scope || 'all';
          const result = {};
          if ((scope === 'all' || scope === 'state') && this.cloudStateSync) {
            result.state = await this.cloudStateSync.syncNow({
              categories: Array.isArray(args?.categories) ? args.categories : undefined,
              dryRun: Boolean(args?.dryRun),
              reason: 'agent-tool',
            });
          }
          if ((scope === 'all' || scope === 'projects') && this.cloudProjectSync) {
            if (args?.workspaceId) {
              result.project = await this.cloudProjectSync.syncWorkspaceNow(args.workspaceId, { reason: 'agent-tool' });
            } else {
              result.projects = await this.cloudProjectSync.syncAll({ reason: 'agent-tool' });
            }
          }
          return result;
        },
      },

      {
        name: 'cloud_sync_projects',
        host: 'independent',
        description: 'List cloud-synced projects, configure sync mode or opt-in encrypted .env files, or clone & hydrate a cloud workspace from another PC.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', enum: ['list', 'configure', 'clone'], description: 'Operation (default list).' },
            workspaceId: { type: 'string', description: 'Target workspaceId (required for configure and clone).' },
            mode: { type: 'string', enum: ['auto', 'git-delta', 'snapshot', 'paused'], description: 'Sync mode for configure.' },
            paused: { type: 'boolean', description: 'Pause/resume sync for this workspace.' },
            encryptedSecrets: { type: 'array', items: { type: 'string' }, description: 'Relative .env secret paths to encrypt with Vault.' },
            targetDir: { type: 'string', description: 'Target local directory when cloning.' },
            useWorktree: { type: 'boolean', description: 'Attach as linked Git worktree if primary repo already exists locally.' },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: `Cloud projects: ${args?.action || 'list'}`, kind: 'other', rawInput: args }),
        execute: async (args) => {
          if (!this.cloudProjectSync) throw new Error('CloudProjectSync unavailable');
          const action = args?.action || 'list';
          if (action === 'list') {
            return { projects: await this.cloudProjectSync.discoverCloudWorkspaces() };
          }
          if (!args?.workspaceId) throw new Error('workspaceId is required');
          if (action === 'configure') {
            const patch = {};
            if (args.mode !== undefined) patch.mode = args.mode;
            if (args.paused !== undefined) patch.paused = args.paused;
            if (Array.isArray(args.encryptedSecrets)) patch.encryptedSecrets = args.encryptedSecrets;
            return { config: await this.cloudProjectSync.configureProject(args.workspaceId, patch) };
          }
          if (action === 'clone') {
            return await this.cloudProjectSync.cloneAndSyncWorkspace(args.workspaceId, {
              targetDir: args.targetDir,
              useWorktree: Boolean(args.useWorktree),
            });
          }
          throw new Error(`Unknown action: ${action}`);
        },
      },

      {
        name: 'cloud_sync_resolve_conflict',
        host: 'independent',
        description: 'Resolve a saved Cloud Sync file conflict copy (`keep-local`, `use-incoming`, or `keep-both`).',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['workspaceId', 'conflictPath', 'resolution'],
          properties: {
            workspaceId: { type: 'string', description: 'Workspace ID with conflict.' },
            conflictPath: { type: 'string', description: 'Conflict relative path or original file relative path.' },
            resolution: { type: 'string', enum: ['keep-local', 'use-incoming', 'keep-both'] },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: `Resolve conflict: ${args?.conflictPath || ''}`, kind: 'edit', rawInput: args }),
        execute: async (args) => {
          if (!this.cloudProjectSync) throw new Error('CloudProjectSync unavailable');
          return await this.cloudProjectSync.resolveConflict(
            args.workspaceId,
            args.conflictPath,
            args.resolution,
          );
        },
      },

      {
        name: 'cloud_preflight_check',
        host: 'independent',
        description: 'Read-only Preflight Doctor: inspect missing runtimes/CLIs against environment/toolchain.json and per-project lockfile drift (never silently installs packages).',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            workspaceId: { type: 'string', description: 'Optional workspaceId to scope required CLIs & drift.' },
          },
        },
        output: out,
        presentCall: () => ({ card: 'generic', title: 'Cloud Preflight Doctor', kind: 'read', rawInput: {} }),
        execute: async (args) => {
          if (!this.envBootstrap) throw new Error('EnvBootstrapManager unavailable');
          const projects = this.cloudProjectSync
            ? await this.cloudProjectSync.discoverCloudWorkspaces().catch(() => [])
            : [];
          const reqClis = new Set();
          const lockfileDrift = [];
          for (const p of projects) {
            if (args?.workspaceId && p.workspaceId !== args.workspaceId) continue;
            for (const c of (p.bootstrap?.requiredClis || [])) reqClis.add(c);
            if (p.lockfileDrift?.hasDrift) {
              lockfileDrift.push({ workspaceId: p.workspaceId, title: p.title, drifted: p.lockfileDrift.drifted });
            }
          }
          const preflight = await this.envBootstrap.runPreflight({
            projectRequiredClis: Array.from(reqClis),
          });
          return { preflight, lockfileDrift };
        },
      },
    ];
  }

  buildPeerToolDefinitions() {
    const out = jsonOutputContract();
    return this.#buildLegacyPeerToolList(out);
  }

  buildToolDefinitions() {
    const cloudTools = this.buildCloudToolDefinitions();
    if (!this.shouldExposePeerTools()) {
      return cloudTools;
    }
    return [...cloudTools, ...this.buildPeerToolDefinitions()];
  }

  #buildLegacyPeerToolList(out) {
    return [
      {
        name: 'peer_list_devices',
        host: 'independent',
        description: 'List local device info, all paired DeepSeek Harness PCs (with online status, OS, and latency), configured project mirrors, and the currently bound Active Remote Project.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {},
        },
        output: out,
        presentCall: () => ({ card: 'generic', title: 'List paired PCs', kind: 'other', rawInput: {} }),
        execute: async (_args, exec) => {
          const state = this.configStore.getState();
          return {
            localDevice: {
              deviceId: this.identity.deviceId,
              fingerprint: this.identity.fingerprint,
              deviceName: state.deviceName,
              platform: process.platform,
              port: this.peerServer.getPort(),
            },
            activeRemote: state.activeRemote,
            sessionRemoteWorkspace: this.#resolveSessionRemoteWorkspace(exec?.agent),
            remoteWorkspaces: state.remoteWorkspaces || [],
            peers: this.peerServer.getPeersStatus().map(p => ({
              deviceId: p.deviceId,
              deviceName: p.deviceName,
              platform: p.platform,
              online: p.online,
              latencyMs: p.latencyMs,
              lastSeenAt: p.lastSeenAt,
            })),
            mirrors: state.mirrors.map(m => ({
              id: m.id,
              peerId: m.peerId,
              remoteProjectId: m.remoteProjectId,
              remoteProjectName: m.remoteProjectName,
              localPath: m.localPath,
              mode: m.mode,
              lastSyncAt: m.lastSyncAt || null,
            })),
          };
        },
      },

      {
        name: 'peer_list_projects',
        host: 'independent',
        description: 'List shared project folders exposed by a paired remote PC.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            peerId: { type: 'string', description: 'Paired peer deviceId or deviceName (optional if only 1 peer or bound).' },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: 'List remote projects', kind: 'other', rawInput: args }),
        execute: async (args, exec) => {
          const peerId = this.#resolvePeerId(args?.peerId, exec);
          const projects = await this.peerServer.callPeer(peerId, 'fs.listProjects', {}, { signal: exec?.signal });
          return { peerId, projects };
        },
      },

      {
        name: 'peer_list_dir',
        host: 'independent',
        description: 'List files and subdirectories inside a project on a paired remote PC.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            peerId: { type: 'string', description: 'Remote peer ID or name (defaults to Active Remote Project).' },
            projectId: { type: 'string', description: 'Remote project ID (defaults to Active Remote Project).' },
            relPath: { type: 'string', description: 'Relative path inside the project (defaults to root "").' },
            depth: { type: 'integer', description: 'Recursion depth 1-5 (default 1).' },
            includeHidden: { type: 'boolean', description: 'Include dotfiles/dotdirs (default false).' },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: `Remote list: ${args?.relPath || '.'}`, kind: 'read', rawInput: args }),
        execute: async (args, exec) => {
          const { peerId, projectId } = this.#resolvePeerAndProject(args, exec);
          return await this.peerServer.callPeer(peerId, 'fs.listDir', {
            projectId,
            relPath: args?.relPath || '',
            depth: args?.depth ?? 1,
            includeHidden: Boolean(args?.includeHidden),
          }, { signal: exec?.signal });
        },
      },

      {
        name: 'peer_read_file',
        host: 'independent',
        description: 'Read a text file (or line range) from a project on a paired remote PC. Returns content, total lineCount, and sha256.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['relPath'],
          properties: {
            peerId: { type: 'string', description: 'Remote peer ID or name (defaults to Active Remote Project).' },
            projectId: { type: 'string', description: 'Remote project ID (defaults to Active Remote Project).' },
            relPath: { type: 'string', description: 'Relative file path inside the project.' },
            offset: { type: 'integer', description: '1-based start line number (default 1).' },
            limit: { type: 'integer', description: 'Max lines to return (0 = entire file).' },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: `Remote read: ${args?.relPath}`, kind: 'read', rawInput: args }),
        execute: async (args, exec) => {
          const { peerId, projectId } = this.#resolvePeerAndProject(args, exec);
          return await this.peerServer.callPeer(peerId, 'fs.readFile', {
            projectId,
            relPath: args.relPath,
            offset: args?.offset ?? 1,
            limit: args?.limit ?? 0,
          }, { signal: exec?.signal });
        },
      },

      {
        name: 'peer_write_file',
        host: 'independent',
        description: 'Create or overwrite a file in a project on a paired remote PC (atomic write; supports optional expectedSha256 conflict check).',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['relPath', 'content'],
          properties: {
            peerId: { type: 'string', description: 'Remote peer ID or name (defaults to Active Remote Project).' },
            projectId: { type: 'string', description: 'Remote project ID (defaults to Active Remote Project).' },
            relPath: { type: 'string', description: 'Relative file path inside the project.' },
            content: { type: 'string', description: 'Full UTF-8 file content to write.' },
            expectedSha256: { type: 'string', description: 'Optional sha256 precondition from peer_read_file.' },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: `Remote write: ${args?.relPath}`, kind: 'edit', rawInput: { relPath: args?.relPath } }),
        execute: async (args, exec) => {
          const { peerId, projectId } = this.#resolvePeerAndProject(args, exec);
          return await this.peerServer.callPeer(peerId, 'fs.writeFile', {
            projectId,
            relPath: args.relPath,
            content: args.content,
            encoding: 'utf8',
            expectedSha256: args?.expectedSha256,
            createParents: true,
          }, { signal: exec?.signal });
        },
      },

      {
        name: 'peer_edit_file',
        host: 'independent',
        description: 'Apply an exact search-and-replace edit to a file on a paired remote PC.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['relPath', 'oldText', 'newText'],
          properties: {
            peerId: { type: 'string', description: 'Remote peer ID or name (defaults to Active Remote Project).' },
            projectId: { type: 'string', description: 'Remote project ID (defaults to Active Remote Project).' },
            relPath: { type: 'string', description: 'Relative file path inside the project.' },
            oldText: { type: 'string', description: 'Exact text snippet to replace.' },
            newText: { type: 'string', description: 'Replacement text.' },
            replaceAll: { type: 'boolean', description: 'Replace all occurrences instead of requiring a single match.' },
            expectedSha256: { type: 'string', description: 'Optional sha256 precondition.' },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: `Remote edit: ${args?.relPath}`, kind: 'edit', rawInput: { relPath: args?.relPath } }),
        execute: async (args, exec) => {
          const { peerId, projectId } = this.#resolvePeerAndProject(args, exec);
          return await this.peerServer.callPeer(peerId, 'fs.editFile', {
            projectId,
            relPath: args.relPath,
            oldText: args.oldText,
            newText: args.newText,
            replaceAll: Boolean(args?.replaceAll),
            expectedSha256: args?.expectedSha256,
          }, { signal: exec?.signal });
        },
      },

      {
        name: 'peer_delete_path',
        host: 'independent',
        description: 'Delete a file or directory inside a project on a paired remote PC.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['relPath'],
          properties: {
            peerId: { type: 'string', description: 'Remote peer ID or name (defaults to Active Remote Project).' },
            projectId: { type: 'string', description: 'Remote project ID (defaults to Active Remote Project).' },
            relPath: { type: 'string', description: 'Relative path inside the project.' },
            recursive: { type: 'boolean', description: 'Recursively remove non-empty directory.' },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: `Remote delete: ${args?.relPath}`, kind: 'delete', rawInput: args }),
        execute: async (args, exec) => {
          const { peerId, projectId } = this.#resolvePeerAndProject(args, exec);
          return await this.peerServer.callPeer(peerId, 'fs.deletePath', {
            projectId,
            relPath: args.relPath,
            recursive: Boolean(args?.recursive),
          }, { signal: exec?.signal });
        },
      },

      {
        name: 'peer_search_files',
        host: 'independent',
        description: 'Search text or regex across files in a project on a paired remote PC.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['query'],
          properties: {
            peerId: { type: 'string', description: 'Remote peer ID or name (defaults to Active Remote Project).' },
            projectId: { type: 'string', description: 'Remote project ID (defaults to Active Remote Project).' },
            query: { type: 'string', description: 'Text or regex pattern to search for.' },
            isRegex: { type: 'boolean', description: 'Treat query as regular expression (default false).' },
            caseSensitive: { type: 'boolean', description: 'Case-sensitive search (default false).' },
            relPath: { type: 'string', description: 'Optional subdirectory or file scope.' },
            maxResults: { type: 'integer', description: 'Maximum matches to return (default 200).' },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: `Remote search: ${args?.query}`, kind: 'search', rawInput: args }),
        execute: async (args, exec) => {
          const { peerId, projectId } = this.#resolvePeerAndProject(args, exec);
          return await this.peerServer.callPeer(peerId, 'fs.searchFiles', {
            projectId,
            query: args.query,
            isRegex: Boolean(args?.isRegex),
            caseSensitive: Boolean(args?.caseSensitive),
            relPath: args?.relPath || '',
            maxResults: args?.maxResults ?? 200,
          }, { signal: exec?.signal });
        },
      },

      {
        name: 'peer_run_command',
        host: 'independent',
        description: 'Run a shell command (PowerShell on Windows, bash/sh on macOS/Linux) inside a project directory on a paired remote PC.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['command'],
          properties: {
            peerId: { type: 'string', description: 'Remote peer ID or name (defaults to Active Remote Project).' },
            projectId: { type: 'string', description: 'Remote project ID (defaults to Active Remote Project).' },
            command: { type: 'string', description: 'Shell command to execute on the remote PC.' },
            relCwd: { type: 'string', description: 'Optional relative subdirectory inside the project.' },
            timeoutMs: { type: 'integer', description: 'Timeout in milliseconds (default 60000).' },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: `Remote shell: ${args?.command}`, kind: 'execute', rawInput: args }),
        execute: async (args, exec) => {
          const { peerId, projectId } = this.#resolvePeerAndProject(args, exec);
          const timeoutMs = Math.max(1000, Math.min(Number(args?.timeoutMs) || 60_000, 600_000));
          return await this.peerServer.callPeer(peerId, 'term.run', {
            projectId,
            command: args.command,
            relCwd: args?.relCwd || '',
            timeoutMs,
          }, { timeoutMs: timeoutMs + 5000, signal: exec?.signal });
        },
      },

      {
        name: 'peer_git',
        host: 'independent',
        description: 'Run git status, diff, log, or branch on a project on a paired remote PC.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            peerId: { type: 'string', description: 'Remote peer ID or name (defaults to Active Remote Project).' },
            projectId: { type: 'string', description: 'Remote project ID (defaults to Active Remote Project).' },
            action: { type: 'string', enum: ['status', 'diff', 'log', 'branch'], description: 'Git operation (default status).' },
            args: { type: 'array', items: { type: 'string' }, description: 'Optional extra git arguments.' },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: `Remote git ${args?.action || 'status'}`, kind: 'read', rawInput: args }),
        execute: async (args, exec) => {
          const { peerId, projectId } = this.#resolvePeerAndProject(args, exec);
          return await this.peerServer.callPeer(peerId, 'fs.gitInfo', {
            projectId,
            action: args?.action || 'status',
            args: Array.isArray(args?.args) ? args.args : [],
          }, { signal: exec?.signal });
        },
      },

      {
        name: 'peer_sync_project',
        host: 'independent',
        description: 'Preview or run 3-way mirror sync (pull, push, or two-way) for a configured local<->remote project mirror.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['mirrorId'],
          properties: {
            mirrorId: { type: 'string', description: 'Mirror ID from peer_list_devices.' },
            direction: { type: 'string', enum: ['pull', 'push', 'both'], description: 'Sync direction (default both).' },
            dryRun: { type: 'boolean', description: 'Preview diff without modifying files (default false).' },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: `Sync mirror: ${args?.mirrorId}`, kind: 'other', rawInput: args }),
        execute: async (args) => {
          const direction = args?.direction || 'both';
          if (args?.dryRun) {
            return await this.mirrorSync.preview(args.mirrorId, direction);
          }
          return await this.mirrorSync.sync(args.mirrorId, { direction });
        },
      },

      {
        name: 'peer_sync_dsh',
        host: 'independent',
        description: 'Preview diff or sync DeepSeek Harness state (sessions, plugins, skills, settings, credentials) with a paired PC.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            peerId: { type: 'string', description: 'Paired peer ID or name.' },
            direction: { type: 'string', enum: ['pull', 'push', 'both'], description: 'Sync direction (default both).' },
            categories: {
              type: 'array',
              items: { type: 'string', enum: [...SYNC_CATEGORIES] },
              description: 'Subset of categories to sync (defaults to configured categories).',
            },
            dryRun: { type: 'boolean', description: 'Preview differences without writing files.' },
          },
        },
        output: out,
        presentCall: args => ({ card: 'generic', title: `Sync DSH (${args?.direction || 'both'})`, kind: 'other', rawInput: args }),
        execute: async (args, exec) => {
          const peerId = this.#resolvePeerId(args?.peerId, exec);
          const state = this.configStore.getState();
          const categories = Array.isArray(args?.categories) && args.categories.length > 0
            ? args.categories
            : state.sync.categories;
          return await this.syncEngine.syncWithPeer(this.peerServer, peerId, {
            direction: args?.direction || 'both',
            categories,
            dryRun: Boolean(args?.dryRun),
            installPlugins: state.sync.installPluginsOnPull,
          });
        },
      },
    ];
  }

  /**
   * Build the dynamic system prompt section describing paired PCs, session remote proxy, & active remote binding.
   */
  renderPromptSection(assembleCtx = undefined) {
    const state = this.configStore.getState();
    const peers = this.peerServer.getPeersStatus();
    const sessionRemote = this.#resolveSessionRemoteWorkspace(assembleCtx?.session);
    const cloudCfg = state.cloud || {};
    const cloudAuthed = Boolean(this.githubAuth?.getStatus?.()?.authenticated);
    const showCloud = Boolean(cloudCfg.enabled || cloudAuthed);
    const showPeer = Boolean(peers.length > 0 || state.activeRemote || sessionRemote);
    if (!showCloud && !showPeer) return '';

    const lines = [];
    if (showCloud) {
      const st = this.cloudStateSync?.getStatus?.();
      const auth = this.githubAuth?.getStatus?.();
      lines.push('[DSH Cloud Sync]');
      lines.push(
        `GitHub Cloud Sync: ${cloudCfg.paused ? 'PAUSED' : 'ACTIVE'} (account=${auth?.login || 'not-connected'}, state=${st?.state || 'idle'}, lastSync=${st?.lastSyncAt || 'never'}).`,
      );
      if (st?.restartRequired) {
        lines.push(`Restart recommended to load synced changes: ${(st.restartReasons || []).join(', ')}.`);
      }
      if (st?.vaultNeedsUnlock) {
        lines.push('Encrypted Vault is locked on this PC — ask the user to unlock with their 256-bit Recovery Key in Multi-PC -> Vault & Backups.');
      }
      lines.push('Use `cloud_sync_status`, `cloud_sync_now`, `cloud_sync_projects`, `cloud_sync_resolve_conflict`, and `cloud_preflight_check` when helping with Cloud Sync.');
    }
    if (showPeer) {
      lines.push('[Multi-PC Remote Workspace & Sync]');
    }
    if (peers.length > 0) {
      lines.push(
        'Paired PCs: ' + peers.map(p => `${p.deviceName} (${p.platform}, id=${p.deviceId}, ${p.online ? 'ONLINE' : 'offline'})`).join('; '),
      );
    }
    if (sessionRemote) {
      lines.push(
        `SESSION REMOTE WORKSPACE PROXY: This session belongs to remote PC "${sessionRemote.peerName}" (peerId="${sessionRemote.peerId}"), project "${sessionRemote.projectName}" (projectId="${sessionRemote.projectId}", remotePath="${sessionRemote.remotePath}", localProxy="${sessionRemote.localPath}").`,
        `The real project files and runtime dependencies live on "${sessionRemote.peerName}" at "${sessionRemote.remotePath}", NOT inside the local proxy folder.`,
        'Always use the `peer_*` tools (`peer_list_dir`, `peer_read_file`, `peer_edit_file`, `peer_write_file`, `peer_delete_path`, `peer_search_files`, `peer_run_command`, `peer_git`) for project work (peerId/projectId automatically target this workspace\'s remote project when omitted).',
      );
    } else if (state.activeRemote) {
      const ar = state.activeRemote;
      lines.push(
        `ACTIVE REMOTE PROJECT BOUND: You are currently working on remote PC "${ar.peerName}" (peerId="${ar.peerId}"), project "${ar.projectName}" (projectId="${ar.projectId}", path="${ar.remotePath}").`,
        `Even when continuing a synced session whose earlier turns used local tools (read, edit, write, pwsh, glob, grep), the project files and runtime dependencies live on "${ar.peerName}" at "${ar.remotePath}", NOT on this local PC.`,
        'Always use the `peer_*` tools (`peer_list_dir`, `peer_read_file`, `peer_edit_file`, `peer_write_file`, `peer_delete_path`, `peer_search_files`, `peer_run_command`, `peer_git`) for project work so commands execute on the remote PC with its installed dependencies (peerId/projectId default to this active remote project when omitted).',
      );
    } else if (peers.length > 0) {
      lines.push(
        'If you are continuing a synced session whose workspace path is missing on this PC, call `peer_list_devices` / `peer_list_projects` and use `peer_*` tools to inspect, edit, and run commands directly on the paired host PC where the project and its dependencies live.',
      );
    }
    return lines.join('\n');
  }

  /**
   * Attach tools, prompt section, and runtime skill onto Cordis ctx.
   */
  attach(ctx) {
    const cloudTools = this.buildCloudToolDefinitions();
    const peerTools = this.buildPeerToolDefinitions();

    ctx.inject(['tools'], (toolCtx) => {
      toolCtx.effect(() => {
        const cloudDisposers = [];
        for (const def of cloudTools) {
          const disp = toolCtx.tools.register(def);
          if (typeof disp === 'function') cloudDisposers.push(disp);
        }

        let peerDisposers = [];
        const syncPeerRegistrations = () => {
          const want = this.shouldExposePeerTools();
          if (want && peerDisposers.length === 0) {
            for (const def of peerTools) {
              const disp = toolCtx.tools.register(def);
              if (typeof disp === 'function') peerDisposers.push(disp);
            }
          } else if (!want && peerDisposers.length > 0) {
            for (const d of peerDisposers.reverse()) {
              try { d(); } catch { /* ignore */ }
            }
            peerDisposers = [];
          }
        };
        syncPeerRegistrations();
        const unsubCfg = this.configStore.onChange(() => syncPeerRegistrations());

        return () => {
          unsubCfg();
          for (const d of peerDisposers.reverse()) {
            try { d(); } catch { /* ignore */ }
          }
          for (const d of cloudDisposers.reverse()) {
            try {
              d();
            } catch {
              // ignore
            }
          }
        };
      }, 'dsh-multi-pc: tools');
    });

    ctx.inject(['systemPrompt'], (promptCtx) => {
      promptCtx.effect(() => {
        const disp = promptCtx.systemPrompt.section({
          name: 'dsh-multi-pc',
          order: 880,
          text: assembleCtx => this.renderPromptSection(assembleCtx),
        });
        return typeof disp === 'function' ? disp : undefined;
      }, 'dsh-multi-pc: systemPrompt');
    });

    ctx.inject(['skills'], (skillCtx) => {
      skillCtx.effect(() => {
        const disp = skillCtx.skills.register({
          name: 'multi-pc-remote',
          description: 'Manage GitHub-backed DSH Cloud Sync (client settings, plugins, sessions, workspaces, skills, encrypted vault, continuous project sync, and Preflight Doctor) and optional Legacy P2P remote workspaces.',
          whenToUse: 'Use whenever the user mentions Cloud Sync, syncing across PCs, GitHub backup, Recovery Key vault, missing dependencies/Preflight Doctor, or working on a project from another computer.',
          source: 'runtime',
          invocation: { modelInvocable: true, userInvocable: true },
          content: buildSkillMarkdown(),
        });
        return typeof disp === 'function' ? disp : undefined;
      }, 'dsh-multi-pc: skill');
    });
  }
}
