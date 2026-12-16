/**
 * dsh-multi-pc — Native DSH Browser / Electron UI.
 *
 * Uses window.__ModuleLoader__.load and shares the host React instance.
 * Registers:
 *   - sidebar.panellist + sidebar.panellist.trailing ('dsh-multi-pc')
 *   - main ('dsh-multi-pc') — 5-tab Multi-PC Workspace
 *   - settings.section ('dsh-multi-pc') — Settings integration
 *   - plugins.bundle.config ('dsh-multi-pc') — Plugin Manager detail config
 */
window.__ModuleLoader__.load({
  id: 'dsh-multi-pc',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    const PANEL_ID = 'dsh-multi-pc';
    const API_BASE = '/dsh-multi-pc';

    const LOCALE = {
      en: {
        panel: 'Multi-PC',
        settingsNav: 'Multi-PC Sync & Remote',
      },
      zh: {
        panel: '多机协作',
        settingsNav: '多机同步与远程工作区',
      },
    };

    async function apiGet(path) {
      const res = await fetch(API_BASE + path, { credentials: 'same-origin', cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      return data;
    }

    async function apiPost(path, body = {}) {
      const res = await fetch(API_BASE + path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      return data;
    }

    async function copyText(text) {
      try {
        if (navigator?.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          return true;
        }
      } catch {
        // fallback below
      }
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        return true;
      } catch {
        return false;
      }
    }

    const S = {
      page: {
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        color: 'var(--dsw-alias-label-primary, #e6edf3)',
        background: 'var(--dsw-alias-bg-primary, transparent)',
        fontSize: '13px',
        lineHeight: 1.45,
        overflow: 'hidden',
      },
      header: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        padding: '14px 20px 10px',
        borderBottom: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.22))',
        flexShrink: 0,
      },
      titleWrap: { display: 'flex', flexDirection: 'column', gap: '2px' },
      title: { margin: 0, fontSize: '16px', fontWeight: 600 },
      sub: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #8b949e)' },
      tabBar: {
        display: 'flex',
        gap: '6px',
        padding: '8px 20px',
        borderBottom: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.18))',
        flexWrap: 'wrap',
        flexShrink: 0,
      },
      tab: (active) => ({
        padding: '6px 12px',
        borderRadius: '7px',
        border: '1px solid ' + (active
          ? 'var(--dsw-alias-accent-primary, #4f8cff)'
          : 'var(--dsw-alias-border-primary, rgba(128,128,128,0.25))'),
        background: active ? 'rgba(79, 140, 255, 0.16)' : 'transparent',
        color: 'inherit',
        cursor: 'pointer',
        fontSize: '12.5px',
        fontWeight: active ? 600 : 500,
      }),
      body: {
        flex: 1,
        minHeight: 0,
        overflow: 'auto',
        padding: '16px 20px 28px',
        display: 'flex',
        flexDirection: 'column',
        gap: '14px',
      },
      card: {
        border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.24))',
        borderRadius: '10px',
        padding: '14px',
        background: 'var(--dsw-alias-bg-secondary, rgba(128,128,128,0.06))',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      },
      cardTitle: { margin: 0, fontSize: '14px', fontWeight: 600 },
      row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      col: { display: 'flex', flexDirection: 'column', gap: '4px', flex: 1, minWidth: '180px' },
      label: { fontSize: '11.5px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary, #8b949e)' },
      input: {
        padding: '7px 10px',
        borderRadius: '7px',
        border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.3))',
        background: 'var(--dsw-alias-bg-primary, rgba(0,0,0,0.18))',
        color: 'inherit',
        fontSize: '12.5px',
        outline: 'none',
        width: '100%',
        boxSizing: 'border-box',
      },
      select: {
        padding: '7px 10px',
        borderRadius: '7px',
        border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.3))',
        background: 'var(--dsw-alias-bg-primary, rgba(0,0,0,0.18))',
        color: 'inherit',
        fontSize: '12.5px',
        minWidth: '160px',
      },
      btn: (variant = 'default') => ({
        padding: '6px 12px',
        borderRadius: '7px',
        border: '1px solid ' + (
          variant === 'primary' ? 'var(--dsw-alias-accent-primary, #4f8cff)'
            : variant === 'danger' ? 'rgba(248,81,73,0.55)'
              : 'var(--dsw-alias-border-primary, rgba(128,128,128,0.3))'
        ),
        background: variant === 'primary'
          ? 'var(--dsw-alias-accent-primary, #3b82f6)'
          : variant === 'danger'
            ? 'rgba(248,81,73,0.14)'
            : 'rgba(128,128,128,0.1)',
        color: variant === 'primary' ? '#ffffff' : variant === 'danger' ? '#f85149' : 'inherit',
        cursor: 'pointer',
        fontSize: '12px',
        fontWeight: 600,
        whiteSpace: 'nowrap',
      }),
      pill: (ok) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: '5px',
        padding: '2px 8px',
        borderRadius: '999px',
        fontSize: '11px',
        fontWeight: 600,
        background: ok ? 'rgba(46, 160, 67, 0.18)' : 'rgba(139, 148, 158, 0.18)',
        color: ok ? '#3fb950' : 'var(--dsw-alias-label-secondary, #8b949e)',
      }),
      mono: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: '12px',
      },
      notice: (kind = 'info') => ({
        padding: '8px 12px',
        borderRadius: '8px',
        fontSize: '12px',
        border: '1px solid ' + (
          kind === 'error' ? 'rgba(248,81,73,0.5)'
            : kind === 'ok' ? 'rgba(46,160,67,0.45)'
              : 'rgba(79,140,255,0.45)'
        ),
        background: kind === 'error' ? 'rgba(248,81,73,0.12)'
          : kind === 'ok' ? 'rgba(46,160,67,0.12)'
            : 'rgba(79,140,255,0.12)',
      }),
      split: {
        display: 'grid',
        gridTemplateColumns: '280px 1fr',
        gap: '12px',
        flex: 1,
        minHeight: '420px',
      },
      treePane: {
        border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.24))',
        borderRadius: '10px',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        overflow: 'hidden',
        background: 'var(--dsw-alias-bg-secondary, rgba(128,128,128,0.05))',
      },
      editorPane: {
        border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.24))',
        borderRadius: '10px',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        overflow: 'hidden',
        background: 'var(--dsw-alias-bg-secondary, rgba(128,128,128,0.05))',
      },
      textarea: {
        flex: 1,
        width: '100%',
        minHeight: '300px',
        resize: 'none',
        border: 'none',
        outline: 'none',
        padding: '12px',
        background: 'transparent',
        color: 'inherit',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: '12.5px',
        lineHeight: 1.5,
        boxSizing: 'border-box',
      },
      termBox: {
        flex: 1,
        minHeight: '320px',
        maxHeight: '55vh',
        overflow: 'auto',
        padding: '12px',
        borderRadius: '8px',
        background: '#0d1117',
        color: '#e6edf3',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: '12px',
        lineHeight: 1.45,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      },
    };

    function useMultiPcStatus() {
      const [status, setStatus] = useState(null);
      const [error, setError] = useState('');
      const [termEvents, setTermEvents] = useState([]);
      const [syncProgress, setSyncProgress] = useState(null);
      const [cloudProgress, setCloudProgress] = useState(null);
      const [bootstrapLogs, setBootstrapLogs] = useState([]);

      const refresh = useCallback(async () => {
        try {
          const data = await apiGet('/status');
          setStatus(data);
          setError('');
        } catch (err) {
          setError(err?.message || String(err));
        }
      }, []);

      useEffect(() => {
        void refresh();
        let es = null;
        try {
          es = new EventSource(API_BASE + '/events');
          es.addEventListener('status', (e) => {
            try {
              setStatus(JSON.parse(e.data));
              setError('');
            } catch {
              // ignore
            }
          });
          es.addEventListener('terminal-data', (e) => {
            try {
              const payload = JSON.parse(e.data);
              setTermEvents(prev => [...prev.slice(-400), { type: 'data', ...payload }]);
            } catch {
              // ignore
            }
          });
          es.addEventListener('terminal-exit', (e) => {
            try {
              const payload = JSON.parse(e.data);
              setTermEvents(prev => [...prev.slice(-400), { type: 'exit', ...payload }]);
            } catch {
              // ignore
            }
          });
          es.addEventListener('sync-progress', (e) => {
            try {
              setSyncProgress(JSON.parse(e.data));
            } catch {
              // ignore
            }
          });
          es.addEventListener('cloud-status', (e) => {
            try {
              const st = JSON.parse(e.data);
              setStatus(prev => (prev ? { ...prev, cloud: { ...(prev.cloud || {}), stateSync: st } } : prev));
            } catch {
              // ignore
            }
          });
          es.addEventListener('cloud-progress', (e) => {
            try {
              setCloudProgress(JSON.parse(e.data));
            } catch {
              // ignore
            }
          });
          es.addEventListener('bootstrap-log', (e) => {
            try {
              const evt = JSON.parse(e.data);
              setBootstrapLogs(prev => [...prev.slice(-200), evt]);
            } catch {
              // ignore
            }
          });
        } catch {
          // fallback timer below
        }
        const poll = setInterval(() => { void refresh(); }, 15000);
        return () => {
          clearInterval(poll);
          if (es) es.close();
        };
      }, [refresh]);

      return { status, error, refresh, termEvents, syncProgress, cloudProgress, bootstrapLogs };
    }

    function DevicesTab({ status, refresh, notify }) {
      const [invite, setInvite] = useState(null);
      const [pairInput, setPairInput] = useState('');
      const [overrideUrl, setOverrideUrl] = useState('');
      const [busy, setBusy] = useState(false);

      const local = status?.localDevice || {};
      const tunnel = status?.tunnel || {};
      const peers = status?.peers || [];
      const discovered = status?.discovered || [];

      const onInvite = async () => {
        setBusy(true);
        try {
          const res = await apiPost('/invite', {});
          setInvite(res.invite);
          notify('ok', 'Generated 5-minute pairing code');
        } catch (err) {
          notify('error', err.message);
        } finally {
          setBusy(false);
        }
      };

      const onPair = async () => {
        if (!pairInput.trim()) return;
        setBusy(true);
        try {
          const res = await apiPost('/pair', {
            token: pairInput.trim(),
            overrideUrl: overrideUrl.trim() || undefined,
          });
          setPairInput('');
          setOverrideUrl('');
          await refresh();
          notify('ok', `Paired and connected to ${res.peer?.deviceName || 'peer'}!`);
        } catch (err) {
          notify('error', err.message);
        } finally {
          setBusy(false);
        }
      };

      const onTunnelToggle = async () => {
        setBusy(true);
        try {
          if (tunnel.state === 'running' || tunnel.state === 'starting') {
            await apiPost('/tunnel/stop', {});
            notify('info', 'Cloudflare Quick Tunnel stopped');
          } else {
            const res = await apiPost('/tunnel/start', {});
            notify('ok', `Tunnel live: ${res.tunnel?.wsUrl}`);
          }
          await refresh();
        } catch (err) {
          notify('error', err.message);
        } finally {
          setBusy(false);
        }
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
        // Local PC Info + Tunnel + Invite
        h('div', { style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between' } },
            h('div', null,
              h('h3', { style: S.cardTitle }, `This PC: ${local.deviceName || '...'} (${local.platform || ''})`),
              h('div', { style: { ...S.mono, color: 'var(--dsw-alias-label-secondary)' } },
                `Fingerprint: ${local.fingerprint || '...'}  |  Port: ${local.port || '...'}`,
              ),
            ),
            h('div', { style: S.row },
              h('button', {
                style: S.btn(tunnel.state === 'running' ? 'danger' : 'default'),
                disabled: busy,
                onClick: onTunnelToggle,
              }, tunnel.state === 'running' ? 'Stop Cloudflare Tunnel' : tunnel.state === 'starting' ? 'Starting Tunnel…' : 'Start Cloudflare Tunnel'),
              h('button', { style: S.btn('primary'), disabled: busy, onClick: onInvite }, 'Generate Pairing Code'),
            ),
          ),
          local.lanUrls?.length > 0 && h('div', { style: { fontSize: '12px' } },
            h('span', { style: S.label }, 'LAN / Tailscale URLs: '),
            h('span', { style: S.mono }, local.lanUrls.join('  •  ')),
          ),
          tunnel.wsUrl && h('div', { style: { ...S.row, background: 'rgba(46,160,67,0.1)', padding: '8px', borderRadius: '6px' } },
            h('span', { style: S.pill(true) }, 'Tunnel Active'),
            h('span', { style: S.mono }, tunnel.wsUrl),
            h('button', {
              style: S.btn(),
              onClick: () => copyText(tunnel.wsUrl).then(() => notify('ok', 'Tunnel URL copied')),
            }, 'Copy'),
          ),
          tunnel.error && h('div', { style: S.notice('error') }, tunnel.error),
          invite && h('div', { style: { ...S.card, background: 'rgba(79,140,255,0.08)' } },
            h('div', { style: { ...S.row, justifyContent: 'space-between' } },
              h('strong', null, `Pairing Code (${invite.shortCode}) — expires in 5 minutes`),
              h('button', {
                style: S.btn('primary'),
                onClick: () => copyText(invite.token).then(() => notify('ok', 'Copied dsh-pair:// invite token!')),
              }, 'Copy Full Invite Token'),
            ),
            h('input', { style: { ...S.input, ...S.mono }, readOnly: true, value: invite.token, onClick: e => e.target.select() }),
          ),
        ),

        // Pair a New PC
        h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, 'Pair With Another PC'),
          h('div', { style: S.row },
            h('div', { style: { ...S.col, flex: 2 } },
              h('span', { style: S.label }, 'Paste dsh-pair://... Invite Token from the other PC'),
              h('input', {
                style: { ...S.input, ...S.mono },
                placeholder: 'dsh-pair://eyJ2Ijox...',
                value: pairInput,
                onChange: e => setPairInput(e.target.value),
              }),
            ),
            h('div', { style: S.col },
              h('span', { style: S.label }, 'Optional Override WS URL (e.g. Tailscale IP)'),
              h('input', {
                style: { ...S.input, ...S.mono },
                placeholder: 'ws://100.x.x.x:48731/ws',
                value: overrideUrl,
                onChange: e => setOverrideUrl(e.target.value),
              }),
            ),
            h('button', { style: S.btn('primary'), disabled: busy || !pairInput.trim(), onClick: onPair }, 'Pair PC'),
          ),
        ),

        // Discovered on LAN
        discovered.length > 0 && h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, `Discovered on LAN (${discovered.length})`),
          ...discovered.map(d => h('div', { key: d.deviceId, style: { ...S.row, justifyContent: 'space-between' } },
            h('div', null,
              h('strong', null, `${d.deviceName} (${d.platform})`),
              h('span', { style: { ...S.mono, marginLeft: '10px', color: 'var(--dsw-alias-label-secondary)' } }, `${d.wsUrl}  •  ${d.fingerprint}`),
            ),
            h('span', { style: S.pill(true) }, 'Nearby'),
          )),
        ),

        // Paired PCs
        h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, `Paired PCs (${peers.length})`),
          peers.length === 0
            ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, 'No paired PCs yet. Generate a pairing code on one PC and paste it on the other.')
            : peers.map(p => h('div', {
                key: p.deviceId,
                style: {
                  ...S.row,
                  justifyContent: 'space-between',
                  padding: '10px',
                  borderRadius: '8px',
                  border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.2))',
                },
              },
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
                h('div', { style: S.row },
                  h('strong', null, p.deviceName),
                  h('span', { style: S.pill(p.online) }, p.online ? (p.latencyMs != null ? `Online (${p.latencyMs}ms)` : 'Online') : 'Offline'),
                  h('span', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } }, p.platform),
                ),
                h('div', { style: { ...S.mono, color: 'var(--dsw-alias-label-secondary)' } },
                  `${p.fingerprint}  •  ${(p.urls || []).slice(0, 2).join(', ')}`,
                ),
              ),
              h('div', { style: S.row },
                !p.online && h('button', {
                  style: S.btn(),
                  onClick: () => apiPost('/peers/connect', { peerId: p.deviceId }).then(() => refresh()).catch(err => notify('error', err.message)),
                }, 'Connect'),
                h('button', {
                  style: S.btn('danger'),
                  onClick: () => apiPost('/peers/remove', { peerId: p.deviceId }).then(() => { refresh(); notify('info', `Unpaired ${p.deviceName}`); }).catch(err => notify('error', err.message)),
                }, 'Remove'),
              ),
            )),
        ),
      );
    }

    function RemoteFilesTab({ status, refresh, notify }) {
      const peers = (status?.peers || []).filter(p => p.online);
      const activeRemote = status?.activeRemote;

      const [peerId, setPeerId] = useState(activeRemote?.peerId || '');
      const [projects, setProjects] = useState([]);
      const [projectId, setProjectId] = useState(activeRemote?.projectId || '');
      const [cwdRel, setCwdRel] = useState('');
      const [entries, setEntries] = useState([]);
      const [searchQuery, setSearchQuery] = useState('');
      const [searchHits, setSearchHits] = useState(null);
      const [openFile, setOpenFile] = useState(null); // { relPath, content, savedContent, sha256, lineCount, isBinary }
      const [gitView, setGitView] = useState(null);
      const [busy, setBusy] = useState(false);

      useEffect(() => {
        if (!peerId && peers.length > 0) setPeerId(peers[0].deviceId);
      }, [peers, peerId]);

      useEffect(() => {
        if (!peerId) {
          setProjects([]);
          return;
        }
        apiPost('/remote/projects', { peerId }).then((res) => {
          const list = res.projects || [];
          setProjects(list);
          if (list.length > 0 && !list.some(p => p.id === projectId)) {
            setProjectId(list[0].id);
          }
        }).catch(() => setProjects([]));
      }, [peerId]);

      const loadDir = useCallback(async (dirRel = cwdRel) => {
        if (!peerId || !projectId) return;
        setBusy(true);
        try {
          const res = await apiPost('/remote/list', { peerId, projectId, relPath: dirRel, depth: 1, includeHidden: false });
          setCwdRel(res.relPath || '');
          setEntries(res.entries || []);
          setSearchHits(null);
        } catch (err) {
          notify('error', err.message);
        } finally {
          setBusy(false);
        }
      }, [peerId, projectId, cwdRel, notify]);

      useEffect(() => {
        if (peerId && projectId) {
          void loadDir('');
          setOpenFile(null);
          setGitView(null);
        }
      }, [peerId, projectId]);

      const loadFile = async (relPath) => {
        setBusy(true);
        try {
          const res = await apiPost('/remote/read', { peerId, projectId, relPath });
          setOpenFile({
            relPath: res.relPath,
            content: res.content || '',
            savedContent: res.content || '',
            sha256: res.sha256,
            lineCount: res.lineCount || 0,
            isBinary: Boolean(res.isBinary),
            size: res.size,
          });
        } catch (err) {
          notify('error', err.message);
        } finally {
          setBusy(false);
        }
      };

      const saveFile = async () => {
        if (!openFile || openFile.isBinary) return;
        setBusy(true);
        try {
          const res = await apiPost('/remote/write', {
            peerId,
            projectId,
            relPath: openFile.relPath,
            content: openFile.content,
            expectedSha256: openFile.sha256,
          });
          setOpenFile(f => f ? { ...f, savedContent: f.content, sha256: res.sha256 } : null);
          notify('ok', `Saved ${openFile.relPath} on remote PC`);
          void loadDir(cwdRel);
        } catch (err) {
          notify('error', err.message);
        } finally {
          setBusy(false);
        }
      };

      const onNewFile = async () => {
        const name = window.prompt('New file name (relative to current folder):');
        if (!name || !name.trim()) return;
        const target = cwdRel ? `${cwdRel}/${name.trim()}` : name.trim();
        try {
          await apiPost('/remote/write', { peerId, projectId, relPath: target, content: '' });
          await loadDir(cwdRel);
          await loadFile(target);
        } catch (err) {
          notify('error', err.message);
        }
      };

      const onNewFolder = async () => {
        const name = window.prompt('New folder name:');
        if (!name || !name.trim()) return;
        const target = cwdRel ? `${cwdRel}/${name.trim()}` : name.trim();
        try {
          await apiPost('/remote/mkdir', { peerId, projectId, relPath: target });
          await loadDir(cwdRel);
        } catch (err) {
          notify('error', err.message);
        }
      };

      const onDelete = async (entry) => {
        if (!window.confirm(`Delete ${entry.relPath} on remote PC?`)) return;
        try {
          await apiPost('/remote/delete', { peerId, projectId, relPath: entry.relPath, recursive: entry.type === 'dir' });
          if (openFile?.relPath === entry.relPath) setOpenFile(null);
          await loadDir(cwdRel);
        } catch (err) {
          notify('error', err.message);
        }
      };

      const onSearch = async (e) => {
        e.preventDefault();
        if (!searchQuery.trim()) {
          setSearchHits(null);
          return;
        }
        setBusy(true);
        try {
          const res = await apiPost('/remote/search', { peerId, projectId, query: searchQuery.trim() });
          setSearchHits(res.matches || []);
        } catch (err) {
          notify('error', err.message);
        } finally {
          setBusy(false);
        }
      };

      const onBindActive = async () => {
        const pObj = peers.find(p => p.deviceId === peerId);
        const projObj = projects.find(p => p.id === projectId);
        if (!pObj || !projObj) return;
        const isAlready = activeRemote?.peerId === peerId && activeRemote?.projectId === projectId;
        await apiPost('/active-remote', isAlready
          ? { activeRemote: null }
          : {
              peerId,
              peerName: pObj.deviceName,
              projectId,
              projectName: projObj.name,
              remotePath: projObj.path,
              workspaceId: projObj.workspaceId || undefined,
            });
        await refresh();
        notify('ok', isAlready
          ? 'Unbound remote project from AI Agent'
          : `AI Agent bound to ${pObj.deviceName}: ${projObj.name} (also ready in the sidebar / New Session workspace picker)`);
      };

      const onGit = async (action) => {
        try {
          const res = await apiPost('/remote/git', { peerId, projectId, action });
          setGitView({ action, text: (res.stdout || res.stderr || '(clean / empty)').trim() });
        } catch (err) {
          notify('error', err.message);
        }
      };

      const dirty = Boolean(openFile && openFile.content !== openFile.savedContent);
      const isBound = activeRemote?.peerId === peerId && activeRemote?.projectId === projectId;

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px', flex: 1, minHeight: 0 } },
        h('div', { style: { ...S.row, justifyContent: 'space-between' } },
          h('div', { style: S.row },
            h('select', { style: S.select, value: peerId, onChange: e => setPeerId(e.target.value) },
              peers.length === 0
                ? h('option', { value: '' }, 'No online peers')
                : peers.map(p => h('option', { key: p.deviceId, value: p.deviceId }, `${p.deviceName} (${p.platform})`)),
            ),
            h('select', { style: S.select, value: projectId, onChange: e => setProjectId(e.target.value) },
              projects.length === 0
                ? h('option', { value: '' }, 'No shared projects')
                : projects.map(pr => h('option', { key: pr.id, value: pr.id }, `${pr.name}${pr.readOnly ? ' [RO]' : ''}`)),
            ),
            h('button', {
              style: S.btn(isBound ? 'primary' : 'default'),
              disabled: !peerId || !projectId,
              onClick: onBindActive,
            }, isBound ? 'Agent Bound to This Project (Click to Unbind)' : 'Bind AI Agent to This Remote Project'),
          ),
          h('div', { style: S.row },
            h('button', { style: S.btn(), disabled: !projectId, onClick: () => onGit('status') }, 'Git Status'),
            h('button', { style: S.btn(), disabled: !projectId, onClick: () => onGit('diff') }, 'Git Diff'),
            h('button', { style: S.btn(), disabled: !projectId, onClick: () => onGit('log') }, 'Git Log'),
          ),
        ),

        gitView && h('div', { style: { ...S.card, padding: '10px' } },
          h('div', { style: { ...S.row, justifyContent: 'space-between' } },
            h('strong', null, `git ${gitView.action}`),
            h('button', { style: S.btn(), onClick: () => setGitView(null) }, 'Close'),
          ),
          h('pre', { style: { ...S.mono, margin: 0, maxHeight: '180px', overflow: 'auto', whiteSpace: 'pre-wrap' } }, gitView.text),
        ),

        h('div', { style: S.split },
          // Left tree & search
          h('div', { style: S.treePane },
            h('form', { onSubmit: onSearch, style: { display: 'flex', gap: '4px', padding: '8px', borderBottom: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.18))' } },
              h('input', {
                style: S.input,
                placeholder: 'Search in remote project…',
                value: searchQuery,
                onChange: e => setSearchQuery(e.target.value),
              }),
              h('button', { type: 'submit', style: S.btn(), disabled: busy || !projectId }, 'Find'),
            ),
            h('div', { style: { ...S.row, padding: '6px 8px', borderBottom: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.15))', justifyContent: 'space-between' } },
              h('span', { style: { ...S.mono, fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis' } }, '/' + cwdRel),
              h('div', { style: { display: 'flex', gap: '4px' } },
                cwdRel !== '' && h('button', {
                  style: S.btn(),
                  onClick: () => {
                    const parts = cwdRel.split('/');
                    parts.pop();
                    void loadDir(parts.join('/'));
                  },
                }, '..'),
                h('button', { style: S.btn(), disabled: !projectId, onClick: onNewFile, title: 'New File' }, '+File'),
                h('button', { style: S.btn(), disabled: !projectId, onClick: onNewFolder, title: 'New Folder' }, '+Dir'),
                h('button', { style: S.btn(), disabled: !projectId, onClick: () => loadDir(cwdRel), title: 'Refresh' }, '↻'),
              ),
            ),
            h('div', { style: { flex: 1, overflow: 'auto', padding: '6px' } },
              searchHits
                ? (searchHits.length === 0
                    ? h('div', { style: { padding: '8px', color: 'var(--dsw-alias-label-secondary)' } }, 'No matches')
                    : searchHits.map((m, idx) => h('div', {
                        key: `${m.relPath}:${m.line}:${idx}`,
                        onClick: () => loadFile(m.relPath),
                        style: { padding: '5px 6px', borderRadius: '6px', cursor: 'pointer', borderBottom: '1px solid rgba(128,128,128,0.1)' },
                      },
                        h('div', { style: { ...S.mono, fontSize: '11px', fontWeight: 600 } }, `${m.relPath}:${m.line}`),
                        h('div', { style: { ...S.mono, fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, m.text),
                      )))
                : entries.map(ent => h('div', {
                    key: ent.relPath,
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '4px 6px',
                      borderRadius: '6px',
                      cursor: 'pointer',
                      background: openFile?.relPath === ent.relPath ? 'rgba(79,140,255,0.16)' : 'transparent',
                    },
                  },
                    h('span', {
                      style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', ...S.mono },
                      onClick: () => (ent.type === 'dir' ? loadDir(ent.relPath) : loadFile(ent.relPath)),
                    }, `${ent.type === 'dir' ? '📁' : '📄'} ${ent.name}`),
                    h('button', {
                      style: { border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', fontSize: '11px' },
                      onClick: () => onDelete(ent),
                      title: 'Delete',
                    }, '✕'),
                  )),
            ),
          ),

          // Right Editor Pane
          h('div', { style: S.editorPane },
            !openFile
              ? h('div', { style: { padding: '24px', color: 'var(--dsw-alias-label-secondary)' } },
                  'Select any file on the remote PC to inspect and edit it directly. Changes write atomically to the remote machine.',
                )
              : h(React.Fragment, null,
                  h('div', { style: { ...S.row, justifyContent: 'space-between', padding: '8px 12px', borderBottom: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.18))' } },
                    h('div', { style: S.row },
                      h('strong', { style: S.mono }, openFile.relPath),
                      dirty && h('span', { style: S.pill(false) }, 'Unsaved'),
                      h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } }, `${openFile.lineCount} lines • ${openFile.size} B`),
                    ),
                    h('div', { style: S.row },
                      h('button', { style: S.btn(), onClick: () => loadFile(openFile.relPath) }, 'Reload'),
                      h('button', {
                        style: S.btn('primary'),
                        disabled: busy || !dirty || openFile.isBinary,
                        onClick: saveFile,
                      }, 'Save (Ctrl+S)'),
                    ),
                  ),
                  openFile.isBinary
                    ? h('div', { style: { padding: '20px', color: 'var(--dsw-alias-label-secondary)' } }, 'Binary file preview disabled.')
                    : h('textarea', {
                        style: S.textarea,
                        spellCheck: false,
                        value: openFile.content,
                        onChange: e => setOpenFile(f => f ? { ...f, content: e.target.value } : null),
                        onKeyDown: (e) => {
                          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                            e.preventDefault();
                            void saveFile();
                          }
                        },
                      }),
                ),
          ),
        ),
      );
    }

    function RemoteTerminalTab({ status, termEvents, notify }) {
      const peers = (status?.peers || []).filter(p => p.online);
      const activeRemote = status?.activeRemote;

      const [peerId, setPeerId] = useState(activeRemote?.peerId || '');
      const [projects, setProjects] = useState([]);
      const [projectId, setProjectId] = useState(activeRemote?.projectId || '');
      const [termId, setTermId] = useState('');
      const [termMeta, setTermMeta] = useState(null);
      const [cmdInput, setCmdInput] = useState('');
      const [history, setHistory] = useState([]);
      const [histIdx, setHistIdx] = useState(-1);
      const [localLog, setLocalLog] = useState('');
      const boxRef = useRef(null);

      useEffect(() => {
        if (!peerId && peers.length > 0) setPeerId(peers[0].deviceId);
      }, [peers, peerId]);

      useEffect(() => {
        if (!peerId) {
          setProjects([]);
          return;
        }
        apiPost('/remote/projects', { peerId }).then((res) => {
          const list = res.projects || [];
          setProjects(list);
          if (list.length > 0 && !list.some(p => p.id === projectId)) {
            setProjectId(list[0].id);
          }
        }).catch(() => setProjects([]));
      }, [peerId]);

      const outputText = useMemo(() => {
        if (!termId) return localLog;
        const streamed = termEvents
          .filter(e => e.termId === termId)
          .map(e => (e.type === 'exit' ? `\r\n[shell exited with code ${e.exitCode}]\r\n` : e.data))
          .join('');
        return localLog + streamed;
      }, [termId, termEvents, localLog]);

      useEffect(() => {
        if (boxRef.current) {
          boxRef.current.scrollTop = boxRef.current.scrollHeight;
        }
      }, [outputText]);

      const startShell = async () => {
        try {
          const res = await apiPost('/terminal/create', { peerId, projectId });
          setTermId(res.termId);
          setTermMeta(res);
          setLocalLog(`[Connected interactive shell (${res.shell}) on ${res.platform} in ${res.cwd}]\n`);
        } catch (err) {
          notify('error', err.message);
        }
      };

      const killShell = async () => {
        if (!termId) return;
        try {
          await apiPost('/terminal/kill', { peerId, termId });
          setTermId('');
          setTermMeta(null);
        } catch (err) {
          notify('error', err.message);
        }
      };

      const sendCommand = async (e) => {
        e.preventDefault();
        const cmd = cmdInput;
        if (!cmd.trim()) return;
        setHistory(h => [cmd, ...h.slice(0, 49)]);
        setHistIdx(-1);
        setCmdInput('');

        if (termId) {
          try {
            await apiPost('/terminal/write', { peerId, termId, input: cmd + '\n' });
          } catch (err) {
            notify('error', err.message);
          }
        } else {
          // One-shot run if no interactive shell is open yet
          setLocalLog(prev => `${prev}$ ${cmd}\n`);
          try {
            const res = await apiPost('/terminal/run', { peerId, projectId, command: cmd });
            setLocalLog(prev => `${prev}${res.stdout || ''}${res.stderr || ''}[exit ${res.exitCode} in ${res.durationMs}ms]\n`);
          } catch (err) {
            setLocalLog(prev => `${prev}[error] ${err.message}\n`);
          }
        }
      };

      const sendCtrlC = async () => {
        if (!termId) return;
        await apiPost('/terminal/write', { peerId, termId, input: '\x03' }).catch(() => {});
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px', flex: 1, minHeight: 0 } },
        h('div', { style: { ...S.row, justifyContent: 'space-between' } },
          h('div', { style: S.row },
            h('select', { style: S.select, value: peerId, onChange: e => setPeerId(e.target.value) },
              peers.length === 0 ? h('option', { value: '' }, 'No online peers') : peers.map(p => h('option', { key: p.deviceId, value: p.deviceId }, p.deviceName)),
            ),
            h('select', { style: S.select, value: projectId, onChange: e => setProjectId(e.target.value) },
              projects.length === 0 ? h('option', { value: '' }, 'No shared projects') : projects.map(pr => h('option', { key: pr.id, value: pr.id }, pr.name)),
            ),
            !termId
              ? h('button', { style: S.btn('primary'), disabled: !peerId || !projectId, onClick: startShell }, 'Start Interactive Shell')
              : h('button', { style: S.btn('danger'), onClick: killShell }, 'Kill Shell'),
            termId && h('button', { style: S.btn(), onClick: sendCtrlC }, 'Send Ctrl+C'),
            h('button', { style: S.btn(), onClick: () => setLocalLog('') }, 'Clear'),
          ),
          termMeta && h('span', { style: S.pill(true) }, `${termMeta.shell} (${termMeta.platform})`),
        ),

        h('pre', { ref: boxRef, style: S.termBox },
          outputText || 'Run any command below (auto-executes in the remote project folder), or click "Start Interactive Shell" for a persistent live session.',
        ),

        h('form', { onSubmit: sendCommand, style: { display: 'flex', gap: '8px' } },
          h('input', {
            style: { ...S.input, ...S.mono },
            placeholder: termId ? 'Type stdin / shell command and press Enter…' : 'Run one-shot command in remote project directory…',
            disabled: !peerId || !projectId,
            value: cmdInput,
            onChange: e => setCmdInput(e.target.value),
            onKeyDown: (e) => {
              if (e.key === 'ArrowUp' && history.length > 0) {
                e.preventDefault();
                const nextIdx = Math.min(history.length - 1, histIdx + 1);
                setHistIdx(nextIdx);
                setCmdInput(history[nextIdx] || '');
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                const nextIdx = histIdx - 1;
                setHistIdx(nextIdx);
                setCmdInput(nextIdx < 0 ? '' : (history[nextIdx] || ''));
              }
            },
          }),
          h('button', { type: 'submit', style: S.btn('primary'), disabled: !peerId || !projectId }, 'Run'),
        ),
      );
    }

    function SyncEverythingTab({ status, refresh, syncProgress, notify }) {
      const peers = (status?.peers || []).filter(p => p.online);
      const allCats = status?.syncCategories || ['sessions', 'plugins', 'skills', 'settings', 'credentials'];
      const [peerId, setPeerId] = useState('');
      const [categories, setCategories] = useState(status?.settings?.sync?.categories || allCats);
      const [installPlugins, setInstallPlugins] = useState(status?.settings?.sync?.installPluginsOnPull !== false);
      const [preview, setPreview] = useState(null);
      const [report, setReport] = useState(null);
      const [manualInstallReport, setManualInstallReport] = useState(null);
      const [repairReport, setRepairReport] = useState(null);
      const [busy, setBusy] = useState(false);

      useEffect(() => {
        if (!peerId && peers.length > 0) setPeerId(peers[0].deviceId);
      }, [peers, peerId]);

      const toggleCat = (cat) => {
        setCategories(prev => (prev.includes(cat) ? prev.filter(c => c !== cat) : [...prev, cat]));
      };

      const runSync = async (direction, dryRun) => {
        if (!peerId) return;
        setBusy(true);
        try {
          const endpoint = dryRun ? '/sync/preview' : '/sync/run';
          const res = await apiPost(endpoint, { peerId, direction, categories, installPlugins });
          if (dryRun) {
            setPreview(res);
            setReport(null);
          } else {
            setReport(res);
            setManualInstallReport(null);
            setPreview(null);
            await refresh();
            notify('ok', `Sync complete (pulled ${res.results?.pulled?.length || 0}, pushed ${res.results?.pushed?.length || 0})`);
          }
        } catch (err) {
          notify('error', err.message);
        } finally {
          setBusy(false);
        }
      };

      const runPluginInstall = async (targetPeerId) => {
        setBusy(true);
        try {
          const res = await apiPost('/sync/install-plugins', targetPeerId ? { peerId: targetPeerId } : {});
          setManualInstallReport(res);
          await refresh();
          const ok = Boolean(res.result?.ok);
          notify(ok ? 'ok' : 'error', ok
            ? `Plugin install (${res.target}) succeeded`
            : `Plugin install (${res.target}) failed: ${res.result?.error || 'see details'}`);
        } catch (err) {
          notify('error', err.message);
        } finally {
          setBusy(false);
        }
      };

      const runRepairWorkspaces = async () => {
        setBusy(true);
        try {
          const res = await apiPost('/sync/repair-workspaces', {});
          setRepairReport(res.report || null);
          await refresh();
          const r = res.report || {};
          notify('ok', `Repaired workspaces (+${r.workspacesRegistered || 0}), migrated ${r.sessionsMigrated || 0} session(s), hydrated ${r.titlesHydrated || 0} title(s)`);
        } catch (err) {
          notify('error', err.message);
        } finally {
          setBusy(false);
        }
      };

      const renderPluginInstallStatus = (label, info) => {
        if (!info) return null;
        const diag = String(info.stderr || info.stdout || '').trim();
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '6px', fontSize: '12px' } },
          h('div', { style: { color: info.ok ? '#3fb950' : '#f85149', fontWeight: 600 } },
            `Plugin install (${label}) [${info.pnpmSource || 'path'}]: ${info.ok ? 'succeeded (restart DSH to load newly added plugins)' : (info.error || info.reason || 'failed')}`,
          ),
          Array.isArray(info.activatedBundles) && info.activatedBundles.length > 0 && h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } },
            `Activated bundles: ${info.activatedBundles.join(', ')}`,
          ),
          Array.isArray(info.unresolvedBundles) && info.unresolvedBundles.length > 0 && h('div', { style: { color: '#d29922' } },
            `Pending / not yet installed (held out of boot config so DSH stays bootable): ${info.unresolvedBundles.join(', ')}`,
          ),
          !info.ok && diag && h('pre', {
            style: {
              ...S.mono,
              color: '#f85149',
              margin: 0,
              maxHeight: '160px',
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              padding: '6px 8px',
              borderRadius: '6px',
              background: 'rgba(248,81,73,0.08)',
            },
          }, diag),
        );
      };

      const backups = status?.backups || [];
      const remoteWorkspaces = status?.remoteWorkspaces || [];

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
        h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, 'Sync Everything Between DeepSeek Harness Desktop Apps'),
          h('div', { style: S.row },
            h('span', { style: S.label }, 'Target Peer:'),
            h('select', { style: S.select, value: peerId, onChange: e => setPeerId(e.target.value) },
              peers.length === 0 ? h('option', { value: '' }, 'No online peers') : peers.map(p => h('option', { key: p.deviceId, value: p.deviceId }, `${p.deviceName} (${p.platform})`)),
            ),
          ),
          h('div', { style: S.row },
            ...allCats.map(cat => h('label', { key: cat, style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
              h('input', { type: 'checkbox', checked: categories.includes(cat), onChange: () => toggleCat(cat) }),
              h('span', null, cat.charAt(0).toUpperCase() + cat.slice(1)),
            )),
          ),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '12px' } },
            h('input', { type: 'checkbox', checked: installPlugins, onChange: e => setInstallPlugins(e.target.checked) }),
            h('span', null, 'Automatically install synced plugins via pnpm when plugins change'),
          ),
          h('div', { style: S.row },
            h('button', { style: S.btn(), disabled: busy || !peerId || categories.length === 0, onClick: () => runSync('both', true) }, 'Preview Two-Way Diff'),
            h('button', { style: S.btn(), disabled: busy || !peerId || categories.length === 0, onClick: () => runSync('pull', false) }, 'Pull From Peer'),
            h('button', { style: S.btn(), disabled: busy || !peerId || categories.length === 0, onClick: () => runSync('push', false) }, 'Push To Peer'),
            h('button', { style: S.btn('primary'), disabled: busy || !peerId || categories.length === 0, onClick: () => runSync('both', false) }, 'Two-Way Sync Now'),
            h('button', { style: S.btn(), disabled: busy, onClick: () => runPluginInstall('') }, 'Install / Repair Synced Plugins (Local)'),
            peerId && h('button', { style: S.btn(), disabled: busy, onClick: () => runPluginInstall(peerId) }, 'Install Plugins on Peer'),
            h('button', { style: S.btn(), disabled: busy, onClick: runRepairWorkspaces }, 'Repair Synced Workspaces & Titles'),
          ),
          busy && syncProgress && h('div', { style: S.notice('info') },
            `${syncProgress.phase}: ${syncProgress.key || ''} (${syncProgress.completed || 0}/${syncProgress.total || 0})`,
          ),
        ),

        preview && h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, `Preview Diff — Pull: ${preview.diff.pull.length}, Push: ${preview.diff.push.length}, Unchanged: ${preview.diff.unchangedCount}`),
          h('div', { style: { maxHeight: '220px', overflow: 'auto', ...S.mono } },
            ...preview.diff.pull.map(i => h('div', { key: 'pull-' + i.key }, `↓ PULL  ${i.key} (${i.reason}, ${i.size}B)`)),
            ...preview.diff.push.map(i => h('div', { key: 'push-' + i.key }, `↑ PUSH  ${i.key} (${i.reason}, ${i.size}B)`)),
            preview.diff.pull.length === 0 && preview.diff.push.length === 0 && h('div', null, 'Everything is already in sync!'),
          ),
        ),

        report && h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, `Sync Result (Backup ID: ${report.results.backupId})`),
          h('div', null, `Pulled: ${report.results.pulled.length} • Pushed: ${report.results.pushed.length} • Skipped: ${report.results.skipped.length} • Errors: ${report.results.errors.length}`),
          report.results.workspaceReconcile && h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } },
            `Workspaces: +${report.results.workspaceReconcile.workspacesRegistered || 0}, Migrated sessions: ${report.results.workspaceReconcile.sessionsMigrated || 0}, Hydrated titles: ${report.results.workspaceReconcile.titlesHydrated || 0}`,
            ((report.results.pulled || []).some(k => k.startsWith('sessions/')) || (report.results.workspaceReconcile.sessionsMigrated || 0) > 0)
              ? ' — Restart DSH if newly pulled threads do not appear grouped right away.'
              : '',
          ),
          report.results.errors.length > 0 && h('pre', { style: { ...S.mono, color: '#f85149', margin: 0 } }, JSON.stringify(report.results.errors, null, 2)),
          renderPluginInstallStatus('Local', report.results.pluginInstall),
          renderPluginInstallStatus('Remote Peer', report.results.remotePluginInstall),
        ),

        repairReport && h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, 'Workspace & Title Repair Result'),
          h('div', null,
            `Scanned sessions: ${repairReport.scannedSessions || 0} • Workspaces registered: +${repairReport.workspacesRegistered || 0} • Migrated sessions: ${repairReport.sessionsMigrated || 0} • Hydrated titles: ${repairReport.titlesHydrated || 0}`,
          ),
          h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } },
            'Restart DSH if newly grouped threads or titles do not immediately refresh in the sidebar.',
          ),
        ),

        remoteWorkspaces.length > 0 && h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, `Synced Remote Workspaces (${remoteWorkspaces.length})`),
          ...remoteWorkspaces.map(rw => h('div', { key: rw.localPath, style: { display: 'flex', flexDirection: 'column', gap: '2px', fontSize: '12px' } },
            h('div', null,
              h('strong', null, rw.displayTitle || rw.title || rw.remotePath),
              rw.peerName && h('span', { style: { marginLeft: '8px', color: 'var(--dsw-alias-label-secondary)' } }, `(${rw.peerName})`),
            ),
            h('div', { style: { ...S.mono, color: 'var(--dsw-alias-label-secondary)' } }, `${rw.remotePath} → ${rw.localPath}`),
          )),
        ),

        manualInstallReport && h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, `Manual Plugin Install (${manualInstallReport.target})`),
          renderPluginInstallStatus(manualInstallReport.target === 'remote' ? 'Remote Peer' : 'Local', manualInstallReport.result),
        ),

        backups.length > 0 && h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, `Pre-Sync Safety Backups (${backups.length})`),
          ...backups.slice(0, 8).map(b => h('div', { key: b.id, style: { ...S.row, justifyContent: 'space-between' } },
            h('span', { style: S.mono }, `${b.id} (${b.fileCount} files, ${b.totalBytes} B)`),
            h('button', {
              style: S.btn(),
              onClick: () => apiPost('/sync/restore', { backupId: b.id }).then(res => { refresh(); notify('ok', `Restored ${res.restoredCount} files from ${b.id}`); }).catch(err => notify('error', err.message)),
            }, 'Restore'),
          )),
        ),
      );
    }

    function MirrorsTab({ status, refresh, notify }) {
      const peers = status?.peers || [];
      const mirrors = status?.mirrors || [];

      const [peerId, setPeerId] = useState('');
      const [remoteProjects, setRemoteProjects] = useState([]);
      const [remoteProjectId, setRemoteProjectId] = useState('');
      const [localPath, setLocalPath] = useState('');
      const [mode, setMode] = useState('manual');
      const [previewInfo, setPreviewInfo] = useState(null);
      const [busy, setBusy] = useState(false);

      useEffect(() => {
        if (!peerId && peers.length > 0) setPeerId(peers[0].deviceId);
      }, [peers, peerId]);

      useEffect(() => {
        const peer = peers.find(p => p.deviceId === peerId);
        if (!peer || !peer.online) {
          setRemoteProjects([]);
          return;
        }
        apiPost('/remote/projects', { peerId }).then((res) => {
          const list = res.projects || [];
          setRemoteProjects(list);
          if (list.length > 0) setRemoteProjectId(list[0].id);
        }).catch(() => setRemoteProjects([]));
      }, [peerId, status]);

      const onAddMirror = async () => {
        const proj = remoteProjects.find(p => p.id === remoteProjectId);
        if (!peerId || !remoteProjectId || !localPath.trim()) return;
        setBusy(true);
        try {
          await apiPost('/mirrors/save', {
            peerId,
            remoteProjectId,
            remoteProjectName: proj?.name || remoteProjectId,
            localPath: localPath.trim(),
            mode,
          });
          setLocalPath('');
          await refresh();
          notify('ok', 'Project mirror saved');
        } catch (err) {
          notify('error', err.message);
        } finally {
          setBusy(false);
        }
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
        h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, 'Add Optional Per-Project Folder Mirror'),
          h('div', { style: S.row },
            h('div', { style: S.col },
              h('span', { style: S.label }, 'Remote Peer'),
              h('select', { style: S.select, value: peerId, onChange: e => setPeerId(e.target.value) },
                peers.map(p => h('option', { key: p.deviceId, value: p.deviceId }, p.deviceName)),
              ),
            ),
            h('div', { style: S.col },
              h('span', { style: S.label }, 'Remote Project'),
              h('select', { style: S.select, value: remoteProjectId, onChange: e => setRemoteProjectId(e.target.value) },
                remoteProjects.map(rp => h('option', { key: rp.id, value: rp.id }, rp.name)),
              ),
            ),
            h('div', { style: { ...S.col, flex: 2 } },
              h('span', { style: S.label }, 'Local Folder Path'),
              h('input', {
                style: S.input,
                placeholder: 'E:\\Work\\my-mirrored-project',
                value: localPath,
                onChange: e => setLocalPath(e.target.value),
              }),
            ),
            h('div', { style: S.col },
              h('span', { style: S.label }, 'Mode'),
              h('select', { style: S.select, value: mode, onChange: e => setMode(e.target.value) },
                h('option', { value: 'manual' }, 'Manual Sync'),
                h('option', { value: 'watch' }, 'Auto-Watch Local Changes'),
              ),
            ),
            h('button', { style: S.btn('primary'), disabled: busy || !localPath.trim() || !remoteProjectId, onClick: onAddMirror }, 'Add Mirror'),
          ),
        ),

        h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, `Configured Project Mirrors (${mirrors.length})`),
          mirrors.length === 0
            ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, 'No mirrors configured yet. Live Remote Access works without mirroring; add a mirror here whenever you also want an offline local copy.')
            : mirrors.map((m) => {
                const peer = peers.find(p => p.deviceId === m.peerId);
                return h('div', {
                  key: m.id,
                  style: {
                    ...S.row,
                    justifyContent: 'space-between',
                    padding: '10px',
                    borderRadius: '8px',
                    border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.2))',
                  },
                },
                  h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h('strong', null, `${peer?.deviceName || m.peerId} / ${m.remoteProjectName || m.remoteProjectId}`),
                    h('div', { style: { ...S.mono, color: 'var(--dsw-alias-label-secondary)' } },
                      `Local: ${m.localPath}  •  Mode: ${m.mode}${m.lastSyncAt ? `  •  Last synced: ${m.lastSyncAt}` : ''}`,
                    ),
                  ),
                  h('div', { style: S.row },
                    h('button', {
                      style: S.btn(),
                      onClick: () => apiPost('/mirrors/preview', { mirrorId: m.id, direction: 'both' }).then(res => setPreviewInfo(res)).catch(err => notify('error', err.message)),
                    }, 'Preview'),
                    h('button', {
                      style: S.btn(),
                      onClick: () => apiPost('/mirrors/sync', { mirrorId: m.id, direction: 'pull' }).then(res => { refresh(); notify('ok', `Pulled ${res.summary.pulled.length}`); }).catch(err => notify('error', err.message)),
                    }, 'Pull'),
                    h('button', {
                      style: S.btn(),
                      onClick: () => apiPost('/mirrors/sync', { mirrorId: m.id, direction: 'push' }).then(res => { refresh(); notify('ok', `Pushed ${res.summary.pushed.length}`); }).catch(err => notify('error', err.message)),
                    }, 'Push'),
                    h('button', {
                      style: S.btn('primary'),
                      onClick: () => apiPost('/mirrors/sync', { mirrorId: m.id, direction: 'both' }).then(res => { refresh(); notify('ok', `Two-way synced (${res.summary.conflicts.length} conflicts preserved)`); }).catch(err => notify('error', err.message)),
                    }, 'Two-Way Sync'),
                    h('button', {
                      style: S.btn('danger'),
                      onClick: () => apiPost('/mirrors/remove', { mirrorId: m.id }).then(() => refresh()).catch(err => notify('error', err.message)),
                    }, 'Remove'),
                  ),
                );
              }),
        ),

        previewInfo && h('div', { style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between' } },
            h('strong', null, 'Mirror Sync Preview'),
            h('button', { style: S.btn(), onClick: () => setPreviewInfo(null) }, 'Close'),
          ),
          h('pre', { style: { ...S.mono, margin: 0, maxHeight: '220px', overflow: 'auto' } }, JSON.stringify(previewInfo.plan, null, 2)),
        ),
      );
    }

    function CloudSyncTab({ status, refresh, cloudProgress, notify }) {
      const cloud = status?.cloud || {};
      const auth = cloud.auth || {};
      const stateSync = cloud.stateSync || {};
      const [ghProbe, setGhProbe] = useState(null);
      const [patInput, setPatInput] = useState('');
      const [clientId, setClientId] = useState('');
      const [deviceFlow, setDeviceFlow] = useState(null);
      const [busy, setBusy] = useState(false);

      const allCategories = cloud.cloudStateCategories || ['settings', 'plugins', 'sessions', 'workspaces', 'skills', 'toolchain', 'vault'];
      const activeCategories = cloud.categories || allCategories;

      const runAction = async (fn, successMsg) => {
        setBusy(true);
        try {
          const out = await fn();
          await refresh();
          if (successMsg) notify('ok', successMsg);
          return out;
        } catch (err) {
          notify('error', err.message);
          return null;
        } finally {
          setBusy(false);
        }
      };

      const toggleCategory = async (cat) => {
        const next = activeCategories.includes(cat)
          ? activeCategories.filter(c => c !== cat)
          : [...activeCategories, cat];
        await runAction(() => apiPost('/cloud/settings', { categories: next }));
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        h('div', { style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between' } },
            h('div', null,
              h('h3', { style: S.cardTitle }, 'GitHub Cloud Account'),
              h('p', { style: S.sub }, auth.authenticated
                ? `Signed in as @${auth.login} (${auth.source}) • Private repos: ${cloud.repos?.stateRepoName || 'dsh-sync-state'} & ${cloud.repos?.projectsRepoName || 'dsh-sync-projects'}`
                : 'Connect GitHub to sync DSH state & projects across your PCs without touching public/team project branches.'),
            ),
            h('div', { style: S.row },
              auth.authenticated && h('button', {
                style: S.btn('primary'),
                disabled: busy,
                onClick: () => runAction(() => apiPost('/cloud/sync-now', { scope: 'all' }), 'Cloud Sync completed.'),
              }, 'Sync Now'),
              auth.authenticated && h('button', {
                style: S.btn(),
                disabled: busy,
                onClick: () => runAction(() => apiPost(cloud.paused ? '/cloud/resume' : '/cloud/pause', {})),
              }, cloud.paused ? 'Resume Sync' : 'Pause Sync'),
              auth.authenticated && h('button', {
                style: S.btn('danger'),
                disabled: busy,
                onClick: () => runAction(() => apiPost('/cloud/auth/disconnect', {}), 'GitHub disconnected.'),
              }, 'Disconnect'),
            ),
          ),
          !auth.authenticated && h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
            h('div', { style: S.row },
              h('button', {
                style: S.btn('primary'),
                disabled: busy,
                onClick: () => runAction(() => apiPost('/cloud/auth/connect-gh', {}), 'Connected via gh CLI!'),
              }, 'Connect with gh CLI'),
              h('button', {
                style: S.btn(),
                disabled: busy,
                onClick: async () => {
                  const res = await runAction(() => apiPost('/cloud/auth/detect-gh', {}));
                  if (res) setGhProbe(res.gh);
                },
              }, 'Detect gh CLI'),
            ),
            ghProbe && h('div', { style: S.notice(ghProbe.available ? 'ok' : 'info') },
              ghProbe.available ? `Detected gh CLI session for @${ghProbe.login}. Click "Connect with gh CLI" above.` : `gh CLI unavailable: ${ghProbe.reason}`,
            ),
            h('div', { style: S.row },
              h('input', {
                style: { ...S.input, flex: 2 },
                type: 'password',
                placeholder: 'Or paste a GitHub Personal Access Token (repo scope)',
                value: patInput,
                onChange: e => setPatInput(e.target.value),
              }),
              h('button', {
                style: S.btn(),
                disabled: busy || !patInput.trim(),
                onClick: () => runAction(() => apiPost('/cloud/auth/connect-pat', { token: patInput.trim() }), 'GitHub PAT connected!').then(() => setPatInput('')),
              }, 'Connect PAT'),
            ),
            h('div', { style: S.row },
              h('input', {
                style: { ...S.input, flex: 1 },
                placeholder: 'Optional GitHub OAuth Client ID (or DSH_GITHUB_CLIENT_ID)',
                value: clientId,
                onChange: e => setClientId(e.target.value),
              }),
              h('button', {
                style: S.btn(),
                disabled: busy,
                onClick: async () => {
                  const res = await runAction(() => apiPost('/cloud/auth/device-start', { clientId: clientId.trim() || undefined }));
                  if (res?.flow) setDeviceFlow(res.flow);
                },
              }, 'Start GitHub Device Flow'),
            ),
            deviceFlow && h('div', { style: S.notice('info') },
              h('div', { style: S.row },
                h('span', null, `Open ${deviceFlow.verificationUri} and enter code: `),
                h('strong', { style: S.mono }, deviceFlow.userCode),
                h('button', { style: S.btn(), onClick: () => copyText(deviceFlow.userCode) }, 'Copy Code'),
                h('button', {
                  style: S.btn('primary'),
                  disabled: busy,
                  onClick: async () => {
                    const r = await runAction(() => apiPost('/cloud/auth/device-poll', { deviceCode: deviceFlow.deviceCode, clientId: deviceFlow.clientId }));
                    if (r?.status === 'authorized') {
                      setDeviceFlow(null);
                      notify('ok', 'GitHub Device Flow authorized!');
                    } else if (r?.status) {
                      notify('info', `Device flow status: ${r.status}`);
                    }
                  },
                }, 'Complete Sign-In'),
              ),
            ),
          ),
        ),

        h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, 'Synced DSH Client Categories'),
          h('div', { style: S.row },
            allCategories.map(cat => h('label', {
              key: cat,
              style: { display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '5px 10px', borderRadius: '7px', border: '1px solid rgba(128,128,128,0.24)', cursor: 'pointer' },
            },
              h('input', {
                type: 'checkbox',
                checked: activeCategories.includes(cat),
                onChange: () => toggleCategory(cat),
              }),
              h('span', null, cat),
            )),
          ),
          h('div', { style: S.sub },
            `Last sync: ${stateSync.lastSyncAt || 'Never'} • Rate limit remaining: ${cloud.rateLimit?.remaining ?? '—'}/${cloud.rateLimit?.limit ?? '—'}${cloudProgress ? ` • Phase: ${cloudProgress.phase}` : ''}`,
          ),
        ),
      );
    }

    function SyncedProjectsTab({ status, refresh, bootstrapLogs, notify }) {
      const projects = status?.cloud?.projects || [];
      const [clonePaths, setClonePaths] = useState({});
      const [secretInputs, setSecretInputs] = useState({});
      const [busyId, setBusyId] = useState('');

      const runProjAction = async (id, fn, msg) => {
        setBusyId(id);
        try {
          await fn();
          await refresh();
          if (msg) notify('ok', msg);
        } catch (err) {
          notify('error', err.message);
        } finally {
          setBusyId('');
        }
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        h('div', { style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between' } },
            h('div', null,
              h('h3', { style: S.cardTitle }, `Synced Workspaces (${projects.length})`),
              h('p', { style: S.sub }, 'Origin-Relative Delta + unpushed.bundle on private `dsh-sync-projects` (`ws/<workspaceId>`). Real project `origin` branches are never touched.'),
            ),
            h('div', { style: S.row },
              h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(status?.settings?.cloud?.autoCloneNewProjects),
                  onChange: e => runProjAction('all', () => apiPost('/cloud/settings', { autoCloneNewProjects: e.target.checked })),
                }),
                'Auto-Clone New Projects',
              ),
              h('button', {
                style: S.btn('primary'),
                disabled: busyId === 'all',
                onClick: () => runProjAction('all', () => apiPost('/cloud/projects/sync', {}), 'Synced all projects.'),
              }, 'Sync All Projects'),
            ),
          ),
        ),

        ...projects.map(p => h('div', { key: p.workspaceId, style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between' } },
            h('div', null,
              h('div', { style: S.row },
                h('strong', null, p.title),
                h('span', { style: S.pill(p.hydratedLocally && p.status !== 'conflict' && p.status !== 'error') }, p.mode),
                p.isWorktree && h('span', { style: S.pill(true) }, 'Worktree'),
                p.lockfileDrift?.hasDrift && h('span', { style: S.pill(false) }, 'Dependencies changed — Run install'),
              ),
              h('div', { style: { ...S.sub, ...S.mono, marginTop: '4px' } },
                `${p.localPath || 'Not cloned locally yet'}${p.repoUrl ? ` • ${p.repoUrl}` : ''}${p.branch ? ` (${p.branch})` : ''}`,
              ),
              h('div', { style: S.sub },
                `Dirty: ${p.dirtyCount} • Unpushed commits: ${p.unpushedCount} • Last sync: ${p.lastSyncAt || 'Never'}`,
              ),
            ),
            h('div', { style: S.row },
              h('select', {
                style: S.select,
                value: p.configuredMode || 'auto',
                onChange: e => runProjAction(p.workspaceId, () => apiPost('/cloud/projects/config', { workspaceId: p.workspaceId, mode: e.target.value })),
              },
                h('option', { value: 'auto' }, 'Auto (Git Delta + Bundle)'),
                h('option', { value: 'git-delta' }, 'Git Delta + Bundle'),
                h('option', { value: 'snapshot' }, 'Cloud Snapshot Mode'),
                h('option', { value: 'paused' }, 'Paused'),
              ),
              p.hydratedLocally && h('button', {
                style: S.btn('primary'),
                disabled: busyId === p.workspaceId,
                onClick: () => runProjAction(p.workspaceId, () => apiPost('/cloud/projects/sync', { workspaceId: p.workspaceId }), `Synced ${p.title}.`),
              }, 'Sync'),
            ),
          ),

          !p.hydratedLocally && h('div', { style: S.row },
            h('input', {
              style: { ...S.input, flex: 2 },
              placeholder: `${status?.settings?.cloud?.projectsRoot || '~/DSH-Projects'}/${p.title}`,
              value: clonePaths[p.workspaceId] ?? '',
              onChange: e => setClonePaths(prev => ({ ...prev, [p.workspaceId]: e.target.value })),
            }),
            h('button', {
              style: S.btn('primary'),
              disabled: busyId === p.workspaceId,
              onClick: () => runProjAction(p.workspaceId, () => apiPost('/cloud/projects/clone', {
                workspaceId: p.workspaceId,
                targetDir: (clonePaths[p.workspaceId] || '').trim() || undefined,
              }), `Cloned and synced ${p.title}.`),
            }, 'Clone & Sync Here'),
          ),

          p.hydratedLocally && h('div', { style: S.row },
            h('input', {
              style: { ...S.input, flex: 2 },
              placeholder: 'Opt-in encrypted .env paths (comma-separated, e.g. .env.local,.env)',
              value: secretInputs[p.workspaceId] ?? (p.encryptedSecrets || []).join(', '),
              onChange: e => setSecretInputs(prev => ({ ...prev, [p.workspaceId]: e.target.value })),
            }),
            h('button', {
              style: S.btn(),
              onClick: () => {
                const raw = secretInputs[p.workspaceId] ?? (p.encryptedSecrets || []).join(', ');
                const encryptedSecrets = raw.split(',').map(s => s.trim()).filter(Boolean);
                return runProjAction(p.workspaceId, () => apiPost('/cloud/projects/config', { workspaceId: p.workspaceId, encryptedSecrets }), 'Updated encrypted secret paths.');
              },
            }, 'Save Secrets'),
            (p.lockfileDrift?.hasDrift || (p.bootstrap?.packageManagers?.length || 0) > 0) && h('button', {
              style: S.btn(p.lockfileDrift?.hasDrift ? 'primary' : 'default'),
              disabled: busyId === p.workspaceId,
              onClick: () => runProjAction(p.workspaceId, () => apiPost('/bootstrap/project-install', { workspaceId: p.workspaceId, approved: true }), 'Dependencies installed.'),
            }, p.lockfileDrift?.hasDrift ? 'Run Install (Drift)' : 'Install Dependencies'),
          ),

          p.branchDivergence && h('div', { style: S.notice('error') },
            h('div', { style: S.row },
              h('span', null, `Branch divergence on ${p.branchDivergence.remoteBranch}: `),
              h('button', { style: S.btn(), onClick: () => runProjAction(p.workspaceId, () => apiPost('/cloud/projects/resolve-branch', { workspaceId: p.workspaceId, action: 'create-temp-branch' })) }, 'Create Temp Sync Branch'),
              h('button', { style: S.btn(), onClick: () => runProjAction(p.workspaceId, () => apiPost('/cloud/projects/resolve-branch', { workspaceId: p.workspaceId, action: 'rebase-local' })) }, 'Rebase Local on Synced'),
              h('button', { style: S.btn(), onClick: () => runProjAction(p.workspaceId, () => apiPost('/cloud/projects/resolve-branch', { workspaceId: p.workspaceId, action: 'keep-local' })) }, 'Keep Local'),
            ),
          ),

          ...(p.conflicts || []).map(c => h('div', { key: c.id || c.conflictRelPath, style: S.notice('error') },
            h('div', { style: { ...S.row, justifyContent: 'space-between' } },
              h('span', { style: S.mono }, `Conflict: ${c.relPath} (saved ${c.conflictRelPath})`),
              h('div', { style: S.row },
                h('button', { style: S.btn(), onClick: () => runProjAction(p.workspaceId, () => apiPost('/cloud/projects/resolve-conflict', { workspaceId: p.workspaceId, conflictId: c.conflictRelPath, resolution: 'keep-local' })) }, 'Keep Local'),
                h('button', { style: S.btn('primary'), onClick: () => runProjAction(p.workspaceId, () => apiPost('/cloud/projects/resolve-conflict', { workspaceId: p.workspaceId, conflictId: c.conflictRelPath, resolution: 'use-incoming' })) }, 'Use Incoming'),
                h('button', { style: S.btn(), onClick: () => runProjAction(p.workspaceId, () => apiPost('/cloud/projects/resolve-conflict', { workspaceId: p.workspaceId, conflictId: c.conflictRelPath, resolution: 'keep-both' })) }, 'Keep Both'),
              ),
            ),
          )),
        )),

        bootstrapLogs.length > 0 && h('pre', { style: S.termBox }, bootstrapLogs.map(l => l.chunk || '').join('')),
      );
    }

    function PreflightTab({ status, refresh, bootstrapLogs, notify }) {
      const [toolchainText, setToolchainText] = useState('');
      const [preflight, setPreflight] = useState(null);
      const [selected, setSelected] = useState({});
      const [busy, setBusy] = useState(false);

      useEffect(() => {
        apiGet('/bootstrap/toolchain').then((res) => {
          if (res?.toolchain) setToolchainText(JSON.stringify(res.toolchain, null, 2));
        }).catch(() => {});
      }, []);

      const runCheck = async () => {
        setBusy(true);
        try {
          let parsed;
          if (toolchainText.trim()) parsed = JSON.parse(toolchainText);
          const res = await apiPost('/bootstrap/preflight', { toolchain: parsed });
          setPreflight(res.preflight);
          const nextSel = {};
          for (const item of res.preflight?.items || []) {
            if (item.status === 'missing-installable') nextSel[item.id] = true;
          }
          setSelected(nextSel);
        } catch (err) {
          notify('error', err.message);
        } finally {
          setBusy(false);
        }
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        h('div', { style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between' } },
            h('div', null,
              h('h3', { style: S.cardTitle }, 'Environment Toolchain & Preflight Doctor'),
              h('p', { style: S.sub }, 'Scan runtimes and CLIs into `environment/toolchain.json`, compare against this PC, and run explicitly approved installs.'),
            ),
            h('div', { style: S.row },
              h('button', {
                style: S.btn(),
                disabled: busy,
                onClick: async () => {
                  setBusy(true);
                  try {
                    const res = await apiPost('/bootstrap/toolchain/scan', {});
                    setToolchainText(JSON.stringify(res.toolchain, null, 2));
                    notify('ok', 'Scanned local toolchain.');
                  } catch (err) {
                    notify('error', err.message);
                  } finally {
                    setBusy(false);
                  }
                },
              }, 'Scan Local PC'),
              h('button', {
                style: S.btn(),
                disabled: busy || !toolchainText.trim(),
                onClick: async () => {
                  setBusy(true);
                  try {
                    await apiPost('/bootstrap/toolchain/save', { toolchain: JSON.parse(toolchainText) });
                    notify('ok', 'Saved toolchain.json.');
                  } catch (err) {
                    notify('error', err.message);
                  } finally {
                    setBusy(false);
                  }
                },
              }, 'Save Toolchain'),
              h('button', { style: S.btn('primary'), disabled: busy, onClick: runCheck }, 'Run Preflight Doctor'),
            ),
          ),
          h('textarea', {
            style: { ...S.textarea, minHeight: '160px', border: '1px solid rgba(128,128,128,0.24)', borderRadius: '8px' },
            value: toolchainText,
            onChange: e => setToolchainText(e.target.value),
          }),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(status?.settings?.cloud?.syncDotfiles),
              onChange: e => apiPost('/cloud/settings', { syncDotfiles: e.target.checked }).then(() => refresh()),
            }),
            'Sync opt-in portable dotfiles (~/.gitconfig identity/aliases, AI CLI settings — never ~/.ssh)',
          ),
        ),

        preflight && h('div', { style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between' } },
            h('h3', { style: S.cardTitle }, `Preflight Matrix (${preflight.summary.ok} ready • ${preflight.summary.installable} installable • ${preflight.summary.manual} manual)`),
            preflight.summary.installable > 0 && h('button', {
              style: S.btn('primary'),
              disabled: busy,
              onClick: async () => {
                setBusy(true);
                try {
                  const selectedIds = Object.keys(selected).filter(k => selected[k]);
                  await apiPost('/bootstrap/preflight/install', { approved: true, selectedIds, preflight });
                  notify('ok', 'Selected toolchain installs finished.');
                  await runCheck();
                } catch (err) {
                  notify('error', err.message);
                } finally {
                  setBusy(false);
                }
              },
            }, 'Install Selected (Approved)'),
          ),
          ...(preflight.items || []).map(item => h('div', {
            key: item.id,
            style: { ...S.row, justifyContent: 'space-between', padding: '6px 8px', borderRadius: '6px', border: '1px solid rgba(128,128,128,0.18)' },
          },
            h('div', { style: S.row },
              item.status === 'missing-installable' && h('input', {
                type: 'checkbox',
                checked: Boolean(selected[item.id]),
                onChange: e => setSelected(prev => ({ ...prev, [item.id]: e.target.checked })),
              }),
              h('span', { style: S.pill(item.status === 'ok') }, item.status),
              h('strong', null, item.name),
              h('span', { style: S.sub }, item.installedVersion ? `installed ${item.installedVersion}` : `desired ${item.desiredVersion}`),
            ),
            h('span', { style: S.mono }, item.installCommand || item.manualHint || ''),
          )),
        ),

        bootstrapLogs.length > 0 && h('pre', { style: S.termBox }, bootstrapLogs.map(l => l.chunk || '').join('')),
      );
    }

    function VaultBackupsTab({ status, refresh, notify }) {
      const vault = status?.cloud?.vault || {};
      const backups = status?.cloud?.cloudBackups || [];
      const [recoveryKeyInput, setRecoveryKeyInput] = useState('');
      const [revealedKey, setRevealedKey] = useState('');
      const [busy, setBusy] = useState(false);

      const runVault = async (fn, msg) => {
        setBusy(true);
        try {
          const res = await fn();
          await refresh();
          if (msg) notify('ok', msg);
          return res;
        } catch (err) {
          notify('error', err.message);
          return null;
        } finally {
          setBusy(false);
        }
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        h('div', { style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between' } },
            h('div', null,
              h('h3', { style: S.cardTitle }, 'Zero-Knowledge AES-256-GCM Vault'),
              h('p', { style: S.sub }, `Status: ${vault.unlocked ? `Unlocked (keyId ${vault.keyId})` : vault.remoteInitialized ? 'Locked — paste your 256-bit Recovery Key' : 'Not initialized yet'}`),
            ),
            h('div', { style: S.row },
              !vault.unlocked && !vault.remoteInitialized && h('button', {
                style: S.btn('primary'),
                disabled: busy,
                onClick: async () => {
                  const r = await runVault(() => apiPost('/cloud/vault/setup', {}), 'Generated new 256-bit Recovery Key!');
                  if (r?.recoveryKey) setRevealedKey(r.recoveryKey);
                },
              }, 'Generate 256-bit Recovery Key'),
              vault.unlocked && h('button', {
                style: S.btn(),
                disabled: busy,
                onClick: async () => {
                  const r = await runVault(() => apiPost('/cloud/vault/rotate', {}), 'Rotated Recovery Key and re-encrypted Vault!');
                  if (r?.recoveryKey) setRevealedKey(r.recoveryKey);
                },
              }, 'Rotate Recovery Key'),
              vault.unlocked && h('button', {
                style: S.btn('danger'),
                disabled: busy,
                onClick: () => runVault(() => apiPost('/cloud/vault/lock', { forgetLocalKey: false }), 'Vault locked.'),
              }, 'Lock Vault'),
            ),
          ),
          revealedKey && h('div', { style: S.notice('ok') },
            h('div', { style: S.row },
              h('strong', null, 'Save this Recovery Key now (never pushed to GitHub): '),
              h('code', { style: S.mono }, revealedKey),
              h('button', { style: S.btn(), onClick: () => copyText(revealedKey) }, 'Copy Key'),
            ),
          ),
          !vault.unlocked && h('div', { style: S.row },
            h('input', {
              style: { ...S.input, flex: 2 },
              type: 'password',
              placeholder: 'Paste DSH1-XXXXXXXX-... Recovery Key to unlock',
              value: recoveryKeyInput,
              onChange: e => setRecoveryKeyInput(e.target.value),
            }),
            h('button', {
              style: S.btn('primary'),
              disabled: busy || !recoveryKeyInput.trim(),
              onClick: () => runVault(() => apiPost('/cloud/vault/unlock', { recoveryKey: recoveryKeyInput.trim() }), 'Vault unlocked!').then(() => setRecoveryKeyInput('')),
            }, 'Unlock Vault'),
          ),
        ),

        h('div', { style: S.card },
          h('h3', { style: S.cardTitle }, `Pre-Overwrite Cloud Sync Backups (${backups.length})`),
          backups.length === 0
            ? h('p', { style: S.sub }, 'Timestamped backups appear here automatically before any pulled setting, skill, session, or credential overwrites a local file.')
            : backups.map(b => h('div', {
                key: b.id,
                style: { ...S.row, justifyContent: 'space-between', padding: '6px 8px', borderRadius: '6px', border: '1px solid rgba(128,128,128,0.18)' },
              },
                h('span', { style: S.mono }, `${b.id} (${b.fileCount} files, ${b.totalBytes} bytes)`),
                h('button', {
                  style: S.btn(),
                  disabled: busy,
                  onClick: () => runVault(() => apiPost('/cloud/backups/restore', { backupId: b.id }), `Restored backup ${b.id}.`),
                }, 'Restore'),
              )),
        ),
      );
    }

    function MultiPcWorkspace({ ctx }) {
      const { status, error, refresh, termEvents, syncProgress, cloudProgress, bootstrapLogs } = useMultiPcStatus();
      const [tab, setTab] = useState('cloud');
      const [banner, setBanner] = useState(null);

      const notify = useCallback((kind, text) => {
        setBanner({ kind, text, at: Date.now() });
      }, []);

      const activeRemote = status?.activeRemote;
      const cloud = status?.cloud || {};
      const legacyEnabled = Boolean(status?.settings?.cloud?.legacyP2pEnabled || cloud.legacyP2pEnabled);
      const onlineCount = (status?.peers || []).filter(p => p.online).length;

      const cloudSyncState = cloud.stateSync?.state || 'idle';
      const cloudLabel = !cloud.auth?.authenticated
        ? 'Setup Required'
        : cloud.paused
          ? 'Paused'
          : cloudSyncState === 'syncing'
            ? 'Syncing…'
            : cloudSyncState === 'conflict'
              ? 'Conflict'
              : cloudSyncState === 'error'
                ? 'Sync Error'
                : (cloud.stateSync?.lastSyncAt ? 'Synced' : 'Ready');

      const tabs = [
        ['cloud', 'Cloud Sync'],
        ['projects', 'Synced Projects'],
        ['preflight', 'Environment & Preflight'],
        ['vault', 'Vault & Backups'],
        ...(legacyEnabled
          ? [
              ['devices', 'P2P Devices'],
              ['files', 'Remote Files'],
              ['terminal', 'Remote Terminal'],
              ['sync', 'Legacy P2P Sync'],
              ['mirrors', 'Mirrors'],
            ]
          : []),
      ];

      return h('div', { style: S.page },
        h('div', { style: S.header },
          h('div', { style: S.titleWrap },
            h('h1', { style: S.title }, 'DSH Cloud Sync & Multi-PC'),
            h('p', { style: S.sub },
              status?.localDevice
                ? `${status.localDevice.deviceName} • ${cloud.auth?.authenticated ? `@${cloud.auth.login} (${cloud.repos?.stateRepoName || 'dsh-sync-state'})` : 'GitHub Cloud Sync'}${legacyEnabled ? ` • ${onlineCount} P2P peer(s)` : ''}`
                : 'Connecting to DSH Multi-PC service…',
            ),
          ),
          h('div', { style: S.row },
            h('div', { style: S.pill(cloud.auth?.authenticated && !cloud.paused && cloudSyncState !== 'error' && cloudSyncState !== 'conflict') }, cloudLabel),
            activeRemote && h('div', { style: S.pill(true) },
              `AI Bound: ${activeRemote.peerName} / ${activeRemote.projectName}`,
            ),
            h('button', { style: S.btn(), onClick: refresh }, 'Refresh'),
          ),
        ),

        h('div', { style: S.tabBar },
          tabs.map(([id, label]) => h('button', {
            key: id,
            style: S.tab(tab === id),
            onClick: () => setTab(id),
          }, label)),
        ),

        h('div', { style: S.body },
          error && h('div', { style: S.notice('error') }, error),
          cloud.stateSync?.restartRequired && h('div', { style: { ...S.notice('info'), display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } },
            h('span', null, `Restart DeepSeek Harness to apply synced updates (${(cloud.stateSync.restartReasons || []).join(', ') || 'plugins/preferences'}).`),
            h('button', {
              style: S.btn(),
              onClick: () => apiPost('/cloud/restart-ack', {}).then(() => refresh()).catch(() => {}),
            }, 'Dismiss'),
          ),
          cloud.stateSync?.vaultNeedsUnlock && h('div', { style: S.notice('error') },
            'Encrypted Vault needs your 256-bit Recovery Key to decrypt credentials and .env secrets. Open the Vault & Backups tab.',
          ),
          banner && h('div', { style: { ...S.notice(banner.kind), display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
            h('span', null, banner.text),
            h('button', { style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer' }, onClick: () => setBanner(null) }, '✕'),
          ),

          tab === 'cloud' && h(CloudSyncTab, { status, refresh, cloudProgress, notify }),
          tab === 'projects' && h(SyncedProjectsTab, { status, refresh, bootstrapLogs, notify }),
          tab === 'preflight' && h(PreflightTab, { status, refresh, bootstrapLogs, notify }),
          tab === 'vault' && h(VaultBackupsTab, { status, refresh, notify }),
          legacyEnabled && tab === 'devices' && h(DevicesTab, { status, refresh, notify }),
          legacyEnabled && tab === 'files' && h(RemoteFilesTab, { status, refresh, notify }),
          legacyEnabled && tab === 'terminal' && h(RemoteTerminalTab, { status, termEvents, notify }),
          legacyEnabled && tab === 'sync' && h(SyncEverythingTab, { status, refresh, syncProgress, notify }),
          legacyEnabled && tab === 'mirrors' && h(MirrorsTab, { status, refresh, notify }),
        ),
      );
    }

    function SettingsSection({ ctx }) {
      const { status, error, refresh } = useMultiPcStatus();
      const [deviceName, setDeviceName] = useState('');
      const [listenPort, setListenPort] = useState('48731');
      const [lanDiscovery, setLanDiscovery] = useState(true);
      const [tunnelAutoStart, setTunnelAutoStart] = useState(false);
      const [tunnelBinaryPath, setTunnelBinaryPath] = useState('');
      const [autoSyncMinutes, setAutoSyncMinutes] = useState('0');
      const [projectsRoot, setProjectsRoot] = useState('');
      const [pollIntervalSec, setPollIntervalSec] = useState('25');
      const [autoCloneNewProjects, setAutoCloneNewProjects] = useState(false);
      const [syncDotfiles, setSyncDotfiles] = useState(false);
      const [legacyP2pEnabled, setLegacyP2pEnabled] = useState(false);
      const [newProjName, setNewProjName] = useState('');
      const [newProjPath, setNewProjPath] = useState('');
      const [msg, setMsg] = useState('');

      useEffect(() => {
        if (!status?.settings) return;
        setDeviceName(status.settings.deviceName || '');
        setListenPort(String(status.settings.listenPort ?? 48731));
        setLanDiscovery(status.settings.lanDiscovery !== false);
        setTunnelAutoStart(Boolean(status.settings.tunnel?.autoStart));
        setTunnelBinaryPath(status.settings.tunnel?.binaryPath || '');
        setAutoSyncMinutes(String(status.settings.sync?.autoSyncMinutes ?? 0));
        setProjectsRoot(status.settings.cloud?.projectsRoot || '');
        setPollIntervalSec(String(status.settings.cloud?.pollIntervalSec ?? 25));
        setAutoCloneNewProjects(Boolean(status.settings.cloud?.autoCloneNewProjects));
        setSyncDotfiles(Boolean(status.settings.cloud?.syncDotfiles));
        setLegacyP2pEnabled(Boolean(status.settings.cloud?.legacyP2pEnabled));
      }, [status?.settings?.deviceName, status?.settings?.listenPort, status?.settings?.cloud?.legacyP2pEnabled]);

      const saveSettings = async () => {
        try {
          await apiPost('/settings', {
            deviceName,
            listenPort: Number(listenPort),
            lanDiscovery,
            tunnel: { autoStart: tunnelAutoStart, binaryPath: tunnelBinaryPath },
            sync: { autoSyncMinutes: Number(autoSyncMinutes) },
          });
          await apiPost('/cloud/settings', {
            projectsRoot: projectsRoot.trim() || undefined,
            pollIntervalSec: Number(pollIntervalSec) || 25,
            autoCloneNewProjects,
            syncDotfiles,
            legacyP2pEnabled,
          });
          await refresh();
          setMsg('Settings saved.');
        } catch (err) {
          setMsg('Error: ' + err.message);
        }
      };

      const addProject = async () => {
        if (!newProjPath.trim()) return;
        try {
          await apiPost('/projects/add', { name: newProjName.trim(), path: newProjPath.trim() });
          setNewProjName('');
          setNewProjPath('');
          await refresh();
        } catch (err) {
          setMsg('Error: ' + err.message);
        }
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px', padding: '4px 0 24px', color: 'var(--dsw-alias-label-primary, inherit)' } },
        h('div', { style: { ...S.row, justifyContent: 'space-between' } },
          h('div', null,
            h('h2', { style: { margin: '0 0 4px', fontSize: '16px' } }, 'DSH Cloud Sync & Multi-PC Settings'),
            h('p', { style: S.sub }, 'Configure GitHub Cloud Sync defaults, project clone root, and optional Legacy P2P mode.'),
          ),
          ctx?.layout?.selectPanel && h('button', {
            style: S.btn('primary'),
            onClick: () => ctx.layout.selectPanel(PANEL_ID),
          }, 'Open Cloud Sync Panel'),
        ),
        error && h('div', { style: S.notice('error') }, error),
        msg && h('div', { style: S.notice(msg.startsWith('Error') ? 'error' : 'ok') }, msg),

        h('div', { style: S.card },
          h('div', { style: S.row },
            h('div', { style: S.col },
              h('span', { style: S.label }, 'Device Name'),
              h('input', { style: S.input, value: deviceName, onChange: e => setDeviceName(e.target.value) }),
            ),
            h('div', { style: { ...S.col, flex: 2 } },
              h('span', { style: S.label }, 'Default Projects Clone Root'),
              h('input', { style: S.input, value: projectsRoot, onChange: e => setProjectsRoot(e.target.value) }),
            ),
            h('div', { style: S.col },
              h('span', { style: S.label }, 'ETag Poll Interval (sec)'),
              h('input', { style: S.input, type: 'number', min: 10, value: pollIntervalSec, onChange: e => setPollIntervalSec(e.target.value) }),
            ),
          ),
          h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            h('input', { type: 'checkbox', checked: autoCloneNewProjects, onChange: e => setAutoCloneNewProjects(e.target.checked) }),
            h('span', null, 'Auto-clone new cloud projects into Default Projects Root'),
          ),
          h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            h('input', { type: 'checkbox', checked: syncDotfiles, onChange: e => setSyncDotfiles(e.target.checked) }),
            h('span', null, 'Sync opt-in portable dotfiles (excluding ~/.ssh and auth tokens)'),
          ),
          h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            h('input', { type: 'checkbox', checked: legacyP2pEnabled, onChange: e => setLegacyP2pEnabled(e.target.checked) }),
            h('span', null, 'Enable Legacy P2P Mode (direct E2EE WebSocket pairing, Remote Files & Remote Terminal)'),
          ),
          legacyP2pEnabled && h('div', { style: S.row },
            h('div', { style: S.col },
              h('span', { style: S.label }, 'Peer Listen Port (restart to change)'),
              h('input', { style: S.input, type: 'number', value: listenPort, onChange: e => setListenPort(e.target.value) }),
            ),
            h('div', { style: S.col },
              h('span', { style: S.label }, 'Auto-Sync Interval (minutes, 0 = manual)'),
              h('input', { style: S.input, type: 'number', min: 0, value: autoSyncMinutes, onChange: e => setAutoSyncMinutes(e.target.value) }),
            ),
          ),
          legacyP2pEnabled && h('div', { style: S.row },
            h('div', { style: { ...S.col, flex: 2 } },
              h('span', { style: S.label }, 'Optional cloudflared Binary Path'),
              h('input', { style: S.input, placeholder: 'Auto-detected from PATH or DSH profile', value: tunnelBinaryPath, onChange: e => setTunnelBinaryPath(e.target.value) }),
            ),
          ),
          legacyP2pEnabled && h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            h('input', { type: 'checkbox', checked: lanDiscovery, onChange: e => setLanDiscovery(e.target.checked) }),
            h('span', null, 'Enable automatic LAN UDP discovery'),
          ),
          legacyP2pEnabled && h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            h('input', { type: 'checkbox', checked: tunnelAutoStart, onChange: e => setTunnelAutoStart(e.target.checked) }),
            h('span', null, 'Auto-start Cloudflare Quick Tunnel on launch'),
          ),
          h('div', { style: S.row },
            h('button', { style: S.btn('primary'), onClick: saveSettings }, 'Save Settings'),
          ),
        ),

        legacyP2pEnabled && h('div', { style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between' } },
            h('h3', { style: S.cardTitle }, `Shared Local Projects (${(status?.sharedProjects || []).length})`),
            h('button', { style: S.btn(), onClick: () => apiPost('/projects/refresh', {}).then(() => refresh()) }, 'Refresh DSH Workspaces'),
          ),
          h('div', { style: S.row },
            h('input', { style: { ...S.input, flex: 1 }, placeholder: 'Display Name (optional)', value: newProjName, onChange: e => setNewProjName(e.target.value) }),
            h('input', { style: { ...S.input, flex: 2 }, placeholder: 'Absolute folder path to share with paired PCs', value: newProjPath, onChange: e => setNewProjPath(e.target.value) }),
            h('button', { style: S.btn('primary'), onClick: addProject }, 'Add Folder'),
          ),
          ...(status?.sharedProjects || []).map(p => h('div', {
            key: p.id,
            style: { ...S.row, justifyContent: 'space-between', padding: '6px 8px', borderRadius: '6px', border: '1px solid rgba(128,128,128,0.18)' },
          },
            h('div', null,
              h('strong', null, p.name),
              h('span', { style: { ...S.mono, marginLeft: '10px', color: 'var(--dsw-alias-label-secondary)' } }, p.path),
            ),
            h('div', { style: S.row },
              h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px' } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(p.readOnly),
                  onChange: e => apiPost('/projects/readonly', { projectId: p.id, readOnly: e.target.checked }).then(() => refresh()),
                }),
                'Read-only',
              ),
              h('button', {
                style: S.btn('danger'),
                onClick: () => apiPost('/projects/remove', { projectId: p.id }).then(() => refresh()),
              }, 'Unshare'),
            ),
          )),
        ),
      );
    }

    function PanelIcon({ size }) {
      const s = size || 18;
      return h('svg', {
        width: s,
        height: s,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
        h('rect', { x: 2, y: 4, width: 9, height: 7, rx: 1.5 }),
        h('path', { d: 'M4.5 14h4' }),
        h('rect', { x: 13, y: 12, width: 9, height: 7, rx: 1.5 }),
        h('path', { d: 'M15.5 22h4' }),
        h('path', { d: 'M13 6.5h3.5a2 2 0 0 1 2 2V10' }),
        h('path', { d: 'M11 16.5H7.5a2 2 0 0 1-2-2V13' }),
      );
    }

    function SidebarBadge() {
      const [badge, setBadge] = useState(null);
      useEffect(() => {
        let alive = true;
        const load = () => {
          apiGet('/status').then((s) => {
            if (!alive) return;
            const onlinePeers = (s.peers || []).filter(p => p.online).length;
            const cloud = s.cloud || {};
            const st = cloud.stateSync?.state;
            if (st === 'conflict' || st === 'error' || cloud.stateSync?.vaultNeedsUnlock) {
              setBadge({ text: '!', ok: false });
            } else if (cloud.auth?.authenticated && !cloud.paused) {
              setBadge({ text: onlinePeers > 0 ? String(onlinePeers) : '✓', ok: true });
            } else if (onlinePeers > 0) {
              setBadge({ text: String(onlinePeers), ok: true });
            } else {
              setBadge(null);
            }
          }).catch(() => {});
        };
        load();
        const t = setInterval(load, 20000);
        return () => {
          alive = false;
          clearInterval(t);
        };
      }, []);

      if (!badge) return null;
      return h('span', {
        style: {
          fontSize: '10px',
          fontWeight: 700,
          padding: '1px 6px',
          borderRadius: '999px',
          background: badge.ok ? 'rgba(46, 160, 67, 0.22)' : 'rgba(248, 81, 73, 0.22)',
          color: badge.ok ? '#3fb950' : '#f85149',
        },
      }, badge.text);
    }

    return {
      inject: ['slots', 'layout', 'locale'],
      apply(ctx) {
        if (ctx.locale && typeof ctx.locale.register === 'function') {
          ctx.effect(() => ctx.locale.register(PANEL_ID, LOCALE), 'dsh-multi-pc: locale');
        }
        const t = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind(PANEL_ID) : null;
        const labelPanel = () => (t ? t('panel') : 'Multi-PC');
        const labelSettings = () => (t ? t('settingsNav') : 'Multi-PC Sync & Remote');

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: PANEL_ID,
        }, () => h(MultiPcWorkspace, { ctx })));

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 25,
          label: labelPanel,
          locale: PANEL_ID,
        }, PanelIcon));

        ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({
          name: 'sidebar.panellist.trailing',
          id: PANEL_ID,
        }, SidebarBadge));

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: PANEL_ID,
          order: 65,
          label: labelSettings,
          locale: PANEL_ID,
        }, () => h(SettingsSection, { ctx })));

        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PANEL_ID,
        }, (props) => {
          if (props?.view === 'summary') {
            return h('span', null, 'E2EE multi-PC sync (sessions, plugins, skills, settings, credentials) & live remote workspaces.');
          }
          return h(SettingsSection, { ctx });
        }));
      },
    };
  },
});
