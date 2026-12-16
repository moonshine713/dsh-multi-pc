# `dsh-multi-pc` (`v2.0`) — Cloud Sync & Multi-PC Plugin for DeepSeek Harness

Work seamlessly across Windows, macOS, and Linux computers with **Chrome-Sync-style GitHub-backed Cloud Sync** for your DeepSeek Harness (DSH) setup and active project workspaces — without both PCs needing to be online at the same time, and without ever polluting production/public/team GitHub branches.

---

## Key Features (`v2.0`)

- **Two-Repo Private GitHub Architecture:**
  - `dsh-sync-state` (private, `main`): syncs models/providers (`cordis.patch.yml`), Electron preferences, plugin manifests + portable `.tgz` tarballs, skills, canonical workspaces, decompressed UTF-8 `.v4.jsonl` sessions, declarative `environment/toolchain.json`, and encrypted vault blobs.
  - `dsh-sync-projects` (private, orphan branch `ws/<workspaceId>` per workspace): syncs dirty edits, untracked files, tracked deletions, staged patches, local unpushed commits (`unpushed.bundle`), and opt-in encrypted `.env` files — **never touching your project's own `origin` remote or triggering CI/preview deploys**.
- **Zero-Knowledge Encrypted Vault (`scrypt` + `AES-256-GCM`):**
  - Auto-generates a 256-bit `DSH1-...` Recovery Key stored locally only (`~/.dsh/cloud-sync/vault.key`, mode `0600`).
  - Encrypts `.credentials.yaml`, OAuth tokens, WorkBuddy auth, and opt-in project `.env` / `.env.local` secrets before committing to GitHub.
  - Preserves machine-local tokens (`client-connection/browser-session`, `deepseek-account-platform/device`, `host-authentication-token/*`).
- **Continuous Project Sync & Worktree Safety:**
  - Supports multiple linked Git worktrees of the same repository independently under `ws/<workspaceId>`.
  - Defers incoming pulls while an AI agent turn is running (`agent/status`) and during active merge/rebase/`index.lock` states.
  - Always preserves local files on offline conflicts and writes incoming versions beside them as `<name>.conflict-<device>-<ts><ext>`.
  - Includes **Cloud Snapshot Mode** for non-Git folders and one-click **"Clone & Sync Here"** (plus optional auto-clone) on new PCs.
- **3-Layer New-PC Dependency & Environment Bootstrap:**
  - **Layer 1 (Project Dependencies):** detects root & nested sub-package lockfiles (`pnpm`, `bun`, `yarn`, `npm`, `uv`, `pip`, `composer`, `cargo`, `go`) with ongoing lockfile-drift alerts.
  - **Layer 2 (Toolchain & Preflight Doctor):** scans runtimes & global CLIs into `environment/toolchain.json` and maps missing tools to `mise`, `corepack`, `winget`, `scoop`, `brew`, or `apt` (never executes installs silently without explicit user approval).
  - **Layer 3 (Opt-In Portable Dotfiles):** optionally syncs portable identity/aliases (never `~/.ssh` private keys or `.npmrc` tokens).
- **AI Agent Integration & Optional Legacy P2P:**
  - Registers 5 Cloud Sync tools (`cloud_sync_status`, `cloud_sync_now`, `cloud_sync_projects`, `cloud_sync_resolve_conflict`, `cloud_preflight_check`).
  - Retains direct **E2EE P2P mode** (WebSocket pairing, LAN/Tailscale/Cloudflare Quick Tunnel, Remote Files, Remote Terminal, 12 `peer_*` tools) behind an off-by-default **Legacy P2P** toggle.

---

## Installation

### DeepSeek Harness Desktop / CLI

```bash
# Desktop profile (direct release tarball, no Git required)
dsh plugin --profile desktop add https://github.com/mujahidul1slam/dsh-multi-pc/releases/download/v2.0.0/dsh-multi-pc-2.0.0.tgz

# Desktop profile
dsh plugin --profile desktop add github:mujahidul1slam/dsh-multi-pc

# Or install from local checkout / release tarball
node scripts/install-local.mjs --profile desktop --tgz dsh-multi-pc-2.0.0.tgz
```

---

## Quick Walkthrough: GitHub Cloud Sync

1. Open **Multi-PC** in the left sidebar.
2. In **Cloud Sync**, connect your GitHub account using **`gh` CLI**, **GitHub Device Flow**, or a **Personal Access Token** (`repo` scope). Two private repos (`dsh-sync-state` and `dsh-sync-projects`) are created automatically.
3. In **Vault & Backups**, generate your **256-bit Recovery Key** and save it in your password manager. On secondary PCs, paste that Recovery Key once to unlock credentials & encrypted `.env` files.
4. Click **Sync Now** (background ETag `304` polling and debounced file/Cordis watchers run automatically afterward).
5. On a new PC, open **Synced Projects** to click **Clone & Sync Here**, and open **Environment & Preflight** to run the **Preflight Doctor** for missing CLIs and runtimes.

---

## Security Notes

- GitHub tokens (`~/.dsh/cloud-sync/github-auth.json`, mode `0600`) and vault keys (`~/.dsh/cloud-sync/vault.key`, mode `0600`) are **never pushed to GitHub** or written into `.git/config`.
- Git child processes receive credentials ephemerally via a temporary `GIT_ASKPASS` script (`GIT_TERMINAL_PROMPT=0`) cleaned up immediately after each operation.
- Machine-local caches (`logs/`, `electron-user-data/`, `node_modules/`, `desktop-window-state.json`, `dsh-config-manager/`, `free-search-*.json`) are strictly excluded.
- The local HTTP/SSE API (`/dsh-multi-pc/*`) only accepts loopback / same-origin requests.
- Preflight Doctor and Layer 1 installers never execute commands pulled from a remote repo without explicit user approval.

---

## Development & Tests

```bash
npm run check   # syntax check all .js / .mjs files
npm test        # unit + integration tests
npm run smoke   # live 2-PC legacy P2P simulation
```

---

## Compatibility & License

- **DeepSeek Harness**: `>= 0.2.0`
- **Node.js**: `>= 22.6`
- **Platforms**: Windows, macOS, Linux
- **License**: [MIT](LICENSE)

## Plugin Directory Listing

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
