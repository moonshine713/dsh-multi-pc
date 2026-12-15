/**
 * DSH AI Agent Integration:
 * - Registers 12 `peer_*` tools on `ctx.tools` (plain ToolDefinition objects with zero @deepseek-ai runtime imports)
 * - Injects a dynamic `dsh-multi-pc` systemPrompt section showing paired PCs & any active remote project binding
 * - Registers a runtime skill `multi-pc-remote` on `ctx.skills`
 */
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

Use the \`peer_*\` tools whenever the user wants to work on a project hosted on another paired computer or sync DeepSeek Harness state between machines.

## Workflow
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
    this.identity = opts.identity;
    this.logger = opts.logger;
  }

  #resolvePeerId(peerIdArg) {
    const peers = this.peerServer.getPeersStatus();
    if (!peerIdArg) {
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

  #resolvePeerAndProject(args = {}) {
    const peerId = this.#resolvePeerId(args.peerId);
    const bound = this.configStore.getState().activeRemote;
    const projectId = args.projectId || (bound && bound.peerId === peerId ? bound.projectId : undefined);
    if (!projectId) {
      throw new Error('projectId is required (call peer_list_projects or bind an active remote project in the Multi-PC panel)');
    }
    return { peerId, projectId };
  }

  buildToolDefinitions() {
    const out = jsonOutputContract();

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
        execute: async () => {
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
          const peerId = this.#resolvePeerId(args?.peerId);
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
          const { peerId, projectId } = this.#resolvePeerAndProject(args);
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
          const { peerId, projectId } = this.#resolvePeerAndProject(args);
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
          const { peerId, projectId } = this.#resolvePeerAndProject(args);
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
          const { peerId, projectId } = this.#resolvePeerAndProject(args);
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
          const { peerId, projectId } = this.#resolvePeerAndProject(args);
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
          const { peerId, projectId } = this.#resolvePeerAndProject(args);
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
          const { peerId, projectId } = this.#resolvePeerAndProject(args);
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
          const { peerId, projectId } = this.#resolvePeerAndProject(args);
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
        execute: async (args) => {
          const peerId = this.#resolvePeerId(args?.peerId);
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
   * Build the dynamic system prompt section describing paired PCs & active remote binding.
   */
  renderPromptSection() {
    const state = this.configStore.getState();
    const peers = this.peerServer.getPeersStatus();
    if (peers.length === 0 && !state.activeRemote) return '';

    const lines = ['[Multi-PC Remote Workspace & Sync]'];
    if (peers.length > 0) {
      lines.push(
        'Paired PCs: ' + peers.map(p => `${p.deviceName} (${p.platform}, id=${p.deviceId}, ${p.online ? 'ONLINE' : 'offline'})`).join('; '),
      );
    }
    if (state.activeRemote) {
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
    const tools = this.buildToolDefinitions();

    ctx.inject(['tools'], (toolCtx) => {
      toolCtx.effect(() => {
        const disposers = [];
        for (const def of tools) {
          const disp = toolCtx.tools.register(def);
          if (typeof disp === 'function') disposers.push(disp);
        }
        return () => {
          for (const d of disposers.reverse()) {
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
          text: () => this.renderPromptSection(),
        });
        return typeof disp === 'function' ? disp : undefined;
      }, 'dsh-multi-pc: systemPrompt');
    });

    ctx.inject(['skills'], (skillCtx) => {
      skillCtx.effect(() => {
        const disp = skillCtx.skills.register({
          name: 'multi-pc-remote',
          description: 'Work on projects hosted on another paired PC (browse/read/edit/search files, run commands/git) and sync DSH sessions, plugins, skills, settings, and credentials across PCs.',
          whenToUse: 'Use whenever the user mentions another PC, remote computer, syncing DSH sessions/plugins/settings, or working on a project located on another computer.',
          source: 'runtime',
          invocation: { modelInvocable: true, userInvocable: true },
          content: buildSkillMarkdown(),
        });
        return typeof disp === 'function' ? disp : undefined;
      }, 'dsh-multi-pc: skill');
    });
  }
}
