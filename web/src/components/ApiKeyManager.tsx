import { useEffect, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  API_KEY_SCOPE_BIND_ONLY,
  buildDaemonBindCommands,
  normalizeApiKeyScope,
  type ApiKeyScope,
  type DaemonBindCommands,
} from '@shared/api-key-bind.js';
import { apiFetch, getApiBaseUrl } from '../api.js';

export const API_KEYS_PAGE_SIZE = 6;

export type ApiKeyStatusFilter = 'all' | 'active' | 'revoked';

export interface ApiKeyInfo {
  id: string;
  label: string | null;
  createdAt: number;
  revokedAt: number | null;
  graceExpiresAt?: number | null;
  scope?: ApiKeyScope;
  canCopyBindCommand?: boolean;
}

function isApiKeyCopyEligible(key: ApiKeyInfo, now = Date.now()): boolean {
  if (key.revokedAt) return false;
  if (key.graceExpiresAt != null && key.graceExpiresAt <= now) return false;
  return Boolean(key.canCopyBindCommand);
}

interface Props {
  keys: ApiKeyInfo[];
  onKeysChanged: () => void;
  pageSize?: number;
}

type CopyTarget =
  | 'key'
  | 'bind_url'
  | 'bind_command'
  | 'install_bind_unix'
  | 'install_bind_win'
  | 'revealed_unix'
  | 'revealed_win'
  | 'revealed_bind';

async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

interface RevokeTarget {
  id: string;
  label: string | null;
}

function RevokeConfirmDialog({
  target,
  error,
  onConfirm,
  onCancel,
}: {
  target: RevokeTarget;
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const displayName = target.label || `key-${target.id.slice(0, 8)}`;
  const [typed, setTyped] = useState('');
  const [step, setStep] = useState<1 | 2>(1);

  return (
    <div class="ask-dialog-overlay" onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div class="ask-dialog" style={{ maxWidth: 420 }}>
        <div style={{ fontSize: 15, fontWeight: 600, color: '#f87171' }}>{t('api_key.revoke_dialog_title')}</div>
        {error && <div class="dashboard-error" style={{ marginBottom: 0 }}>{error}</div>}
        {step === 1 ? (
          <>
            <div style={{ fontSize: 13, color: '#94a3b8', lineHeight: 1.6 }}>
              {t('api_key.revoke_dialog_about')}{' '}
              <code style={{ color: '#f87171', background: 'rgba(255, 255, 255, 0.06)', padding: '2px 6px', borderRadius: 4 }}>{displayName}</code>.<br /><br />
              <strong style={{ color: '#e2e8f0' }}>{t('api_key.revoke_dialog_warning_strong')}</strong><br />
              {t('api_key.revoke_dialog_warning_daemons')}
            </div>
            <div class="ask-actions">
              <button type="button" class="ask-btn-cancel" onClick={onCancel}>{t('common.cancel')}</button>
              <button
                type="button"
                class="ask-btn-submit"
                style={{ background: '#dc2626' }}
                onClick={() => setStep(2)}
              >
                {t('api_key.revoke_dialog_continue')}
              </button>
            </div>
          </>
        ) : (
          <>
            <div style={{ fontSize: 13, color: '#94a3b8', marginBottom: 4 }}>
              {t('api_key.revoke_dialog_confirm_prompt')}{' '}
              <code style={{ color: '#f87171', background: 'rgba(255, 255, 255, 0.06)', padding: '2px 6px', borderRadius: 4 }}>{displayName}</code>
            </div>
            <input
              class="ask-custom-input"
              style={{ width: '100%' }}
              placeholder={displayName}
              value={typed}
              onInput={(e) => setTyped((e.target as HTMLInputElement).value)}
              autoFocus
            />
            <div class="ask-actions">
              <button type="button" class="ask-btn-cancel" onClick={onCancel}>{t('common.cancel')}</button>
              <button
                type="button"
                class="ask-btn-submit"
                style={{
                  background: typed === displayName ? '#ef4444' : '#7f1d1d',
                  opacity: typed === displayName ? 1 : 0.5,
                  cursor: typed === displayName ? 'pointer' : 'not-allowed',
                }}
                disabled={typed !== displayName}
                onClick={onConfirm}
              >
                {t('api_key.revoke_dialog_confirm_btn')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function ApiKeyManager({ keys, onKeysChanged, pageSize = API_KEYS_PAGE_SIZE }: Props) {
  const { t } = useTranslation();
  const [newLabel, setNewLabel] = useState('');
  const [newKey, setNewKey] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [copiedTarget, setCopiedTarget] = useState<CopyTarget | null>(null);
  const [bannerCopyFallback, setBannerCopyFallback] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<RevokeTarget | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [genError, setGenError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<ApiKeyStatusFilter>('all');
  const [page, setPage] = useState(1);
  const [loadingBindKeyId, setLoadingBindKeyId] = useState<string | null>(null);
  const [copiedRowKeyId, setCopiedRowKeyId] = useState<string | null>(null);
  const [rowCopyError, setRowCopyError] = useState<string | null>(null);
  const [revealedBind, setRevealedBind] = useState<{
    keyId: string;
    label: string | null;
    commands: DaemonBindCommands;
    clipboardFallback: boolean;
  } | null>(null);

  const effectivePageSize = Math.max(1, pageSize);
  const activeCount = keys.filter((k) => !k.revokedAt).length;
  const revokedCount = keys.length - activeCount;
  const filteredKeys = keys.filter((k) => {
    if (statusFilter === 'active') return !k.revokedAt;
    if (statusFilter === 'revoked') return Boolean(k.revokedAt);
    return true;
  });
  const totalPages = Math.max(1, Math.ceil(filteredKeys.length / effectivePageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const startIndex = (safePage - 1) * effectivePageSize;
  const pageItems = filteredKeys.slice(startIndex, startIndex + effectivePageSize);

  useEffect(() => {
    setPage((prev) => {
      const clamped = Math.min(Math.max(1, prev), totalPages);
      return clamped === prev ? prev : clamped;
    });
  }, [totalPages]);

  const bindUrl = newKey ? `${getApiBaseUrl()}/bind/${newKey}` : '';
  const commands = bindUrl ? buildDaemonBindCommands(bindUrl) : null;

  const handleGenerate = async () => {
    setGenerating(true);
    setGenError(null);
    setCopiedTarget(null);
    setBannerCopyFallback(false);
    try {
      const body = newLabel.trim()
        ? { label: newLabel.trim(), scope: API_KEY_SCOPE_BIND_ONLY }
        : { scope: API_KEY_SCOPE_BIND_ONLY };
      const res = await apiFetch<{ id: string; apiKey: string }>('/api/auth/user/me/keys', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      setNewKey(res.apiKey);
      setNewLabel('');
      setStatusFilter((prev) => (prev === 'revoked' ? 'all' : prev));
      setPage(1);
      onKeysChanged();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('Failed to generate key:', err);
      setGenError(msg);
    } finally {
      setGenerating(false);
    }
  };

  const handleRevoke = async () => {
    if (!revokeTarget) return;
    setRevokeError(null);
    try {
      await apiFetch(`/api/auth/user/me/keys/${revokeTarget.id}`, { method: 'DELETE' });
      if (revealedBind?.keyId === revokeTarget.id) setRevealedBind(null);
      setRevokeTarget(null);
      onKeysChanged();
    } catch (err) {
      console.error('Failed to revoke key:', err);
      setRevokeError(t('api_key.revoke_error'));
    }
  };

  const handleCopy = (target: CopyTarget, text: string) => {
    if (!text) return;
    void writeClipboardText(text).then((ok) => {
      if (ok) {
        setBannerCopyFallback(false);
        setCopiedTarget(target);
        setTimeout(() => setCopiedTarget((prev) => (prev === target ? null : prev)), 2000);
      } else {
        setBannerCopyFallback(true);
      }
    });
  };

  const handleCopyExistingBindCommand = async (key: ApiKeyInfo) => {
    setLoadingBindKeyId(key.id);
    setRowCopyError(null);
    try {
      const res = await apiFetch<{ id: string; apiKey: string; bindUrl?: string }>(
        `/api/auth/user/me/keys/${encodeURIComponent(key.id)}/bind-credential`,
      );
      const base = getApiBaseUrl();
      const resolvedUrl = base ? `${base}/bind/${res.apiKey}` : (res.bindUrl ?? '');
      const nextCommands = buildDaemonBindCommands(resolvedUrl);
      const ok = await writeClipboardText(nextCommands.unixInstallBind);
      setRevealedBind({
        keyId: key.id,
        label: key.label,
        commands: nextCommands,
        clipboardFallback: !ok,
      });
      if (ok) {
        setCopiedRowKeyId(key.id);
        setTimeout(() => setCopiedRowKeyId((prev) => (prev === key.id ? null : prev)), 2000);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('Failed to retrieve bind credential:', err);
      setRowCopyError(t('api_key.copy_bind_error', { detail: msg }));
    } finally {
      setLoadingBindKeyId((prev) => (prev === key.id ? null : prev));
    }
  };

  const handleFilterChange = (nextFilter: ApiKeyStatusFilter) => {
    setStatusFilter(nextFilter);
    setPage(1);
  };

  const filterOptions: { id: ApiKeyStatusFilter; label: string; count: number }[] = [
    { id: 'all', label: t('api_key.filter_all'), count: keys.length },
    { id: 'active', label: t('api_key.filter_active'), count: activeCount },
    { id: 'revoked', label: t('api_key.filter_revoked'), count: revokedCount },
  ];

  return (
    <>
      {revokeTarget && (
        <RevokeConfirmDialog
          target={revokeTarget}
          error={revokeError}
          onConfirm={handleRevoke}
          onCancel={() => { setRevokeTarget(null); setRevokeError(null); }}
        />
      )}
      <section class="dashboard-card">
        <div class="dashboard-card-header">
          <div>
            <h2 class="dashboard-card-title">{t('api_key.title')}</h2>
            <p class="dashboard-card-subtitle">{t('api_key.subtitle')}</p>
          </div>
        </div>

        {newKey && commands && (
          <div class="api-key-banner">
            <div class="api-key-banner-title">{t('api_key.save_once')}</div>
            <div class="api-key-banner-hint">{t('api_key.bind_only_hint')}</div>
            {bannerCopyFallback && (
              <div class="api-key-banner-hint" style={{ color: '#fbbf24' }}>{t('api_key.clipboard_fallback_hint')}</div>
            )}
            <div class="api-key-banner-grid">
              <div>
                <div class="api-key-banner-label">{t('api_key.unix_install_bind_command')}</div>
                <div class="api-key-banner-row">
                  <code class="api-key-banner-code">{commands.unixInstallBind}</code>
                  <button type="button" class="btn btn-primary" style={{ whiteSpace: 'nowrap' }} onClick={() => handleCopy('install_bind_unix', commands.unixInstallBind)}>
                    {copiedTarget === 'install_bind_unix' ? t('api_key.copied') : t('api_key.copy_install_bind_unix')}
                  </button>
                </div>
              </div>
              <div>
                <div class="api-key-banner-label">{t('api_key.win_install_bind_command')}</div>
                <div class="api-key-banner-row">
                  <code class="api-key-banner-code">{commands.windowsInstallBind}</code>
                  <button type="button" class="btn btn-secondary" style={{ whiteSpace: 'nowrap' }} onClick={() => handleCopy('install_bind_win', commands.windowsInstallBind)}>
                    {copiedTarget === 'install_bind_win' ? t('api_key.copied') : t('api_key.copy_install_bind_win')}
                  </button>
                </div>
              </div>
              <div>
                <div class="api-key-banner-label">{t('api_key.bind_command')}</div>
                <div class="api-key-banner-row">
                  <code class="api-key-banner-code">{commands.bindOnly}</code>
                  <button type="button" class="btn btn-secondary" style={{ whiteSpace: 'nowrap' }} onClick={() => handleCopy('bind_command', commands.bindOnly)}>
                    {copiedTarget === 'bind_command' ? t('api_key.copied') : t('api_key.copy_bind_command')}
                  </button>
                </div>
              </div>
              <div>
                <div class="api-key-banner-label">{t('api_key.bind_url')}</div>
                <div class="api-key-banner-row">
                  <code class="api-key-banner-code">{commands.bindUrl}</code>
                  <button type="button" class="btn btn-secondary" style={{ whiteSpace: 'nowrap' }} onClick={() => handleCopy('bind_url', commands.bindUrl)}>
                    {copiedTarget === 'bind_url' ? t('api_key.copied') : t('api_key.copy')}
                  </button>
                </div>
              </div>
              <div>
                <div class="api-key-banner-label">{t('api_key.raw_key')}</div>
                <div class="api-key-banner-row">
                  <code class="api-key-banner-code">{newKey}</code>
                  <button type="button" class="btn btn-secondary" style={{ whiteSpace: 'nowrap' }} onClick={() => handleCopy('key', newKey)}>
                    {copiedTarget === 'key' ? t('api_key.copied') : t('api_key.copy')}
                  </button>
                </div>
              </div>
              <div class="api-key-banner-hint">
                {t('api_key.install_npm_fallback')}: <code>{commands.npmFallback}</code>
              </div>
            </div>
            <button type="button" class="btn btn-secondary" style={{ marginTop: 10, fontSize: 12 }} onClick={() => setNewKey(null)}>
              {t('api_key.dismiss')}
            </button>
          </div>
        )}

        {genError && (
          <div class="dashboard-error">[Error] {genError}</div>
        )}

        <div class="dashboard-inline-form">
          <input
            class="input"
            type="text"
            placeholder={t('api_key.label_placeholder')}
            value={newLabel}
            onInput={(e) => setNewLabel((e.target as HTMLInputElement).value)}
          />
          <button type="button" class="btn btn-primary" onClick={handleGenerate} disabled={generating}>
            {generating ? t('api_key.generating') : t('api_key.generate')}
          </button>
        </div>

        {keys.length === 0 ? (
          <div class="dashboard-empty" style={{ marginTop: 16 }}>{t('api_key.empty')}</div>
        ) : (
          <>
            <div class="api-key-toolbar">
              <div class="api-key-filters" role="group" aria-label={t('api_key.col_status')}>
                {filterOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    class={`api-key-filter-btn${statusFilter === opt.id ? ' is-active' : ''}`}
                    aria-pressed={statusFilter === opt.id}
                    onClick={() => handleFilterChange(opt.id)}
                  >
                    <span>{opt.label}</span>
                    <span class="api-key-filter-count">{opt.count}</span>
                  </button>
                ))}
              </div>
              {filteredKeys.length > 0 && (
                <span class="api-key-range">
                  {t('api_key.pagination_range', {
                    start: startIndex + 1,
                    end: startIndex + pageItems.length,
                    total: filteredKeys.length,
                  })}
                </span>
              )}
            </div>

            {rowCopyError && (
              <div class="dashboard-error" style={{ marginTop: 8 }}>{rowCopyError}</div>
            )}

            {revealedBind && (
              <div class="api-key-revealed-panel" role="region" aria-label={t('api_key.install_bind_panel_title')}>
                <div class="api-key-revealed-header">
                  <span class="api-key-banner-title" style={{ marginBottom: 0 }}>
                    {t('api_key.install_bind_panel_title')}: {revealedBind.label || t('api_key.no_label')}
                  </span>
                  <button type="button" class="btn btn-secondary" style={{ fontSize: 11 }} onClick={() => setRevealedBind(null)}>
                    {t('api_key.dismiss')}
                  </button>
                </div>
                {revealedBind.clipboardFallback && (
                  <div class="api-key-banner-hint" style={{ color: '#fbbf24' }}>{t('api_key.clipboard_fallback_hint')}</div>
                )}
                <div class="api-key-banner-grid">
                  <div>
                    <div class="api-key-banner-label">{t('api_key.unix_install_bind_command')}</div>
                    <div class="api-key-banner-row">
                      <code class="api-key-banner-code">{revealedBind.commands.unixInstallBind}</code>
                      <button type="button" class="btn btn-primary" style={{ fontSize: 11, whiteSpace: 'nowrap' }} onClick={() => handleCopy('revealed_unix', revealedBind.commands.unixInstallBind)}>
                        {copiedTarget === 'revealed_unix' ? t('api_key.copied') : t('api_key.copy_install_bind_unix')}
                      </button>
                    </div>
                  </div>
                  <div>
                    <div class="api-key-banner-label">{t('api_key.win_install_bind_command')}</div>
                    <div class="api-key-banner-row">
                      <code class="api-key-banner-code">{revealedBind.commands.windowsInstallBind}</code>
                      <button type="button" class="btn btn-secondary" style={{ fontSize: 11, whiteSpace: 'nowrap' }} onClick={() => handleCopy('revealed_win', revealedBind.commands.windowsInstallBind)}>
                        {copiedTarget === 'revealed_win' ? t('api_key.copied') : t('api_key.copy_install_bind_win')}
                      </button>
                    </div>
                  </div>
                  <div>
                    <div class="api-key-banner-label">{t('api_key.bind_command')}</div>
                    <div class="api-key-banner-row">
                      <code class="api-key-banner-code">{revealedBind.commands.bindOnly}</code>
                      <button type="button" class="btn btn-secondary" style={{ fontSize: 11, whiteSpace: 'nowrap' }} onClick={() => handleCopy('revealed_bind', revealedBind.commands.bindOnly)}>
                        {copiedTarget === 'revealed_bind' ? t('api_key.copied') : t('api_key.copy_bind_command')}
                      </button>
                    </div>
                  </div>
                  <div class="api-key-banner-hint">
                    {t('api_key.install_npm_fallback')}: <code>{revealedBind.commands.npmFallback}</code>
                  </div>
                </div>
              </div>
            )}

            {filteredKeys.length === 0 ? (
              <div class="dashboard-empty">{t('api_key.empty_filtered')}</div>
            ) : (
              <>
                <table class="api-key-table">
                  <thead>
                    <tr>
                      <th>{t('api_key.col_label')}</th>
                      <th>{t('api_key.col_created')}</th>
                      <th>{t('api_key.col_status')}</th>
                      <th class="is-actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {pageItems.map((k) => {
                      const keyScope = normalizeApiKeyScope(k.scope);
                      return (
                      <tr key={k.id} class="api-key-row">
                        <td class="api-key-cell-label">
                          <span>{k.label || t('api_key.no_label')}</span>
                          {k.scope && (
                            <span class={`api-key-scope ${keyScope === API_KEY_SCOPE_BIND_ONLY ? 'is-bind-only' : 'is-full'}`}>
                              {keyScope === API_KEY_SCOPE_BIND_ONLY ? t('api_key.scope_bind_only') : t('api_key.scope_full')}
                            </span>
                          )}
                        </td>
                        <td class="api-key-cell-created">{new Date(k.createdAt).toLocaleDateString()}</td>
                        <td class="api-key-cell-status">
                          <span class={`api-key-status ${k.revokedAt ? 'is-revoked' : 'is-active'}`}>
                            {k.revokedAt ? t('api_key.status_revoked') : t('api_key.status_active')}
                          </span>
                        </td>
                        <td class="api-key-cell-actions">
                          {!k.revokedAt && (
                            <div class="api-key-row-actions-group">
                              {isApiKeyCopyEligible(k) && (
                                <button
                                  type="button"
                                  class="btn btn-secondary"
                                  style={{ fontSize: 11 }}
                                  disabled={loadingBindKeyId === k.id}
                                  onClick={() => { void handleCopyExistingBindCommand(k); }}
                                >
                                  {copiedRowKeyId === k.id
                                    ? t('api_key.copied')
                                    : loadingBindKeyId === k.id
                                      ? t('api_key.loading_bind_command')
                                      : t('api_key.copy_install_bind')}
                                </button>
                              )}
                              <button
                                type="button"
                                class="btn btn-secondary"
                                style={{ fontSize: 11, color: '#f87171', borderColor: 'rgba(248, 113, 113, 0.32)' }}
                                onClick={() => { setRevokeError(null); setRevokeTarget({ id: k.id, label: k.label }); }}
                              >
                                {t('api_key.revoke')}
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>

                {totalPages > 1 && (
                  <div class="api-key-pagination">
                    <span class="api-key-page-info">
                      {t('api_key.pagination_page', { page: safePage, totalPages })}
                    </span>
                    <div class="api-key-page-controls">
                      <button
                        type="button"
                        class="btn btn-secondary"
                        disabled={safePage <= 1}
                        onClick={() => setPage((prev) => Math.max(1, prev - 1))}
                      >
                        {t('api_key.prev_page')}
                      </button>
                      <button
                        type="button"
                        class="btn btn-secondary"
                        disabled={safePage >= totalPages}
                        onClick={() => setPage((prev) => Math.min(totalPages, prev + 1))}
                      >
                        {t('api_key.next_page')}
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </section>
    </>
  );
}
