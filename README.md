# `dsh-multi-pc` — Multi-PC Sync & Live Remote Workspace for DeepSeek Harness

Work seamlessly between multiple PCs (Windows ↔ macOS ↔ Linux) on the same DeepSeek Harness setup and projects.

## Features

- **End-to-End Encrypted P2P Link (`Ed25519` + `X25519` + `AES-256-GCM`)**:
  - Pair two PCs in seconds using a 5-minute `dsh-pair://...` invite token.
  - Works directly over **LAN** (with automatic UDP discovery), **Tailscale**, or anywhere over the internet via the built-in **Cloudflare Quick Tunnel** (`cloudflared`).
- **Sync Everything Across DSH Desktop Installs**:
  - **Sessions** (`~/.dsh/sessions/**`, with append-only protection & pre-overwrite safety backups)
  - **Plugins** (`profiles/<profile>/package.json`, `cordis.patch.yml`, local `.tgz` plugin tarballs, plus optional automatic `pnpm install`)
  - **Skills** (`~/.dsh/skills/**`)
  - **Settings & Storages** (locale, theme, preferences, plugin storages, workspace mappings)
  - **Credentials & API Keys** (`.credentials.yaml`, OAuth tokens — transferred strictly over the E2EE channel with `0600` backup protection)
  - Timestamped one-click **Safety Backups & Restore** before any overwrite.
- **Live Remote Project Access (No Repo Copy Needed)**:
  - Browse, search, read, create, edit, rename, and delete files on another PC's shared projects inside the native **Multi-PC** panel.
  - Inspect remote **Git** status, diff, log, and branches.
  - Run one-shot commands or open a persistent **Interactive Remote Terminal** (PowerShell on Windows, bash/sh on macOS/Linux) in the remote project folder.
- **AI Agent Remote Binding (`peer_*` Tools)**:
  - Bind the AI agent to a remote PC & project with one click so `peer_list_dir`, `peer_read_file`, `peer_edit_file`, `peer_write_file`, `peer_search_files`, `peer_run_command`, `peer_git`, `peer_sync_project`, and `peer_sync_dsh` automatically target your other computer.
- **Optional 3-Way Project Mirror Sync**:
  - Mirror any remote project folder to a local directory with `.gitignore` support, manual or auto-watch mode, and conflict-copy preservation (`<file>.conflict-<peer>-<ts>`).

---

## Installation

### Option 1 (Recommended): Install directly inside DeepSeek Harness Plugins

1. Open **DeepSeek Harness Desktop** -> click **Plugins** in the left sidebar -> click **Install** (or **Add Plugin**).
2. Paste the direct release tarball URL (**no Git required**, recommended on Windows):
   ```text
   https://github.com/mujahidul1slam/dsh-multi-pc/releases/download/v1.0.1/dsh-multi-pc-1.0.1.tgz
   ```
   *(Or, if `git` is installed on `PATH`, you can also use `github:mujahidul1slam/dsh-multi-pc` or `https://github.com/mujahidul1slam/dsh-multi-pc`.)*
3. Restart DeepSeek Harness Desktop when prompted. **Multi-PC** will appear in the left sidebar.

### DSH CLI

```bash
# Desktop profile (no Git required)
dsh plugin --profile desktop add https://github.com/mujahidul1slam/dsh-multi-pc/releases/download/v1.0.1/dsh-multi-pc-1.0.1.tgz

# Or via Git (requires git on PATH)
dsh plugin --profile desktop add github:mujahidul1slam/dsh-multi-pc

# Web profile
dsh plugin --profile web add https://github.com/mujahidul1slam/dsh-multi-pc/releases/download/v1.0.1/dsh-multi-pc-1.0.1.tgz
```

### Option 2: Install from Release Tarball or Local Checkout

Download `dsh-multi-pc-1.0.1.tgz` from [Releases](https://github.com/mujahidul1slam/dsh-multi-pc/releases) (or run `npm install && npm pack` locally), then install via **Plugins → Install** using the full local path or URL to the `.tgz`, or run:

```bash
node scripts/install-local.mjs --profile desktop --tgz dsh-multi-pc-1.0.1.tgz
```

Or with `pnpm` inside `~/.dsh/profiles/desktop` (Windows: `%USERPROFILE%\.dsh\profiles\desktop`):

```bash
cd ~/.dsh/profiles/desktop
pnpm add github:mujahidul1slam/dsh-multi-pc
```

Then ensure `"dsh-multi-pc"` is listed inside `dsh.profile.bundles` in `~/.dsh/profiles/desktop/package.json` and restart DeepSeek Harness Desktop.

---

## Quick Walkthrough: Pairing Two PCs

1. Open **Multi-PC** in the left sidebar on both computers.
2. **On PC 1 (Host)**:
   - If the PCs are on different networks (not LAN/Tailscale), click **Start Cloudflare Tunnel** first to get a `wss://*.trycloudflare.com/ws` URL.
   - Click **Generate Pairing Code** and copy the `dsh-pair://...` token.
3. **On PC 2**:
   - Paste the `dsh-pair://...` token into **Pair With Another PC** and click **Pair PC**.
4. Both PCs immediately establish a mutually authenticated **AES-256-GCM** encrypted connection!
   - Go to **Sync Everything** to preview and sync sessions, plugins, skills, settings, and credentials.
   - Go to **Remote Files & Editor** or **Remote Terminal** to work directly on PC 1's projects — or click **Bind AI Agent to This Remote Project** to let the AI chat edit and run commands on PC 1.

---

## Security Notes

- Per-device Ed25519 keys live in `~/.dsh/multi-pc/identity.json` (mode `0600`) and are **never synced**.
- Machine-local runtime caches (`logs/`, `electron-user-data/`, `node_modules/`, `desktop-next.runtime.patch.json`, `desktop-window-state.json`) are **never synced**.
- All remote file and terminal operations are strictly confined inside explicitly shared project directories (with traversal & symlink-escape checks) and support per-project **Read-Only** mode.
- The local HTTP/SSE API (`/dsh-multi-pc/*`) only accepts loopback / same-origin requests.

---

## Development & Tests

```bash
npm run check   # syntax check all .js / .mjs files
npm test        # unit + integration tests
npm run smoke   # live 2-PC end-to-end simulation
```

---

## Compatibility & License

- **DeepSeek Harness**: `>= 0.2.0` (tested on DSH NEXT `0.3.0-rc.1`)
- **Node.js**: `>= 22.6`
- **Platforms**: Windows, macOS, Linux
- **License**: [MIT](LICENSE)

## Plugin Directory Listing

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
