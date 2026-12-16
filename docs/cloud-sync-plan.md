# DSH Cloud Sync — Feasibility Study & Engineering Plan

> **Target Plugin:** `dsh-multi-pc` (`v2.0` evolution)
> **Goal:** Replace manual PC-to-PC pairing and live remote workspaces with a **Chrome-Sync-style, GitHub-backed continuous cloud sync** for both **DeepSeek Harness (DSH) client state** and **project workspaces**, plus a **3-Layer New-PC Dependency & CLI Bootstrap**, without ever polluting production/public/customer GitHub branches or interfering with CI/CD deploys.

---

## 1. Executive Summary & Feasibility Matrix

### Verdict: Highly Feasible (~90% Achievable)

Moving from synchronous P2P pairing (`ws` + LAN/Tailscale/Cloudflare tunnels) to asynchronous **GitHub-backed Cloud Sync** eliminates the biggest operational constraint of P2P: **both PCs no longer need to be online at the same time**.

Approximately **60% of the domain logic already exists** in this repository (`lib/sync-engine.js`, `lib/session-codec.js`, `lib/paths.js`, `lib/mirror-sync.js`, `lib/crypto.js`), and standard developer tooling (`git 2.56+` and `gh` CLI) works cleanly across Windows, macOS, and Linux.

However, **two naive implementations will break in practice** and must be explicitly designed around:

1. **Pushing WIP branches (`refs/heads/dsh-sync-*`) directly to a project's own GitHub repo** will trigger **Vercel/Netlify/Cloudflare preview builds, GitHub Actions CI, PR banners**, and **leak unfinished local code on public or client repos**.
2. **Pushing plaintext credentials or binary `.v4.jsonl.zstd` session files directly to GitHub** will trigger **GitHub Secret Scanning / Push Protection rejections or automatic token revocation** (even on private repos) and **rapidly bloat Git packfiles** because binary `.zstd` blobs do not delta-compress well.

### Category-by-Category Feasibility

| Sync Domain | Feasibility | Current Footprint / Reality | Design Requirement |
|---|---|---|---|
| **Models, providers & plugin settings** (`cordis.patch.yml`, `desktop-preferences*.json`, `desktop-theme.json`, `desktop-locale.json`, `storages/*`) | **95%** | `cordis.patch.yml` holds `agent-default-model`, `llm-pi-ai` custom model definitions, `llm-deepseek`, MCP connectors, permission presets, and plugin configs. | Exclude machine-local overrides (`desktop-next.cordis.patch.json`, `desktop-window-state.json`, `logs/`, `dsh-config-manager/`, `free-search-*.json`). Apply live via Cordis Host services where supported; show a restart prompt for Electron shell preferences. |
| **Plugins & bundles** (`profiles/<profile>/package.json`, `pnpm-workspace.yaml`, local `.tgz` tarballs) | **90%** | Profile dependencies and active `dsh.profile.bundles` list are portable once local `file:` `.tgz` paths are rewritten. | Sync manifest + portable `.tgz` tarballs (never `node_modules/` or `pnpm-lock.yaml`). Run `pnpm install --no-frozen-lockfile` on pull + reconcile pending bundles. **Caveat:** newly installed plugins require a DSH restart to load into memory. |
| **Sessions & threads** (`~/.dsh/sessions/**`) | **85–90%** | Observed 49 `.v4.jsonl.zstd` files (~16.78 MB total on disk). | **Decompress** `.v4.jsonl.zstd` to canonical UTF-8 `.v4.jsonl` with `header.cwd` normalized to `workspace:<id>` in Git so appends delta-compress by ~95%+. Recompress locally on pull and update `session_projcache`. **Caveat:** active in-memory chat tabs will not hot-stream external edits mid-turn until reopened/reloaded. |
| **Credentials, API keys & OAuth** (`.credentials.yaml`, `agy-accounts/`, `agy-next-oauth.json`, `workbuddy-vault/`) | **90% (Encrypted Only)** | Plaintext keys will fail GitHub Push Protection or get auto-revoked. | **Client-side AES-256-GCM Vault** (`scrypt` KDF + auto-generated 256-bit Recovery Key stored locally only). Machine-local tokens (`client-connection/browser-session`, `deepseek-account-platform/device`, `host-authentication-token/*`) remain excluded. **Caveat:** rotating single-use OAuth refresh tokens can require re-auth if two PCs refresh while offline simultaneously. |
| **Workspaces & Git worktrees** (`storages/workspace.json`) | **95%** | Multiple workspaces can share one Git remote (e.g., `shohozbiz` main checkout + linked worktree `shohozbiz-pr-woo` both pointing to `DokanOS.git`). | Key everything by **Workspace ID** (never by repo URL alone). Maintain per-PC `workspaceId -> localPath` mappings and support one-click **"Clone & Sync Here"** (plus optional auto-clone toggle) on new PCs. |
| **Continuous project file sync** (Git & non-Git projects) | **85–90%** | Must sync uncommitted edits, untracked files, deletions, and unpushed local commits without touching production branches. | Use **Origin-Relative Delta + Unpushed Bundle** stored in a separate private `dsh-sync-projects` repo under orphan branches `ws/<workspaceId>`. **Hard limits:** GitHub rejects files > 100 MB (enforce 50 MB guardrail); ignored artifacts (`node_modules`, `dist`, `.next`) remain local; latency is near-real-time (~15–30s). |
| **Project `.env` & local secrets** | **Opt-In (Encrypted)** | `.env` files are gitignored and sensitive. | Included in Phase 3: explicit per-project **Encrypted Secrets** list encrypted with the Vault AES-256-GCM key (never plaintext). |
| **New-PC dependencies, runtimes & CLIs** | **~95% Auto / ~70% Guided** | Projects rely on npm/pnpm/bun/uv/etc. plus global CLIs (`gh`, `bun`, `vercel`, `codex`, `claude`) and OS services. | Sync declarative `environment/toolchain.json` + project lockfile metadata; run **Preflight Doctor** + per-project post-clone install on user approval (see Section 5). |

---

## 2. Two-Repo Private GitHub Architecture

To guarantee **zero interference** with production branches, CI/CD pipelines, preview deployments, and public/team repositories, all cloud sync data lives in **two dedicated private GitHub repositories** under the user's GitHub account:

```mermaid
flowchart LR
  subgraph PC1["PC 1 (Windows / macOS / Linux)"]
    DSH1["DSH Client (~/.dsh)"]
    PROJ1["Local Workspaces (Git / Non-Git)"]
  end

  subgraph GH_PRIVATE["User Private Sync Repos (GitHub)"]
    STATE["Repo 1: dsh-sync-state (private) / branch: main"]
    PSYNC["Repo 2: dsh-sync-projects (private) / branch: ws/<workspaceId>"]
  end

  subgraph GH_PROD["Real Project Repos (Public / Team / Client)"]
    ORIGIN["origin (DokanOS, dsh-multi-pc) — NEVER touched by auto-sync"]
  end

  subgraph PC2["PC 2 (Another Machine)"]
    DSH2["DSH Client (~/.dsh)"]
    PROJ2["Local Workspaces (Cloned from origin + overlay)"]
  end

  DSH1 <-->|"Push on flush/change; Pull via ETag 304 poll"| STATE
  STATE <-->|"Hydrate & reconcile"| DSH2

  PROJ1 <-->|"Delta + unpushed bundle"| PSYNC
  PSYNC <-->|"Delta + unpushed bundle"| PROJ2

  PROJ1 -.->|"Manual git push / pull only"| ORIGIN
  PSYNC -.->|"No writes to origin"| ORIGIN
  PROJ2 -.->|"Manual git push / pull only"| ORIGIN
```

### Why This Topology Beats Pushing Sync Branches to Project Repos

- **Zero CI / Preview Deployment Triggers:** Vercel, Netlify, Cloudflare Pages, and GitHub Actions often auto-build every pushed branch. Storing WIP in `dsh-sync-projects` keeps project repos 100% quiet.
- **Zero Public WIP Leaks:** Public repositories (such as `dsh-multi-pc`) and shared client/org repositories never receive unfinished code, personal prompts, or temp files.
- **Works Without Write Permissions on Synced Forks/Clones:** Even if a workspace clones a repo where you don't own branch permissions, project sync still works via your private `dsh-sync-projects` repo.
- **Zero Local Git History Pollution:** Auto-sync never runs `git checkout`, never touches `.git/index`, and never creates noisy `"WIP autosync"` commits in your project's `git log`.

### Repository Directory Layouts

#### Repo 1: `dsh-sync-state` (Private, branch `main`)

```text
dsh-sync-state/
├── manifest.json                   # Schema version, known devices, per-device last-sync metadata
├── environment/
│   ├── toolchain.json              # Declarative runtimes, global CLIs & cross-OS package refs
│   └── dotfiles/                   # Optional opt-in portable CLI configs (e.g. .gitconfig, AI CLIs)
├── profile/
│   ├── package.json                # Portable dependencies & dsh.profile.bundles
│   ├── cordis.patch.yml            # Models, providers, MCP servers, permissions, plugin configs
│   ├── pnpm-workspace.yaml         # Workspace config if present
│   └── local-tarballs/
│       └── *.tgz                   # Portable local plugin tarballs (<= 25 MB each)
├── settings/
│   ├── desktop-locale.json
│   ├── desktop-theme.json
│   ├── desktop-preferences.json
│   ├── desktop-preferences-extra.json
│   ├── orchestrator-workers.json
│   └── storages/
│       ├── codegraph-projects.json # Path-normalized project metadata where portable
│       ├── dsh_t3_inbox/**
│       ├── dsh_t3_inbox_settings/**
│       └── remote_config/**
├── workspaces/
│   └── workspaces.json             # Canonical workspaceId, title, git remote URL, worktree info
├── skills/
│   └── **                          # ~/.dsh/skills/**
├── sessions/
│   └── <sessionId>/
│       └── session.v4.jsonl        # Decompressed UTF-8 log with header.cwd = "workspace:<id>"
└── vault/
    ├── vault.meta.json             # scrypt parameters + key-verification tag (no secret)
    ├── credentials.yaml.enc.json   # Encrypted portable .credentials.yaml
    ├── agy-next-oauth.json.enc.json
    ├── agy-accounts/<file>.enc.json
    ├── workbuddy-vault/<file>.enc.json
    ├── workbuddy-auth.json.enc.json
    └── cli-auth/<name>.enc.json    # Optional encrypted CLI tokens (e.g. .npmrc auth)
```

#### Repo 2: `dsh-sync-projects` (Private, one orphan branch per workspace: `ws/<workspaceId>`)

Each workspace gets an **independent orphan branch** (`ws/<workspaceId>`) so a PC only clones/fetches the workspaces it actively syncs, and branches can be independently pruned/compacted.

```text
branch: ws/<workspaceId>
├── state.json                      # Metadata: mode ('git-delta' | 'snapshot'), repoUrl, branch,
│                                   # headSha, originBaseSha, isWorktree, deletedTracked[],
│                                   # dirtyFiles { relPath: sha256 }, bootstrap{}, updatedBy, updatedAt
├── unpushed.bundle                 # Output of `git bundle create` for `HEAD --not --remotes=origin`
│                                   # (omitted whenever HEAD is already on origin)
├── staged.patch                    # Optional staged index diff preserving staged vs unstaged split
├── overlay/
│   └── <relPath>                   # Modified tracked files + untracked non-ignored files only
└── secrets/
    └── <relPath>.enc.json          # Opt-in AES-256-GCM encrypted `.env` / `.env.local` files
```

---

## 3. DSH Client State Sync ("Chrome Sync" Engine)

### 3.1 Strict Allowlist & Exclusion Rules

Reuses and tightens the boundaries established in `lib/sync-engine.js` (`HARD_EXCLUDE_ROOT_DIRS`, `HARD_EXCLUDE_FILES`, `AGY_LOCAL_EXCLUDES`, `isMachineLocalCredentialRecord`):

- **Never Synced (Machine-Local / Ephemeral / Foreign Sync Engines):**
  - `electron-user-data/`, `logs/`, `recovery/`, `dsh-runtimes/`, `dsh-market/`, `remote-terminal/`, `remote-web-ui-registry/`, `.ds-harness-remote-migration/`, `multi-pc/`, `cloud-sync/`
  - `dsh-sync/`, `dsh-config-manager/`, `config-sync-gh.json` (prevents conflict loops with other config sync tools)
  - `desktop-window-state.json`, `.anonymous-user-id`, `.dsh-remote-install-id`, `unlag-reload.log`, `proactive-cooldown.json`, `free-search-activity.json`, `free-search-payloads.json`, `.workbuddy-*.json`
  - `profiles/<profile>/node_modules/`, `profiles/<profile>/cache/`, `profiles/<profile>/pnpm-lock.yaml`, `profiles/<profile>/hub.log`, `profiles/<profile>/desktop-next.cordis.patch.json`, `profiles/<profile>/desktop-next.runtime.patch.json`, `profiles/<profile>/.plugin-manager/`, `profiles/<profile>/.dsh-market/`, `profiles/<profile>/package.json.bak-*`
  - `storages/session_projcache/` (rebuilt locally from synced sessions), `storages/community_market/`
  - Machine-local credential records inside `.credentials.yaml`:
    - `client-connection/browser-session`
    - `client-remote-connection/browser-session`
    - `deepseek-account-platform/device`
    - `host-authentication-token/*`

### 3.2 Session Portability & Delta Optimization

Raw DSH sessions (`~/.dsh/sessions/<slug>/<sessionId>/session.v4.jsonl.zstd`) present three problems if committed directly to Git:
1. Binary `.zstd` files do not delta-compress well across incremental turn appends.
2. The directory `<slug>` and Line-0 `header.cwd` encode OS-specific absolute paths (e.g., `E:\Work\Web Development\DSH` vs `/Users/name/DSH`).
3. Two PCs editing the same session offline would corrupt a blind overwrite.

**Solution:**
- **Canonical Git Storage:** On export, decompress `.v4.jsonl.zstd` using Node's built-in `zlib.zstdDecompressSync` (`lib/session-codec.js`), normalize Line-0 `header.cwd` to a portable token (`workspace:<workspaceId>` or `workspace:default`), and store as `sessions/<sessionId>/session.v4.jsonl`.
  - Git stores incremental conversation turns as tiny line-append deltas (~95%+ smaller pack history).
- **Local Hydration:** On pull, resolve `workspace:<workspaceId>` -> local workspace path on this PC (via local `workspaceId -> localPath` map or default workspace), rewrite Line-0 `header.cwd`, recompress to `<localSlug>/<sessionId>/session.v4.jsonl.zstd`, update `storages/session_projcache` (`buildSessionProjCacheRecord`), and attach to `storages/workspace.json` (or via live `ctx.workspaceRegistry` / `ctx.storageDomain`).
- **Append vs Conflict Resolution:**
  - Compare `localEventLines` vs `remoteEventLines` using `isEventPrefix()` from `lib/session-codec.js`:
    - If one is a strict append-only prefix of the other, **fast-forward cleanly** with zero conflict.
    - If both diverged from a common prefix (offline turns on two PCs in the same thread), keep the local session intact and materialize the incoming branch as a **forked sibling session** (`<sessionId>-conflict-<device>-<ts>`) registered in the same workspace so zero conversation history is ever lost.

### 3.3 Zero-Knowledge Encrypted Vault

- **Key Derivation & Storage (Locked Decision: Auto-Generated 256-Bit Recovery Key):**
  - First-time setup auto-generates a cryptographically random **256-bit Recovery Key** (shown once in the UI with one-click copy/save for a password manager).
  - Derives a 32-byte encryption key via `crypto.scryptSync`, writes `vault/vault.meta.json` containing the random salt and an encrypted verification tag (`"dsh-cloud-vault-v1"`), and saves the local key strictly at `~/.dsh/cloud-sync/vault.key` (mode `0600`).
  - The Recovery Key and derived raw key are **never pushed to GitHub**.
  - On each secondary PC, the user signs in to GitHub and pastes the Recovery Key once to unlock credential and encrypted `.env` hydration automatically.
- **Envelope Format (`vault/*.enc.json`):**
  ```json
  {
    "version": 1,
    "alg": "aes-256-gcm",
    "kdf": "scrypt",
    "iv": "<base64-12-bytes>",
    "tag": "<base64-16-bytes>",
    "ciphertext": "<base64>"
  }
  ```
- **OAuth Refresh Token Caveat:** Single-use rotating OAuth refresh tokens (`agy-next-oauth.json`, `agy-accounts/*`) can invalidate an older copy if two machines refresh concurrently while offline. Mitigation: pull vault state immediately on wake/startup before background account refresh runs, and surface an explicit "Re-authenticate account" warning if an HTTP 401/`invalid_grant` is detected.

### 3.4 Live Host Integration vs Restart Boundaries

Using DSH's Cordis Host services:
- **Applied Live (No Restart Required):**
  - New workspaces & session attachments via `ctx.workspaceRegistry` and `ctx.storageDomain.get('workspace')`
  - Cold session cache hydration via `ctx.storageDomain.get('session_projcache')`
  - Plugin config updates via `ctx.configEditor` (where entries are addressable in `cordis.patch.yml`)
  - Credentials & API keys via `ctx.credentials` (per-operation reads pick up changes on the next request)
  - Skills updates (`~/.dsh/skills/**`)
- **Requires DSH Restart (Banner Prompt Shown in UI):**
  - Newly added/removed plugins or `.tgz` bundles (`profiles/<profile>/package.json`) after `pnpm install`
  - Electron shell preferences (`desktop-theme.json`, `desktop-locale.json`, `desktop-preferences*.json`)
  - Currently open in-memory chat sessions (must reopen/reload tab to see pulled turns)

---

## 4. Continuous Project Sync Engine

### 4.1 Git-Backed Mode: Origin-Relative Delta + Unpushed Bundle

For every workspace where `git rev-parse --is-inside-work-tree` succeeds and an `origin` remote exists:

1. **Detection & Identity:**
   - Detect `gitTopLevel`, `gitCommonDir`, `isWorktree` (`gitTopLevel !== parent(gitCommonDir)`), `remoteUrl` (`git remote get-url origin`), current `branch`, `HEAD` SHA, and `originBaseSha` (`git merge-base HEAD origin/<branch>` or `refs/remotes/origin/*`).
   - Identify the workspace strictly by `workspaceId` (so two worktrees of the same repo like `shohozbiz` and `shohozbiz-pr-woo` sync on separate orphan branches `ws/<workspaceId>`).
2. **Capture on Push (PC A):**
   - Scan modified tracked files + untracked non-ignored files (honoring `.gitignore` + default ignores `.git`, `node_modules`, `dist`, `.next`, `.nuxt`, `build`, `.DS_Store`, `Thumbs.db` + 50 MB per-file guardrail).
   - Detect deleted tracked files (`git ls-files --deleted`).
   - Inspect project lockfiles & manifest toolchain metadata to populate the `bootstrap` block (`packageManagers`, `requiredClis`, optional `postBootstrap`).
   - If `HEAD` has commits not yet reachable from any `refs/remotes/origin/*` ref (`git rev-list --count HEAD --not --remotes=origin > 0`), generate `unpushed.bundle`:
     ```bash
     git bundle create <tmp>/unpushed.bundle HEAD --not --remotes=origin
     ```
     *(If `HEAD` is already pushed to `origin`, omit `unpushed.bundle` completely.)*
   - Optionally capture staged index state (`git diff --cached --binary > staged.patch`).
   - Encrypt any opt-in `.env` / `.env.local` paths listed in the workspace's `encryptedSecrets` config into `secrets/<relPath>.enc.json` (included in Phase 3).
   - Write `state.json` + `overlay/` + optional `unpushed.bundle` + `staged.patch` + `secrets/` into the shadow clone at `~/.dsh/cloud-sync/projects-cache/<workspaceId>/` and push to `dsh-sync-projects` branch `ws/<workspaceId>`.

#### Example `state.json` Schema (`ws/<workspaceId>`)

```json
{
  "schemaVersion": 1,
  "workspaceId": "ad882263-e236-4d26-ae85-cab50694772f",
  "title": "Main",
  "mode": "git-delta",
  "repoUrl": "https://github.com/mujahidul1slam/DokanOS.git",
  "isWorktree": true,
  "branch": "main",
  "headSha": "a1b2c3d4e5f6...",
  "originBaseSha": "9f8e7d6c5b4a...",
  "hasUnpushedBundle": true,
  "deletedTracked": ["src/old-helper.ts"],
  "dirtyFiles": {
    "src/components/Cart.tsx": { "sha256": "...", "size": 4812 },
    "src/new-draft.ts": { "sha256": "...", "size": 1024 }
  },
  "encryptedSecrets": [".env.local"],
  "bootstrap": {
    "packageManagers": [
      { "subdir": ".", "manager": "pnpm", "lockfile": "pnpm-lock.yaml", "lockfileSha256": "..." },
      { "subdir": ".opencode", "manager": "npm", "lockfile": "package-lock.json", "lockfileSha256": "..." }
    ],
    "requiredClis": ["node", "pnpm", "bun"],
    "postBootstrap": []
  },
  "updatedByDeviceId": "dev-8f31c2",
  "updatedByDeviceName": "DESKTOP-HOME",
  "updatedAt": "2026-12-16T01:40:00.000Z"
}
```

3. **Hydrate & Reconcile on Pull (PC B):**
   - **If workspace is not yet on PC B (Locked Decision: One-Click "Clone & Sync Here" + Optional Auto-Clone Toggle):**
     - By default, surface cloud workspaces from other PCs in the **Synced Projects** list with a one-click **"Clone & Sync Here"** action (letting the user pick the target folder or accept the configured Projects Root, e.g. `~/DSH-Projects/<slug>`).
     - An optional setting enables full automatic cloning into the default Projects Root when desired.
     - On hydration: if `mode === 'git-delta'`, clone `repoUrl` (or attach as a linked worktree if another workspace already holds the primary checkout), register the workspace in DSH, record `workspaceId -> localPath`, apply `unpushed.bundle` + `overlay/`, and prompt/run Layer 1 dependency bootstrap (`pnpm install` / etc.). If `mode === 'snapshot'`, materialize files directly into the target directory.
   - **Check Safety Guards first** (see Section 4.2): abort/defer if an AI agent is actively running a turn in this workspace, or if `.git/MERGE_HEAD`, `.git/REBASE_HEAD`, `.git/CHERRY_PICK_HEAD`, or `.git/index.lock` exists.
   - **Apply Unpushed Bundle (if present):**
     - Save safety backup ref before advancing: `git update-ref refs/dsh-sync-backup/<ts> HEAD`.
     - Fetch `unpushed.bundle` (`git fetch <bundle> HEAD:refs/dsh-sync-incoming/<branch>`).
     - If local branch matches `remote.originBaseSha` cleanly (clean working tree and fast-forwardable), advance local branch via `git merge --ff-only`.
     - If local has diverged commits (PC B also committed offline on the same branch), **do not overwrite**—record a branch divergence prompt with one-click actions ("Create Temp Sync Branch", "Rebase Local on Synced", "Keep Local").
   - **Apply 3-Way File Overlay (`baseSnapshot` vs `localDirty` vs `remoteDirty`) (Locked Decision: Always Save Conflict Copy):**
     - **Remote changed/added, local unchanged since `base`:** write file from `overlay/` atomically.
     - **Remote deleted (`deletedTracked` or removed from `overlay` while unchanged locally):** remove local file (or restore from `HEAD` if reverted to clean).
     - **Both local and remote modified the same file differently:** keep the local file completely untouched and write the incoming remote version beside it as `<name>.conflict-<device>-<ts><ext>`, raising a UI conflict alert. (Zero risk of silent bad merges.)
   - Decrypt any `secrets/*.enc.json` files if the local Vault is unlocked.
   - Check lockfile hashes against the local machine's last install record to flag any dependency drift (Section 5.1).
   - Persist updated `lastSyncedBase` locally so the next push does not bounce pulled files back.

### 4.2 Conflict & Safety Matrix

| Situation | Behavior | Data Loss Risk |
|---|---|---|
| **AI Agent actively running a turn in workspace** | Subscribes to Cordis `agent/status` (`running` ↔ `idle`); **queues incoming pull** until turn finishes (`idle`). | Zero |
| **User is mid-merge / mid-rebase / `index.lock` active** | Pause auto-sync for that workspace until `.git/MERGE_HEAD`, `REBASE_*`, `index.lock` clear. | Zero |
| **PC B is on a different Git branch with uncommitted edits** | Do NOT auto-switch branches; surface conflict banner ("PC A synced on `feat/x`, PC B has dirty changes on `main`"). | Zero |
| **Both PCs edited the same file offline** | Always keep local file untouched + save incoming file as `<name>.conflict-<device>-<ts><ext>` with a UI conflict alert. | Zero |
| **File > 50 MB or binary build artifact** | Excluded with warning badge in UI (prevents GitHub 100 MB push rejection). | Zero |
| **Windows CRLF vs macOS/Linux LF + POSIX executable bits** | Shadow Git repos force `core.autocrlf=false`, `core.filemode=false`, `core.longpaths=true`. | Eliminates false diffs |

### 4.3 Non-Git Folder Fallback (`mode: 'snapshot'`)

For local folders with no `.git` directory or no GitHub `origin`:
- User can either initialize/connect a GitHub repo from the UI, **or** enable **Cloud Snapshot Mode**.
- Snapshot mode syncs non-ignored source files (`.gitignore` + default ignores, <= 50 MB per file) into `ws/<workspaceId>/files/<relPath>` with full 3-way reconciliation (`base` vs `local` vs `remote`).
- Periodic shallow compaction keeps only the latest ~20 checkpoint commits on `ws/<workspaceId>` so binary/asset edits never bloat history unboundedly.

---

## 5. New-PC Environment & Dependency Bootstrap (3-Layer Strategy)

Binary install directories (`node_modules/`, `.venv/`, `target/`, compiled `.exe` binaries) are **never synced**—native binaries break across OS/CPU architectures and blow past GitHub's 100 MB file and packfile limits. Instead, DSH Cloud Sync stores **declarative dependency recipes and lockfiles** across three layers.

**Feasibility:** **~95% one-click automated** across project lockfile installs, global JS/Python CLIs, and standard dev tools (`corepack` / `mise` / `winget` / `brew`); **~70% guided** (detected with install prompts) for heavy OS-level GUI installers and system daemons.

### 5.1 Layer 1 — Project-Local Dependencies

Projects already declare their local dependency trees via manifests and lockfiles (for example, `shohozbiz` contains root `pnpm-lock.yaml`, `package-lock.json`, `bun.lock`, plus nested `.opencode/package.json` / `.opencode/package-lock.json`; `DSH` contains `package-lock.json`):

- **Auto-Detection (Root & Nested Sub-Packages):**
  - `pnpm-lock.yaml` → `pnpm install`
  - `bun.lock` / `bun.lockb` → `bun install`
  - `yarn.lock` → `yarn install`
  - `package-lock.json` → `npm ci` (fallback `npm install`)
  - `uv.lock` / `pyproject.toml` → `uv sync` (`requirements.txt` → `pip install -r`)
  - `composer.lock` → `composer install`, `Cargo.toml` → `cargo fetch`, `go.mod` → `go mod download`
  - Respects `package.json#packageManager` (e.g. `pnpm@9.x`) via Corepack when multiple lockfiles coexist.
- **Post-Clone Bootstrap:** Right after **"Clone & Sync Here"** hydrates the repo + `unpushed.bundle` + `overlay/`, offer one-click execution of the detected package manager installs (and any user-approved `postBootstrap` steps such as `pnpm db:generate` or `prisma generate`) with live streaming terminal logs.
- **Ongoing Lockfile-Drift Detection:** When PC 1 installs or updates a package, `package.json` and the lockfile sync to PC 2 within seconds. PC 2 compares the incoming lockfile SHA-256 against its local `.dsh-bootstrap-state.json` and surfaces a **"Dependencies changed — Run install"** badge (plus an optional per-project **Trusted Auto-Install** toggle for lockfile-only updates).

### 5.2 Layer 2 — Global Dev CLIs & Runtimes (`environment/toolchain.json`)

DSH Cloud Sync maintains a declarative **`environment/toolchain.json`** file inside `dsh-sync-state`:

- **Auto-Scan on Source PC (with Editable Checklist so machine-specific clutter is excluded):**
  - **Runtime Pins:** detected from `PATH`, `.nvmrc`, `.node-version`, `.tool-versions`, `mise.toml`, `package.json#engines`, and `package.json#packageManager`.
  - **Global JS CLIs:** discovered via `npm list -g --depth=0 --json`, `pnpm list -g --depth=0 --json`, `bun pm ls -g` (e.g., `vercel`, `wrangler`, `supabase`, `@anthropic-ai/claude-code`, `@openai/codex`, `opencode-ai`, `tsx`).
  - **Global Python CLIs:** discovered via `uv tool list` / `pipx list`.
  - **Canonical Cross-OS System CLIs:** mapped by canonical tool ID (`gh`, `ripgrep`, `jq`, `ffmpeg`, `cloudflared`, `docker`, etc.) to cross-platform installers: `mise` (preferred unified runtime/CLI manager when present), `corepack`, `winget` / `scoop` (Windows), `brew` (macOS), and `apt` / `brew` (Linux).
  - **Per-Project `requiredClis`:** tracked in each workspace's `state.json` (auto-inferred from lockfiles/configs and user-editable).

#### Example `environment/toolchain.json` Schema

```json
{
  "schemaVersion": 1,
  "updatedByDeviceName": "DESKTOP-HOME",
  "updatedAt": "2026-12-16T01:45:00.000Z",
  "preferredToolManager": "mise",
  "runtimes": {
    "node": "22.14.0",
    "pnpm": "9.15.0",
    "bun": "1.2.0",
    "python": "3.12",
    "uv": "latest"
  },
  "globalNpm": [
    { "pkg": "vercel", "version": "^41.0.0", "manager": "npm", "enabled": true },
    { "pkg": "@openai/codex", "version": "latest", "manager": "npm", "enabled": true },
    { "pkg": "@anthropic-ai/claude-code", "version": "latest", "manager": "npm", "enabled": true }
  ],
  "globalUvTools": ["ruff", "httpie"],
  "systemTools": [
    { "id": "gh", "winget": "GitHub.cli", "brew": "gh", "apt": "gh", "enabled": true },
    { "id": "ripgrep", "winget": "BurntSushi.ripgrep.MSVC", "brew": "ripgrep", "apt": "ripgrep", "enabled": true },
    { "id": "cloudflared", "winget": "Cloudflare.cloudflared", "brew": "cloudflared", "enabled": true },
    { "id": "docker", "winget": "Docker.DockerDesktop", "brewCask": "docker", "manualOnly": true, "enabled": true }
  ]
}
```

- **New-PC "Preflight Doctor" Wizard:**
  - Compares `environment/toolchain.json` + synced projects' `requiredClis` against local `PATH` and versions, displaying an interactive status matrix:
    - Green: satisfied locally (`git`, `node`, etc.)
    - Red (One-Click Installable): missing runtimes/CLIs with exact OS command preview and **"Install Selected"**
    - Amber (Guided / Manual): heavy GUI or admin prerequisites (e.g., Docker Desktop) with copyable command or download link.
- **Explicit Security Rule (No Silent Execution):**
  - **Never silently execute synced install commands or `postBootstrap` scripts during background sync.** Auto-running shell commands pulled from a remote repo would create a remote-code-execution vector if a GitHub account were compromised.
  - Always display the exact commands to be run inside Preflight Doctor or the Project Bootstrap modal and require explicit user approval (except an explicit, opt-in per-project **Trusted Auto-Install** flag restricted strictly to standard lockfile package installs).

### 5.3 Layer 3 — Global CLI Configs, Auth & OS Services

- **Opt-In Portable Dotfiles (`environment/dotfiles/`):** Non-secret user configs such as `~/.gitconfig` (name, email, aliases) and portable Claude/Codex/OpenCode settings (with machine-local paths/caches stripped).
- **Vault-Only CLI Auth Tokens (`vault/cli-auth/*.enc.json`):** Optional encrypted tokens (e.g., `~/.npmrc` registry tokens) stored strictly inside the AES-256-GCM Vault—never plaintext.
- **Per-PC SSH Keys:** Private SSH keys (`~/.ssh/id_*`) are **never synced**; generate per-machine keys or rely on `gh` HTTPS credential helper.
- **Heavy OS / Daemon Services:** Docker Desktop, local PostgreSQL/MySQL/Redis services, Windows C++ Build Tools, and macOS Xcode Command Line Tools are detected by Preflight Doctor and surfaced as guided setup steps rather than automated silently.

---

## 6. Continuous Sync Loop, Rate-Limit Budget & Authentication

### 6.1 Outbound Triggers (Event-Driven + Debounced)

1. **DSH Client State Triggers (Cordis Events):**
   - `session/flush`, `session/disposed` → queue `sessions` sync (debounce **10s**).
   - `domain/changed`, `settings/document-updated`, `plugin-manager/changed`, `credentials/record-updated`, `credentials/reference-updated`, `skills/change` → queue config/state sync (debounce **5–10s**).
   - Lightweight `fs.watch` on root Electron settings files (`desktop-locale.json`, `desktop-theme.json`, `desktop-preferences*.json`).
2. **Project File Triggers:**
   - Recursive `fs.watch` per active workspace (skipping `.git/objects`, `node_modules`, `dist`, `.next`, `build`, `*.tmp`, `*.swp`) + targeted watch on `.git/HEAD` and `.git/refs/heads/` for commits/branch switches.
   - Debounce **10–15s** with a minimum push cooldown window to batch rapid saves or multi-file AI edits into a single commit + push.

### 6.2 Inbound Polling (Zero Rate-Limit Waste)

GitHub's authenticated API limit is 5,000 requests/hour, and **conditional `304 Not Modified` responses do not count against the rate limit**:

- Poll `GET https://api.github.com/repos/<owner>/<repo>/git/refs/heads/<branch>` with header `If-None-Match: "<lastEtag>"` every **20–30 seconds**.
- `304 Not Modified` → **0 quota consumed, no Git fetch, no disk churn**.
- `200 OK` (ref SHA changed) → immediately run `git fetch` + 3-way reconcile for that specific repo/branch only.
- Also trigger immediate ETag checks on:
  - DSH startup
  - System resume / network online transition
  - Window focus event
  - Manual "Sync Now" click or AI agent tool call

### 6.3 Authentication Flow

Priority order for GitHub credentials (`lib/github-auth.js`):
1. **`gh` CLI Auto-Detect:** Check `gh auth token` if `gh` is installed and signed in (zero setup on existing dev machines).
2. **GitHub OAuth Device Flow:** One-click **"Sign in with GitHub"** button opens the verification URL + 8-char code in the user's browser and polls for an access token—no manual PAT copying required.
3. **Manual PAT Fallback:** Classic or Fine-Grained Personal Access Token (`repo` scope / read+write Contents on the two sync repos).

**Credential Security:**
- Store the GitHub token locally in `~/.dsh/cloud-sync/github-auth.json` (`0600`)—never in `state.json` or `.git/config` remote URLs.
- Pass credentials ephemerally to `git` child processes via a temporary `GIT_ASKPASS` script / environment variables (`GIT_TERMINAL_PROMPT=0`).

---

## 7. Reuse Map & Phased Implementation Roadmap

### 7.1 Existing Code Reuse (`E:\Work\Web Development\DSH`)

| Existing Module | Keep / Refactor Role in `v2.0` |
|---|---|
| [lib/paths.js](../lib/paths.js) | **Reuse directly:** `resolveDshHome`, `resolveProfileDir`, `assertSafeRelativePath`, `writeFileAtomic`, `normalizeRemotePathKey`, `isDefaultWorkspacePath`, `isCompatibleLocalAbsPath`, `sanitizeDirSegment`. |
| [lib/session-codec.js](../lib/session-codec.js) | **Extend:** already provides `hasZstdSupport`, `parseSessionLogBuffer`, `rewriteSessionHeaderCwd`, `isEventPrefix`, `buildSessionProjCacheRecord`. Add canonical `workspace:<id>` CWD token mapping + conflict-fork generator. |
| [lib/sync-engine.js](../lib/sync-engine.js) | **Extract & reuse helpers:** `exportPortableCredentialsYaml`, `isMachineLocalCredentialRecord`, `mergeCordisPatchText`, portable `package.json` + tarball rewriting + pending-bundle reconciliation, `workspace.json` merge, pre-overwrite safety backup/restore, `pnpm` runner. |
| [lib/mirror-sync.js](../lib/mirror-sync.js) | **Reuse patterns:** `scanDirectoryTree`, `.gitignore` compiler, `DEFAULT_IGNORE_NAMES`, 3-way snapshot diffing, `.conflict-<tag>-<ts>` naming, debounced `fs.watch`. |
| [lib/crypto.js](../lib/crypto.js) | **Keep + extend:** keep `sha256Buffer` / `sha256File` and P2P primitives (retained behind the optional Legacy P2P toggle); add vault crypto module (`lib/vault-crypto.js`). |
| [lib/local-api.js](../lib/local-api.js) | **Extend:** keep loopback/same-origin guard + SSE live status push; add `/dsh-multi-pc/cloud/*` and `/dsh-multi-pc/bootstrap/*` endpoints. |
| [lib/client.js](../lib/client.js) | **Redesign primary UI:** make Chrome-Sync-style **Cloud Sync**, **Synced Projects**, **Environment & Preflight**, and **Vault & Backups** primary views; move P2P / Remote Terminal behind an off-by-default **Legacy P2P** toggle. |
| [lib/agent-tools.js](../lib/agent-tools.js) | **Extend:** add `cloud_sync_status`, `cloud_sync_now`, `cloud_sync_projects`, `cloud_sync_resolve_conflict`, and `cloud_preflight_check` (retaining `peer_*` tools when Legacy P2P is enabled). |

### 7.2 Phased Implementation Plan

#### Phase 1 — Core GitHub Transport, Auth & Encrypted Vault
- **New modules:**
  - `lib/github-auth.js`: `gh auth token` probe, GitHub OAuth Device Flow, PAT validator, `0600` local credential store, ephemeral `GIT_ASKPASS` helper.
  - `lib/github-api.js`: Node 22 `fetch` client for GitHub REST API (inspect/auto-create private `dsh-sync-state` and `dsh-sync-projects` repos, ETag `If-None-Match` ref polling, rate-limit/backoff tracking).
  - `lib/git-runner.js`: Safe `execFile('git', ...)` wrapper (`core.autocrlf=false`, `core.filemode=false`, `core.longpaths=true`, token-free env, worktree & merge/rebase/index.lock detection, orphan branch creation, `git bundle create` / `fetch`).
  - `lib/vault-crypto.js`: auto-generated 256-bit Recovery Key, `scrypt` key derivation, `vault.meta.json` verification, AES-256-GCM encrypt/decrypt for credential blobs and opt-in `.env` secrets.
- **Verification:** Unit tests (`test/vault-crypto.test.js`, `test/github-api.test.js`, `test/git-runner.test.js`) covering Recovery Key generation, wrong-key rejection, ETag `304` caching, worktree detection, and merge-state guards.

#### Phase 2 — DSH Client State Cloud Sync ("Chrome Sync" Engine)
- **Refactor & new module:**
  - Extract shared DSH portability/backup/merge utilities from `lib/sync-engine.js` into a shared helper module so Legacy P2P and Cloud Sync share one tested implementation.
  - Extend `lib/session-codec.js` for `workspace:<id>` portable headers, `.v4.jsonl` plain-text export/import, and conflict-fork creation.
  - Create `lib/cloud-state-sync.js`: shadow Git repo at `~/.dsh/cloud-sync/state-repo/`, bidirectional Pull → 3-Way Reconcile → Push, Cordis event subscriptions (`session/flush`, `domain/changed`, `settings/document-updated`, `plugin-manager/changed`, `credentials/*`, `skills/change`), live Host service writes, pre-overwrite safety backups, and restart-needed state flags.
- **Verification:** `test/cloud-state-sync.test.js` using a local bare Git repo (`git init --bare`) simulating PC A (Windows path format) and PC B (POSIX path format) syncing models, `cordis.patch.yml`, plugins, sessions (both append and true conflict-fork), encrypted vault records, and workspaces.

#### Phase 3 — Continuous Project Sync & Dependency Bootstrap
- **New modules:**
  - `lib/cloud-project-sync.js`: auto-discovers DSH workspaces, detects Git root / linked worktree / `origin` remote, manages orphan branches `ws/<workspaceId>` in `dsh-sync-projects`, runs Origin-Relative Delta + Unpushed Bundle sync (and Snapshot mode for non-Git folders), supports one-click **"Clone & Sync Here"** (plus optional auto-clone toggle) on secondary PCs, enforces `agent/status` turn-active deferral, active merge/rebase deferral, always-save conflict copies (`<name>.conflict-<device>-<ts><ext>`), `refs/dsh-sync-backup/<ts>` safety refs, and opt-in encrypted `.env` syncing.
  - `lib/env-bootstrap.js`:
    - Scans local runtimes (`PATH`, `.nvmrc`, `.node-version`, `.tool-versions`, `mise.toml`, `packageManager`), global JS/Python CLIs (`npm -g`, `pnpm -g`, `bun -g`, `uv tool`, `pipx`), and canonical cross-OS system CLIs into `environment/toolchain.json`.
    - Implements **Preflight Doctor** comparison against local `PATH` and resolves safe OS-specific install commands (`mise`, `corepack`, `winget`, `scoop`, `brew`, `apt`) for explicit user-approved execution.
    - Detects per-project lockfiles (root + nested sub-packages), handles post-clone install execution with live logs, and detects ongoing lockfile-hash drift across synced machines.
- **Verification:**
  - `test/cloud-project-sync.test.js` E2E suite verifying:
    1. Uncommitted modifications, untracked files, and tracked deletions syncing PC A → bare `dsh-sync-projects` → PC B → PC A.
    2. Local unpushed commits carried via `unpushed.bundle` and fast-forwarded without touching project `origin`.
    3. Simultaneous conflicting edits on both PCs preserving local untouched and creating `<name>.conflict-<device>-<ts><ext>`.
    4. Two linked Git worktrees of the same repo (`DokanOS` pattern) syncing independently under separate `ws/<workspaceId>` branches.
    5. Active AI agent turn deferring incoming pull until `idle`.
    6. Opt-in encrypted `.env` round-trip via Vault Recovery Key.
    7. Explicit assertion that zero refs or commits are pushed to the project's `origin` remote.
  - `test/env-bootstrap.test.js` verifying multi-lockfile detection (including nested `.opencode` / monorepo packages), lockfile-drift detection, `toolchain.json` normalization, Preflight Doctor missing-CLI detection, and OS installer mapping without executing live system installs.

#### Phase 4 — Local HTTP/SSE API, Native DSH UI & AI Agent Tools
- Update `lib/local-api.js` and `lib/client.js`:
  - **Cloud Sync Dashboard:** GitHub account status, live sync pill (`Synced 12s ago` / `Syncing…` / `Paused` / `Conflict`), per-category toggles (Models & Settings, Plugins, Sessions, Workspaces, Skills, Toolchain, Encrypted Vault), "Sync Now", Pause/Resume toggle, and Restart Banner when new plugins or Electron preferences arrive.
  - **Synced Projects Tab:** Auto-detected list of workspaces with detected GitHub repo, sync mode (`Git Delta + Bundle` / `Snapshot` / `Paused`), local path mapping, dirty-file count, lockfile-drift badge ("Dependencies changed — Run install"), opt-in encrypted `.env` file list, conflict alert viewer, and one-click **"Clone & Sync Here"** (plus optional auto-clone toggle) for workspaces synced from another PC.
  - **Environment & Preflight Tab:** Editable `environment/toolchain.json` checklist on source PCs, New-PC **Preflight Doctor** status view with one-click approved CLI/runtime installers, and opt-in portable dotfiles toggle.
  - **Vault & Backups Tab:** Auto-generated 256-bit Recovery Key setup/unlock/copy/rotation, timestamped pre-overwrite safety backups + one-click Restore.
  - **Legacy P2P (Optional, Off by Default):** Setting toggle to expose P2P pairing / Remote Terminal for users who still want direct machine-to-machine mode.
- Update `lib/agent-tools.js` with `cloud_sync_status`, `cloud_sync_now`, `cloud_sync_projects`, `cloud_sync_resolve_conflict`, and `cloud_preflight_check`.
- Update `README.md`, `package.json` (bump to `2.0.0`), and run full `npm run check` + `npm test`.

---

## 8. Locked Product Decisions

| Topic | Locked Decision | Behavior in `v2.0` |
|---|---|---|
| **P2P & Remote Scope** | **Cloud Sync first + optional Legacy P2P** | GitHub Cloud Sync is the primary `v2.0` UI; P2P pairing & remote terminal remain behind an off-by-default **Legacy P2P** toggle. |
| **Credentials Vault** | **Auto-generated 256-bit Recovery Key** | Generated once on setup, stored locally (`0600`), pasted once on each secondary PC to unlock `scrypt` + AES-256-GCM credentials and secrets. |
| **New PC Projects** | **One-click "Clone & Sync Here" + optional auto-clone toggle** | Synced workspaces from other PCs appear ready to hydrate on demand, with an opt-in setting to enable full auto-clone into the default Projects Root. |
| **Encrypted `.env` Sync** | **Include opt-in encrypted `.env` syncing in Phase 3** | Users explicitly choose per-project `.env` / `.env.local` files to encrypt with the Vault key (never stored plaintext). |
| **Offline Conflicts** | **Always save conflict copy** | Local file remains untouched; incoming conflicting version is saved beside it as `<name>.conflict-<device>-<ts><ext>` with a UI alert. |
