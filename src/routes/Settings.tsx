import { useEffect, useState, type FormEvent } from 'react';
import { Navigate } from 'react-router-dom';
import type { BundleConfig, DigestConfig, User } from '../types.ts';
import {
  addBundle,
  addMcpServer,
  authorizeMcpServer,
  disconnectMcpServer,
  getBundles,
  getMcps,
  getSettings,
  removeBundle,
  removeMcpServer,
  restartMcpServer,
  updateBundle,
  updateModel,
  updateMcpServer,
  updateSettings,
} from '../services/api.ts';
import type { AppSettingsInfo, McpServerConfig, McpServerInfo } from '../services/api.ts';

interface SettingsProps {
  user: User;
}

interface AddFormState {
  path: string;
  name: string;
  icon: string;
  description: string;
}

const EMPTY_FORM: AddFormState = { path: '', name: '', icon: '📚', description: '' };

/** Frequencies offered for a bundle's digest (`digest.intervalDays`). 1 = daily (default). */
const DIGEST_INTERVAL_OPTIONS = [1, 2, 4, 7, 15, 30];

/** Option label for a digest frequency: "Daily", "Every 2 days", … */
function digestIntervalLabel(days: number): string {
  return days === 1 ? 'Daily' : `Every ${days} days`;
}

/**
 * Dropdown options: the curated list, plus the current value when it is
 * outside it (hand-edited bundles.json — the server accepts any 1–30), so
 * the select never silently shows a different frequency than the saved one.
 */
function digestIntervalOptions(current: number): number[] {
  const cur = Number.isInteger(current) && current >= 1 ? current : 1;
  return DIGEST_INTERVAL_OPTIONS.includes(cur) ? DIGEST_INTERVAL_OPTIONS : [cur, ...DIGEST_INTERVAL_OPTIONS].sort((a, b) => a - b);
}

interface McpFormState {
  name: string;
  command: string;
  argsText: string;
  envText: string;
  url: string;
  scopesText: string;
  toolPrefix: string;
  allowToolsText: string;
  perUser: boolean;
}

const EMPTY_MCP_FORM: McpFormState = {
  name: '',
  command: '',
  argsText: '',
  envText: '',
  url: '',
  scopesText: '',
  toolPrefix: '',
  allowToolsText: '',
  perUser: false,
};

/** One KEY=VALUE per line → Record. */
function parseEnvText(text: string): Record<string, string> | undefined {
  const entries = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const eq = l.indexOf('=');
      return eq === -1 ? [l, ''] : [l.slice(0, eq).trim(), l.slice(eq + 1)];
    })
    .filter(([k]) => k);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** Comma- or newline-separated names → string[]. */
function parseListText(text: string): string[] | undefined {
  const list = text
    .split(/[,\n]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function toMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export function Settings({ user }: SettingsProps) {
  const [bundles, setBundles] = useState<BundleConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<AddFormState>(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [accessEditId, setAccessEditId] = useState<string | null>(null);
  const [accessDraft, setAccessDraft] = useState('');
  const [accessSaving, setAccessSaving] = useState(false);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [detailsEditId, setDetailsEditId] = useState<string | null>(null);
  const [detailsDraft, setDetailsDraft] = useState({ name: '', icon: '', description: '' });
  const [detailsSaving, setDetailsSaving] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([]);
  const [workspaceUsers, setWorkspaceUsers] = useState<string[]>([]);
  const [mcpsEditId, setMcpsEditId] = useState<string | null>(null);
  const [mcpsDraft, setMcpsDraft] = useState<Set<string>>(new Set());
  const [mcpsSaving, setMcpsSaving] = useState(false);
  const [mcpsError, setMcpsError] = useState<string | null>(null);
  const [digestEditId, setDigestEditId] = useState<string | null>(null);
  const [thinkingDraft, setThinkingDraft] = useState<'off' | 'on'>('off');
  const [digestDraft, setDigestDraft] = useState<DigestConfig>({});
  const [digestSaving, setDigestSaving] = useState(false);
  const [digestError, setDigestError] = useState<string | null>(null);
  const [settingsInfo, setSettingsInfo] = useState<AppSettingsInfo | null>(null);
  const [modelDraft, setModelDraft] = useState('');
  const [modelSaving, setModelSaving] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const [rootDraft, setRootDraft] = useState('');
  const [rootSaving, setRootSaving] = useState(false);
  const [rootError, setRootError] = useState<string | null>(null);
  const [rootSaved, setRootSaved] = useState(false);
  /** 'new' → add form open; a server name → edit form for it; null → closed. */
  const [mcpEditing, setMcpEditing] = useState<string | null>(null);
  const [mcpForm, setMcpForm] = useState<McpFormState>(EMPTY_MCP_FORM);
  const [mcpSaving, setMcpSaving] = useState(false);
  const [mcpFormError, setMcpFormError] = useState<string | null>(null);
  const [mcpRestarting, setMcpRestarting] = useState<string | null>(null);
  /** Remote server currently going through OAuth connect/disconnect. */
  const [mcpConnecting, setMcpConnecting] = useState<string | null>(null);
  /** Post-OAuth-callback banner ("signed in" / error) — read once on mount. */
  const [mcpAuthNotice, setMcpAuthNotice] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    const server = params.get('mcpAuth');
    if (!server) return null;
    const err = params.get('mcpAuthError');
    return err ? `Sign-in for "${server}" failed: ${err}` : `Signed in to "${server}".`;
  });
  const [mcpConfirmName, setMcpConfirmName] = useState<string | null>(null);

  const handleSaveModel = async () => {
    if (!modelDraft) return;
    setModelSaving(true);
    setModelError(null);
    try {
      const info = await updateModel(modelDraft);
      setSettingsInfo(info);
      setModelDraft(info.model);
    } catch (err: unknown) {
      setModelError(toMessage(err, 'Failed to update model'));
    } finally {
      setModelSaving(false);
    }
  };

  const handleSaveRoot = async () => {
    if (!rootDraft.trim()) return;
    setRootSaving(true);
    setRootError(null);
    setRootSaved(false);
    try {
      const info = await updateSettings({ notebooksRoot: rootDraft.trim() });
      setSettingsInfo(info);
      setRootDraft(info.notebooksRoot);
      setRootSaved(true);
    } catch (err: unknown) {
      setRootError(toMessage(err, 'Failed to update the notebooks root'));
    } finally {
      setRootSaving(false);
    }
  };

  const refresh = () => {
    setLoading(true);
    setError(null);
    getBundles()
      .then((list) => setBundles(list))
      .catch((err: unknown) => setError(toMessage(err, 'Failed to load bundles')))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    let active = true;
    getBundles()
      .then((list) => {
        if (active) {
          setBundles(list);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (active) setError(toMessage(err, 'Failed to load bundles'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    getSettings()
      .then((info) => {
        if (active) {
          setSettingsInfo(info);
          setModelDraft(info.model);
          setRootDraft(info.notebooksRoot);
          setModelError(info.models === null ? 'Could not load the model list from the API.' : null);
        }
      })
      .catch((err: unknown) => {
        if (active) setModelError(toMessage(err, 'Failed to load settings'));
      });
    getMcps()
      .then((info) => {
        if (active) {
          setMcpServers(info.servers);
          setWorkspaceUsers(info.workspaceUsers);
        }
      })
      .catch(() => {
        // Non-fatal — the MCP editor shows a hint when the list is empty.
      });
    return () => {
      active = false;
    };
  }, []);

  // Landing back from an MCP OAuth provider (Settings → Connect): strip the
  // callback params from the URL and refresh — the server-side state changed
  // while we were away. (The banner text is derived in the state initializer.)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.get('mcpAuth')) return;
    params.delete('mcpAuth');
    params.delete('mcpAuthError');
    const rest = params.toString();
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${rest ? `?${rest}` : ''}`,
    );
    getMcps()
      .then((info) => {
        setMcpServers(info.servers);
        setWorkspaceUsers(info.workspaceUsers);
      })
      .catch(() => {});
  }, []);

  // Readonly users must not reach this page.
  if (user.role !== 'full') {
    return <Navigate to="/" replace />;
  }

  const update = (key: keyof AddFormState, value: string) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const openMcpForm = (target: 'new' | McpServerInfo) => {
    setMcpConfirmName(null);
    setMcpFormError(null);
    setMcpEditing(target === 'new' ? 'new' : target.name);
    setMcpForm(
      target === 'new'
        ? EMPTY_MCP_FORM
        : {
            name: target.config.name,
            command: target.config.command ?? '',
            argsText: (target.config.args ?? []).join('\n'),
            envText: Object.entries(target.config.env ?? {})
              .map(([k, v]) => `${k}=${v}`)
              .join('\n'),
            url: target.config.url ?? '',
            scopesText: (target.config.scopes ?? []).join(' '),
            toolPrefix: target.config.toolPrefix ?? '',
            allowToolsText: (target.config.allowTools ?? []).join(', '),
            perUser: target.config.perUser === true,
          },
    );
  };

  const buildMcpConfig = (): McpServerConfig => {
    const url = mcpForm.url.trim();
    const cfg: McpServerConfig = url
      ? { name: mcpForm.name.trim(), url }
      : {
          name: mcpForm.name.trim(),
          command: mcpForm.command.trim(),
          args: mcpForm.argsText
            .split('\n')
            .map((a) => a.trim())
            .filter(Boolean),
        };
    const env = parseEnvText(mcpForm.envText);
    if (env && !url) cfg.env = env;
    const scopes = mcpForm.scopesText
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (scopes.length > 0 && url) cfg.scopes = scopes;
    const allowTools = parseListText(mcpForm.allowToolsText);
    if (allowTools) cfg.allowTools = allowTools;
    if (mcpForm.toolPrefix.trim()) cfg.toolPrefix = mcpForm.toolPrefix.trim();
    if (mcpForm.perUser && !url) cfg.perUser = true;
    return cfg;
  };

  const handleSaveMcpServer = async () => {
    if (!mcpForm.name.trim() || (!mcpForm.command.trim() && !mcpForm.url.trim())) {
      setMcpFormError('Name and a command (or a URL) are required.');
      return;
    }
    setMcpSaving(true);
    setMcpFormError(null);
    try {
      const config = buildMcpConfig();
      const info =
        mcpEditing !== null && mcpEditing !== 'new'
          ? await updateMcpServer(mcpEditing, config)
          : await addMcpServer(config);
      setMcpServers(info.servers);
      setMcpEditing(null);
      setMcpForm(EMPTY_MCP_FORM);
    } catch (err: unknown) {
      setMcpFormError(toMessage(err, 'Failed to save the MCP server'));
    } finally {
      setMcpSaving(false);
    }
  };

  const handleRemoveMcpServer = async (name: string) => {
    try {
      const info = await removeMcpServer(name);
      setMcpServers(info.servers);
      setMcpConfirmName(null);
      if (mcpEditing === name) {
        setMcpEditing(null);
        setMcpForm(EMPTY_MCP_FORM);
      }
    } catch (err: unknown) {
      setMcpFormError(toMessage(err, 'Failed to remove the MCP server'));
      setMcpConfirmName(null);
    }
  };

  const handleRestartMcpServer = async (name: string) => {
    setMcpRestarting(name);
    try {
      const info = await restartMcpServer(name);
      setMcpServers(info.servers);
    } catch (err: unknown) {
      setMcpFormError(toMessage(err, 'Failed to restart the MCP server'));
    } finally {
      setMcpRestarting(null);
    }
  };

  /** OAuth sign-in for a remote server: fetch the provider URL and go there.
   *  The provider redirects back to /settings?mcpAuth=<name> when done. */
  const handleConnectMcpServer = async (name: string) => {
    setMcpConnecting(name);
    setMcpFormError(null);
    try {
      const { authUrl } = await authorizeMcpServer(name);
      window.location.assign(authUrl);
    } catch (err: unknown) {
      setMcpFormError(toMessage(err, `Failed to start sign-in for ${name}`));
      setMcpConnecting(null);
    }
  };

  const handleDisconnectMcpServer = async (name: string) => {
    setMcpConnecting(name);
    try {
      const info = await disconnectMcpServer(name);
      setMcpServers(info.servers);
    } catch (err: unknown) {
      setMcpFormError(toMessage(err, `Failed to disconnect ${name}`));
    } finally {
      setMcpConnecting(null);
    }
  };

  const updateMcpField = (key: keyof McpFormState, value: string | boolean) => {
    setMcpForm((prev) => ({ ...prev, [key]: value }));
  };

  /** Add/Edit form body (rendered inline for a new server or under its entry). */
  const isRemoteMcp = mcpForm.url.trim() !== '';
  const mcpServerForm = (
    <>
      <div className="form-row">
        <label className="form-field">
          <span className="form-label">Name</span>
          <input
            className="form-input"
            type="text"
            value={mcpForm.name}
            onChange={(e) => updateMcpField('name', e.target.value)}
            placeholder="my-server"
            spellCheck={false}
            autoComplete="off"
            disabled={mcpEditing !== 'new'}
          />
        </label>
        <label className="form-field">
          <span className="form-label">Command{isRemoteMcp ? ' (unused — URL set)' : ''}</span>
          <input
            className="form-input"
            type="text"
            value={mcpForm.command}
            onChange={(e) => updateMcpField('command', e.target.value)}
            placeholder="npx"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
      </div>
      <label className="form-field">
        <span className="form-label">Remote MCP URL (alternative to a command)</span>
        <input
          className="form-input"
          type="text"
          value={mcpForm.url}
          onChange={(e) => updateMcpField('url', e.target.value)}
          placeholder="https://api.ibkr.com/v1/api/mcp-public"
          spellCheck={false}
          autoComplete="off"
        />
      </label>
      {isRemoteMcp ? (
        <label className="form-field">
          <span className="form-label">OAuth scopes (space- or comma-separated)</span>
          <input
            className="form-input"
            type="text"
            value={mcpForm.scopesText}
            onChange={(e) => updateMcpField('scopesText', e.target.value)}
            placeholder="mcp.read mcp.write"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
      ) : (
        <>
          <label className="form-field">
            <span className="form-label">Arguments (one per line)</span>
            <textarea
              className="form-textarea"
              value={mcpForm.argsText}
              onChange={(e) => updateMcpField('argsText', e.target.value)}
              placeholder={'-y\n@alanxchen/google-workspace-mcp'}
              rows={2}
              spellCheck={false}
            />
          </label>
          <label className="form-field">
            <span className="form-label">Environment variables (KEY=VALUE, one per line)</span>
            <textarea
              className="form-textarea"
              value={mcpForm.envText}
              onChange={(e) => updateMcpField('envText', e.target.value)}
              placeholder={'API_TOKEN=secret'}
              rows={2}
              spellCheck={false}
            />
          </label>
          <label className="mcp-check">
            <input
              type="checkbox"
              checked={mcpForm.perUser}
              onChange={(e) => updateMcpField('perUser', e.target.checked)}
            />
            <span>
              One instance per logged-in user (token isolation via $HOME)
              {mcpForm.name.trim() !== 'google-workspace' ? (
                <em className="mcp-check-meta">
                  {' '}
                  — only works for a server named "google-workspace"
                </em>
              ) : null}
            </span>
          </label>
        </>
      )}
      <div className="form-row">
        <label className="form-field">
          <span className="form-label">Tool prefix (optional)</span>
          <input
            className="form-input"
            type="text"
            value={mcpForm.toolPrefix}
            onChange={(e) => updateMcpField('toolPrefix', e.target.value)}
            placeholder="gw"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <label className="form-field">
          <span className="form-label">Allowed tools (optional, comma-separated)</span>
          <input
            className="form-input"
            type="text"
            value={mcpForm.allowToolsText}
            onChange={(e) => updateMcpField('allowToolsText', e.target.value)}
            placeholder="leave empty to expose every discovered tool"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
      </div>
      <span className="settings-section-hint">
        {isRemoteMcp
          ? 'Remote (HTTP) MCP server — the chat tools come from the provider. Connect once via OAuth; tokens are stored locally and refreshed automatically.'
          : 'The server is started as a child process (stdio). If it fails to start it is still saved — the error shows next to it and you can fix the config and save again.'}
      </span>
      {mcpFormError && mcpEditing !== null && (
        <div className="error-banner error-banner-sm">{mcpFormError}</div>
      )}
      {mcpEditing === 'new' && (
        <div className="form-actions">
          <button className="btn btn-ghost" onClick={() => setMcpEditing(null)} disabled={mcpSaving}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            onClick={handleSaveMcpServer}
            disabled={mcpSaving}
          >
            {mcpSaving ? 'Adding…' : 'Add server'}
          </button>
        </div>
      )}
    </>
  );

  const handleAdd = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const path = form.path.trim();
    const name = form.name.trim();
    if (!path || !name) {
      setFormError('Directory path and display name are required.');
      return;
    }
    setSubmitting(true);
    setFormError(null);
    try {
      await addBundle({
        path,
        name,
        icon: form.icon.trim() || undefined,
        description: form.description.trim() || undefined,
      });
      setForm(EMPTY_FORM);
      refresh();
    } catch (err: unknown) {
      setFormError(toMessage(err, 'Failed to add bundle'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemove = async (id: string) => {
    try {
      await removeBundle(id);
      setConfirmId(null);
      refresh();
    } catch (err: unknown) {
      setError(toMessage(err, 'Failed to remove bundle'));
      setConfirmId(null);
    }
  };

  const openAccessEditor = (b: BundleConfig) => {
    setDetailsEditId(null);
    setMcpsEditId(null);
    setDigestEditId(null);
    setAccessEditId(b.id);
    setAccessDraft((b.allowedUsers ?? []).join(', '));
    setAccessError(null);
  };

  const openDetailsEditor = (b: BundleConfig) => {
    setAccessEditId(null);
    setMcpsEditId(null);
    setDigestEditId(null);
    setConfirmId(null);
    setDetailsEditId(b.id);
    setDetailsDraft({ name: b.name, icon: b.icon ?? '', description: b.description ?? '' });
    setDetailsError(null);
  };

  const openMcpsEditor = (b: BundleConfig) => {
    setAccessEditId(null);
    setDetailsEditId(null);
    setDigestEditId(null);
    setConfirmId(null);
    setMcpsEditId(b.id);
    // `undefined` mcps = all servers (the default for legacy bundles).
    setMcpsDraft(new Set(b.mcps ?? mcpServers.map((s) => s.name)));
    setMcpsError(null);
  };

  const openDigestEditor = (b: BundleConfig) => {
    setAccessEditId(null);
    setDetailsEditId(null);
    setMcpsEditId(null);
    setConfirmId(null);
    setDigestEditId(b.id);
    setThinkingDraft(b.thinking === 'on' ? 'on' : 'off');
    setDigestDraft({
      enabled: b.digest?.enabled !== false,
      intervalDays: b.digest?.intervalDays ?? 1,
      startFrom: b.digest?.startFrom ?? '',
      cleanup: b.digest?.cleanup === true,
      research: b.digest?.research === true,
      googleUser: b.digest?.googleUser ?? '',
    });
    setDigestError(null);
  };

  const handleSaveDigest = async (id: string) => {
    setDigestSaving(true);
    setDigestError(null);
    try {
      await updateBundle(id, {
        thinking: thinkingDraft,
        digest: {
          enabled: digestDraft.enabled !== false,
          intervalDays: digestDraft.intervalDays ?? 1,
          ...(digestDraft.startFrom ? { startFrom: digestDraft.startFrom } : {}),
          cleanup: digestDraft.cleanup === true,
          research: digestDraft.research === true,
          ...(digestDraft.googleUser ? { googleUser: digestDraft.googleUser } : {}),
        },
      });
      setDigestEditId(null);
      refresh();
    } catch (err: unknown) {
      setDigestError(toMessage(err, 'Failed to update digest settings'));
    } finally {
      setDigestSaving(false);
    }
  };

  const handleSaveMcps = async (id: string) => {
    setMcpsSaving(true);
    setMcpsError(null);
    try {
      await updateBundle(id, { mcps: [...mcpsDraft].sort() });
      setMcpsEditId(null);
      refresh();
    } catch (err: unknown) {
      setMcpsError(toMessage(err, 'Failed to update MCP tools'));
    } finally {
      setMcpsSaving(false);
    }
  };

  const handleSaveDetails = async (id: string) => {
    const name = detailsDraft.name.trim();
    if (!name) {
      setDetailsError('Display name is required.');
      return;
    }
    setDetailsSaving(true);
    setDetailsError(null);
    try {
      await updateBundle(id, {
        name,
        icon: detailsDraft.icon.trim(),
        description: detailsDraft.description.trim(),
      });
      setDetailsEditId(null);
      refresh();
    } catch (err: unknown) {
      setDetailsError(toMessage(err, 'Failed to update bundle'));
    } finally {
      setDetailsSaving(false);
    }
  };

  const handleSaveAccess = async (id: string) => {
    const allowedUsers = [
      ...new Set(
        accessDraft
          .split(/[\s,;]+/)
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean),
      ),
    ];
    setAccessSaving(true);
    setAccessError(null);
    try {
      await updateBundle(id, { allowedUsers });
      setAccessEditId(null);
      refresh();
    } catch (err: unknown) {
      setAccessError(toMessage(err, 'Failed to update access'));
    } finally {
      setAccessSaving(false);
    }
  };

  return (
    <div className="page page-scroll">
      <div className="page-header">
        <h1>Settings</h1>
        <p>Manage the knowledge bundles available in Notebook.</p>
      </div>

      {error && <div className="error-banner">{error}</div>}

      <section className="settings-section">
        <h2 className="settings-section-title">AI model</h2>
        <p className="settings-section-hint">
          The model used for every LLM feature across all bundles — chats, digests, uploads. The list
          comes straight from the API; changes apply to new requests immediately. 📷 marks models
          that accept images — image and PDF uploads are then embedded directly in the chat as
          images (no OCR step), and the model decides whether it wants text via the extract_text
          tool. Models without 📷 fall back to local OCR at upload time.
        </p>
        <div className="form-row">
          <label className="form-field">
            <span className="form-label">Model</span>
            <select
              className="form-input"
              value={modelDraft}
              onChange={(e) => setModelDraft(e.target.value)}
              disabled={modelSaving || !settingsInfo || settingsInfo.models === null}
            >
              {settingsInfo?.models === null ? (
                <option value={settingsInfo.model}>{settingsInfo.model}</option>
              ) : (
                // Union so a deprecated saved model still shows as selected.
                [...new Set([settingsInfo?.model, ...(settingsInfo?.models ?? [])] as string[])]
                  .filter(Boolean)
                  .map((m) => (
                    <option key={m} value={m}>
                      {m}
                      {settingsInfo?.visionModels?.includes(m) ? ' 📷' : ''}
                      {m === settingsInfo?.defaultModel ? ' (default)' : ''}
                    </option>
                  ))
              )}
            </select>
          </label>
          <div className="form-actions model-actions">
            <button
              className="btn btn-primary"
              onClick={handleSaveModel}
              disabled={modelSaving || !modelDraft || modelDraft === settingsInfo?.model || settingsInfo?.models === null}
            >
              {modelSaving ? 'Saving…' : 'Save model'}
            </button>
          </div>
        </div>
        {modelError && <div className="error-banner error-banner-sm">{modelError}</div>}
      </section>

      <section className="settings-section">
        <h2 className="settings-section-title">Notebooks root</h2>
        <p className="settings-section-hint">
          The directory all notebooks live in — new bundles can only be registered inside it (a
          relative path in "Add bundle" below is resolved against this root). Changing it does not
          move any files: existing notebooks that end up outside the new root keep working but can
          no longer be re-registered after removal.
        </p>
        <div className="form-row">
          <label className="form-field">
            <span className="form-label">Root directory</span>
            <input
              className="form-input"
              type="text"
              value={rootDraft}
              onChange={(e) => {
                setRootDraft(e.target.value);
                setRootSaved(false);
              }}
              placeholder="/home/me/Notebooks"
              spellCheck={false}
              autoComplete="off"
            />
          </label>
          <div className="form-actions model-actions">
            <button
              className="btn btn-primary"
              onClick={handleSaveRoot}
              disabled={rootSaving || !rootDraft.trim() || rootDraft === settingsInfo?.notebooksRoot}
            >
              {rootSaving ? 'Saving…' : 'Save root'}
            </button>
          </div>
        </div>
        {rootSaved && !rootError && (
          <div className="error-banner error-banner-sm" role="status">
            Notebooks root saved{rootDraft ? `: ${rootDraft}` : ''}.
          </div>
        )}
        {(settingsInfo?.outsideBundles?.length ?? 0) > 0 && (
          <div className="error-banner error-banner-sm">
            Outside this root:{' '}
            {settingsInfo!.outsideBundles!.map((b) => b.name || b.id).join(', ')} — move
            {settingsInfo!.outsideBundles!.length === 1 ? ' it' : ' them'} into{' '}
            {settingsInfo!.notebooksRoot} (and update its registration) to allow re-registering.
          </div>
        )}
        {rootError && <div className="error-banner error-banner-sm">{rootError}</div>}
      </section>

      <section className="settings-section">
        <h2 className="settings-section-title">MCP servers</h2>
        <p className="settings-section-hint">
          MCP (Model Context Protocol) servers extend the chat assistant with external
          tools — local commands run on the Notebook host (stdio), or remote
          OAuth-protected endpoints. Only add servers you trust. Enabled per bundle
          under its "Tools…" button.
        </p>

        {mcpAuthNotice && (
          <div className="error-banner error-banner-sm" role="status">
            {mcpAuthNotice}
            <button
              className="btn btn-ghost btn-sm"
              style={{ marginLeft: '0.5rem' }}
              onClick={() => setMcpAuthNotice(null)}
            >
              Dismiss
            </button>
          </div>
        )}

        {mcpServers.length > 0 && (
          <ul className="bundle-list">
            {mcpServers.map((s) => (
              <li key={s.name} className="bundle-list-item-wrap">
                <div className="bundle-list-item">
                  <span className="bundle-list-icon" aria-hidden="true">
                    🔌
                  </span>
                  <div className="bundle-list-info">
                    <span className="bundle-list-name">
                      {s.name}
                      {s.config.perUser ? ' · per-user' : ''}
                      {s.config.url ? ' · remote' : ''}
                    </span>
                    <span className="bundle-list-path">
                      {s.config.url
                        ? s.config.url
                        : `${s.config.command ?? ''}${
                            (s.config.args ?? []).length > 0
                              ? ` ${(s.config.args ?? []).join(' ')}`
                              : ''
                          }`}
                    </span>
                    <span className="bundle-list-access">
                      {s.running
                        ? `Running · ${s.toolCount} tool${s.toolCount === 1 ? '' : 's'} exposed`
                        : 'Not running'}
                      {s.config.toolPrefix ? ` · tools prefixed ${s.config.toolPrefix}_` : ''}
                      {s.config.allowTools
                        ? ` · ${s.config.allowTools.length} tool${s.config.allowTools.length === 1 ? '' : 's'} allow-listed`
                        : ' · all discovered tools'}
                      {s.config.scopes ? ` · scopes: ${s.config.scopes.join(' ')}` : ''}
                    </span>
                    {s.authRequired && (
                      <span className="bundle-list-access error-banner error-banner-sm">
                        Sign-in required — the tools appear after connecting.
                      </span>
                    )}
                    {s.error && (
                      <span className="bundle-list-access error-banner error-banner-sm">
                        {s.error}
                      </span>
                    )}
                  </div>
                  {mcpConfirmName === s.name ? (
                    <div className="bundle-list-actions">
                      <span className="confirm-text">Remove server?</span>
                      <button
                        className="btn btn-danger btn-sm"
                        onClick={() => handleRemoveMcpServer(s.name)}
                      >
                        Confirm
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => setMcpConfirmName(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : mcpEditing === s.name ? (
                    <div className="bundle-list-actions">
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => setMcpEditing(null)}
                        disabled={mcpSaving}
                      >
                        Cancel
                      </button>
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={handleSaveMcpServer}
                        disabled={mcpSaving}
                      >
                        {mcpSaving ? 'Saving…' : 'Save server'}
                      </button>
                    </div>
                  ) : (
                    <div className="bundle-list-actions">
                      {s.config.url && (
                        <button
                          className="btn btn-ghost btn-sm"
                          onClick={() => handleConnectMcpServer(s.name)}
                          disabled={mcpConnecting === s.name}
                        >
                          {mcpConnecting === s.name
                            ? 'Connecting…'
                            : s.authRequired
                              ? 'Connect…'
                              : 'Reconnect…'}
                        </button>
                      )}
                      {s.config.url && !s.authRequired && (
                        <button
                          className="btn btn-danger-ghost btn-sm"
                          onClick={() => handleDisconnectMcpServer(s.name)}
                          disabled={mcpConnecting === s.name}
                        >
                          Disconnect
                        </button>
                      )}
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => openMcpForm(s)}
                      >
                        Edit…
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => handleRestartMcpServer(s.name)}
                        disabled={mcpRestarting === s.name}
                      >
                        {mcpRestarting === s.name ? 'Restarting…' : 'Restart'}
                      </button>
                      <button
                        className="btn btn-danger-ghost btn-sm"
                        onClick={() => setMcpConfirmName(s.name)}
                      >
                        Remove
                      </button>
                    </div>
                  )}
                </div>
                {mcpEditing === s.name && (
                  <div className="bundle-access-editor">{mcpServerForm}</div>
                )}
              </li>
            ))}
          </ul>
        )}

        {mcpEditing === 'new' ? (
          <div className="bundle-access-editor">{mcpServerForm}</div>
        ) : (
          <div className="form-actions">
            <button className="btn btn-primary" onClick={() => openMcpForm('new')}>
              Add MCP server…
            </button>
          </div>
        )}
        {mcpFormError && mcpEditing === null && (
          <div className="error-banner error-banner-sm">{mcpFormError}</div>
        )}
      </section>

      <section className="settings-section">
        <h2 className="settings-section-title">Add bundle</h2>
        <p className="settings-section-hint">
          Register an existing directory of markdown files inside the notebooks root
          {settingsInfo?.notebooksRoot ? ` (${settingsInfo.notebooksRoot})` : ''} — a relative path
          is resolved against it. Files on disk are never deleted when a bundle is removed.
        </p>

        <form className="settings-form" onSubmit={handleAdd}>
          <div className="form-row">
            <label className="form-field">
              <span className="form-label">Directory path</span>
              <input
                className="form-input"
                type="text"
                value={form.path}
                onChange={(e) => update('path', e.target.value)}
                placeholder={settingsInfo?.notebooksRoot ?? '/home/me/Notebooks/my-project'}
                spellCheck={false}
                autoComplete="off"
              />
            </label>
            <label className="form-field form-field-narrow">
              <span className="form-label">Icon</span>
              <input
                className="form-input"
                type="text"
                value={form.icon}
                onChange={(e) => update('icon', e.target.value)}
                placeholder="📚"
                maxLength={4}
              />
            </label>
          </div>
          <label className="form-field">
            <span className="form-label">Display name</span>
            <input
              className="form-input"
              type="text"
              value={form.name}
              onChange={(e) => update('name', e.target.value)}
              placeholder="My Project"
            />
          </label>
          <label className="form-field">
            <span className="form-label">Description</span>
            <textarea
              className="form-textarea"
              value={form.description}
              onChange={(e) => update('description', e.target.value)}
              placeholder="A short summary of what this bundle contains."
              rows={3}
            />
          </label>
          {formError && <div className="error-banner error-banner-sm">{formError}</div>}
          <div className="form-actions">
            <button className="btn btn-primary" type="submit" disabled={submitting}>
              {submitting ? 'Adding…' : 'Add bundle'}
            </button>
          </div>
        </form>
      </section>

      <section className="settings-section">
        <h2 className="settings-section-title">Registered bundles</h2>
        {loading ? (
          <div className="centered-spinner">
            <div className="spinner spinner-sm" />
          </div>
        ) : bundles.length === 0 ? (
          <p className="settings-section-hint">No bundles registered yet.</p>
        ) : (
          <ul className="bundle-list">
            {bundles.map((b) => (
              <li key={b.id} className="bundle-list-item-wrap">
                <div className="bundle-list-item">
                  <span className="bundle-list-icon" aria-hidden="true">
                    {b.icon || '📚'}
                  </span>
                  <div className="bundle-list-info">
                    <span className="bundle-list-name">{b.name}</span>
                    <span className="bundle-list-path">{b.path}</span>
                    <span className="bundle-list-access">
                      {(b.allowedUsers?.length ?? 0) === 0
                        ? 'Readonly access: none'
                        : `Readonly access: ${b.allowedUsers!.join(', ')}`}
                    </span>
                    <span className="bundle-list-access">
                      MCP tools:{' '}
                      {b.mcps === undefined
                        ? 'all servers'
                        : b.mcps.length === 0
                          ? 'none'
                          : b.mcps.join(', ')}
                    </span>
                    <span className="bundle-list-access">
                      Digest: {b.digest?.enabled === false ? 'off' : 'on'}
                      {b.digest?.enabled !== false && (b.digest?.intervalDays ?? 1) > 1
                        ? ` · every ${b.digest?.intervalDays} days`
                        : ''}
                      {b.digest?.enabled !== false && b.digest?.startFrom
                        ? ` · from ${b.digest.startFrom}`
                        : ''}
                      {b.digest?.cleanup ? ' · OKF cleanup: on' : ''}
                      {b.digest?.research ? ' · research: on' : ''}
                      {b.digest?.googleUser ? ` · Google: ${b.digest.googleUser}` : ''}
                      {` · Thinking: ${b.thinking === 'on' ? 'on' : 'off'}`}
                    </span>
                  </div>
                  {confirmId === b.id ? (
                    <div className="bundle-list-actions">
                      <span className="confirm-text">Remove from Notebook?</span>
                      <button
                        className="btn btn-danger btn-sm"
                        onClick={() => handleRemove(b.id)}
                      >
                        Confirm
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => setConfirmId(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : accessEditId === b.id ? (
                    <div className="bundle-list-actions">
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => setAccessEditId(null)}
                        disabled={accessSaving}
                      >
                        Cancel
                      </button>
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={() => handleSaveAccess(b.id)}
                        disabled={accessSaving}
                      >
                        {accessSaving ? 'Saving…' : 'Save access'}
                      </button>
                    </div>
                  ) : detailsEditId === b.id ? (
                    <div className="bundle-list-actions">
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => setDetailsEditId(null)}
                        disabled={detailsSaving}
                      >
                        Cancel
                      </button>
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={() => handleSaveDetails(b.id)}
                        disabled={detailsSaving}
                      >
                        {detailsSaving ? 'Saving…' : 'Save details'}
                      </button>
                    </div>
                  ) : mcpsEditId === b.id ? (
                    <div className="bundle-list-actions">
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => setMcpsEditId(null)}
                        disabled={mcpsSaving}
                      >
                        Cancel
                      </button>
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={() => handleSaveMcps(b.id)}
                        disabled={mcpsSaving}
                      >
                        {mcpsSaving ? 'Saving…' : 'Save tools'}
                      </button>
                    </div>
                  ) : digestEditId === b.id ? (
                    <div className="bundle-list-actions">
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => setDigestEditId(null)}
                        disabled={digestSaving}
                      >
                        Cancel
                      </button>
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={() => handleSaveDigest(b.id)}
                        disabled={digestSaving}
                      >
                        {digestSaving ? 'Saving…' : 'Save digest'}
                      </button>
                    </div>
                  ) : (
                    <div className="bundle-list-actions">
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => openDetailsEditor(b)}
                      >
                        Details…
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => openAccessEditor(b)}
                      >
                        Access…
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => openMcpsEditor(b)}
                        disabled={mcpServers.length === 0}
                        title={
                          mcpServers.length === 0
                            ? 'No MCP servers configured — add one in "MCP servers" above'
                            : undefined
                        }
                      >
                        Tools…
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => openDigestEditor(b)}
                      >
                        Chat/Digest…
                      </button>
                      <button
                        className="btn btn-danger-ghost btn-sm"
                        onClick={() => setConfirmId(b.id)}
                      >
                        Remove
                      </button>
                    </div>
                  )}
                </div>
                {accessEditId === b.id && (
                  <div className="bundle-access-editor">
                    <span className="form-label">
                      Readonly users who can see this bundle (emails, comma- or space-separated)
                    </span>
                    <textarea
                      className="form-textarea"
                      value={accessDraft}
                      onChange={(e) => setAccessDraft(e.target.value)}
                      placeholder="user@example.com"
                      rows={2}
                      spellCheck={false}
                    />
                    <span className="settings-section-hint">
                      Users with the full role always see every bundle. Leave empty to hide this
                      bundle from all readonly users. Invalid emails are dropped on save.
                    </span>
                    {accessError && <div className="error-banner error-banner-sm">{accessError}</div>}
                  </div>
                )}
                {detailsEditId === b.id && (
                  <div className="bundle-access-editor">
                    <div className="form-row">
                      <label className="form-field">
                        <span className="form-label">Display name</span>
                        <input
                          className="form-input"
                          type="text"
                          value={detailsDraft.name}
                          onChange={(e) =>
                            setDetailsDraft((prev) => ({ ...prev, name: e.target.value }))
                          }
                        />
                      </label>
                      <label className="form-field form-field-narrow">
                        <span className="form-label">Icon</span>
                        <input
                          className="form-input"
                          type="text"
                          value={detailsDraft.icon}
                          onChange={(e) =>
                            setDetailsDraft((prev) => ({ ...prev, icon: e.target.value }))
                          }
                          placeholder="📚"
                          maxLength={4}
                        />
                      </label>
                    </div>
                    <label className="form-field">
                      <span className="form-label">Description</span>
                      <textarea
                        className="form-textarea"
                        value={detailsDraft.description}
                        onChange={(e) =>
                          setDetailsDraft((prev) => ({ ...prev, description: e.target.value }))
                        }
                        placeholder="A short summary of what this bundle contains."
                        rows={3}
                      />
                    </label>
                    <span className="settings-section-hint">
                      The directory path cannot be changed after registration. Removing and
                      re-adding the bundle is the way to repoint it.
                    </span>
                    {detailsError && (
                      <div className="error-banner error-banner-sm">{detailsError}</div>
                    )}
                  </div>
                )}
                {mcpsEditId === b.id && (
                  <div className="bundle-access-editor">
                    <span className="form-label">MCP tool servers enabled for this bundle</span>
                    {mcpServers.length === 0 ? (
                      <span className="settings-section-hint">
                        No MCP servers are configured — add one in "MCP servers" above.
                      </span>
                    ) : (
                      <div className="mcp-check-list">
                        {mcpServers.map((s) => (
                          <label key={s.name} className="mcp-check">
                            <input
                              type="checkbox"
                              checked={mcpsDraft.has(s.name)}
                              onChange={(e) =>
                                setMcpsDraft((prev) => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(s.name);
                                  else next.delete(s.name);
                                  return next;
                                })
                              }
                            />
                            <span>
                              {s.name}
                              <em className="mcp-check-meta">
                                {' '}
                                · {s.toolCount} tool{s.toolCount === 1 ? '' : 's'}
                                {!s.running ? ' · not running' : ''}
                              </em>
                            </span>
                          </label>
                        ))}
                      </div>
                    )}
                    <span className="settings-section-hint">
                      Enabled servers expose their tools to the chat assistant inside this notebook
                      (web_search and file tools are always available). Uncheck everything to
                      disable MCP tools entirely. Changes apply to the next chat request.
                    </span>
                    {mcpsError && <div className="error-banner error-banner-sm">{mcpsError}</div>}
                  </div>
                )}
                {digestEditId === b.id && (
                  <div className="bundle-access-editor">
                    <span className="form-label">Chat &amp; daily digest</span>
                    <label className="mcp-check">
                      <input
                        type="checkbox"
                        checked={thinkingDraft === 'on'}
                        onChange={(e) =>
                          setThinkingDraft(e.target.checked ? 'on' : 'off')
                        }
                      />
                      <span>
                        Extended thinking (chain-of-thought)
                        <em className="mcp-check-meta">
                          {' '}
                          — off by default; enable for bundles needing deep
                          multistep reasoning (≈10× faster and far cheaper off)
                        </em>
                      </span>
                    </label>
                    <span className="form-label">Daily digest</span>
                    <label className="mcp-check">
                      <input
                        type="checkbox"
                        checked={digestDraft.enabled !== false}
                        onChange={(e) =>
                          setDigestDraft((prev) => ({ ...prev, enabled: e.target.checked }))
                        }
                      />
                      <span>Run the digest for this bundle</span>
                    </label>
                    <label className="form-field">
                      <span className="form-label">Frequency</span>
                      <select
                        className="form-input"
                        value={digestDraft.intervalDays ?? 1}
                        onChange={(e) =>
                          setDigestDraft((prev) => ({ ...prev, intervalDays: Number(e.target.value) }))
                        }
                        disabled={digestSaving || digestDraft.enabled === false}
                      >
                        {digestIntervalOptions(digestDraft.intervalDays ?? 1).map((d) => (
                          <option key={d} value={d}>
                            {digestIntervalLabel(d)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="form-field">
                      <span className="form-label">Starting from</span>
                      <input
                        type="date"
                        className="form-input"
                        value={digestDraft.startFrom ?? ''}
                        onChange={(e) =>
                          setDigestDraft((prev) => ({ ...prev, startFrom: e.target.value }))
                        }
                        disabled={digestSaving || digestDraft.enabled === false}
                      />
                      <span className="settings-section-hint">
                        Optional. Pins which day the cycle falls on: the digest runs on this
                        date and every N days after it (pick a Monday for &ldquo;every 7
                        days&rdquo; = every Monday). Nothing runs before this date; a missed day
                        is caught up at the next morning without shifting the day. Empty =
                        counted from the previous run.
                      </span>
                    </label>
                    <label className="mcp-check">
                      <input
                        type="checkbox"
                        checked={digestDraft.cleanup === true}
                        onChange={(e) =>
                          setDigestDraft((prev) => ({ ...prev, cleanup: e.target.checked }))
                        }
                      />
                      <span>Run an OKF cleanup pass first (LLM edits and commits)</span>
                    </label>
                    <label className="mcp-check">
                      <input
                        type="checkbox"
                        checked={digestDraft.research === true}
                        onChange={(e) =>
                          setDigestDraft((prev) => ({ ...prev, research: e.target.checked }))
                        }
                      />
                      <span>
                        Verify facts online and update files first
                        <em className="mcp-check-meta">
                          {' '}
                          — LLM checks the notes against the web and commits corrections
                        </em>
                      </span>
                    </label>
                    <label className="form-field">
                      <span className="form-label">Google account for the digest</span>
                      <select
                        className="form-input"
                        value={digestDraft.googleUser ?? ''}
                        onChange={(e) =>
                          setDigestDraft((prev) => ({ ...prev, googleUser: e.target.value }))
                        }
                        disabled={digestSaving}
                      >
                        <option value="">None — bundle files and web search only</option>
                        {(digestDraft.googleUser && !workspaceUsers.includes(digestDraft.googleUser)
                          ? [digestDraft.googleUser, ...workspaceUsers]
                          : workspaceUsers
                        ).map((u) => (
                          <option key={u} value={u}>
                            {u}
                            {!workspaceUsers.includes(u) ? ' (not connected — log in once)' : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                    <span className="settings-section-hint">
                      The digest runs every morning and emails anything needing attention
                      within 24 hours — or, with a multi-day frequency, everything in the
                      next N days. A missed day (server down) is caught up at the next run;
                      a manual <code>--run-digest</code> counts as a run and restarts the
                      count. The optional cleanup pass runs first: the LLM
                      organizes, deduplicates, and validates the .md files against the
                      bundle's OKF.md spec and commits the changes (as "Notebook
                      Maintenance") before the digest review. The optional research pass
                      runs next: the LLM verifies the notes' factual claims against the
                      live web (web search + page reads), updates anything stale or
                      wrong, and commits — so the digest always works from current
                      information. Both passes
                      snapshot uncommitted work in their own commit before starting, so
                      nothing can be lost — reset to that restore point to undo
                      everything a pass did. Selecting a Google account lets the digest
                      read that account calendar and mail too. Each user must log in once
                      with Google so their tokens are captured; in chat, Google tools
                      always follow the logged-in user.
                    </span>
                    {digestError && (
                      <div className="error-banner error-banner-sm">{digestError}</div>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
