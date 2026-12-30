import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  CHANNEL_TRANSPORTS,
  type ChannelBotDto,
  type ChannelPluginManifest,
  type ChannelRuntimeStatus,
} from '@shared/channel-plugins.js';
import {
  deleteChannelBot,
  fetchChannelCatalog,
  fetchChannelSessionOptions,
  listChannelBots,
  testChannelBot,
  updateChannelBot,
  type ChannelBotTestResult,
  type ChannelServerSummary,
} from '../api/channels.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';
import { ChannelBotEditorModal } from './ChannelBotEditorModal.js';
import { ChannelBotBindingsModal } from './ChannelBotBindingsModal.js';
import { AutomationWebhooksSection } from './AutomationWebhooksSection.js';
import {
  buildFallbackManifest,
  copyTextToClipboard,
  extractApiErrorMessage,
  getCategoryLabelKey,
  getTransportLabelKey,
  groupManifestsByCategory,
  mergeServerSummaries,
  resolveWebhookDisplayUrl,
} from '../util/channel-plugins-ui.js';

export interface ChannelPluginsSettingsProps {
  serverUrl?: string | null;
  serverNamesById?: Record<string, string> | null;
  availableSessions?: WorkPlanSessionOption[];
}

type ChannelSubTab = 'bots' | 'webhooks';

function statusLabelKey(status: ChannelRuntimeStatus): string {
  switch (status) {
    case 'online':
      return 'channels.status_online';
    case 'connecting':
      return 'channels.status_connecting';
    case 'error':
      return 'channels.status_error';
    case 'stopped':
      return 'channels.status_stopped';
    default:
      return 'channels.status_idle';
  }
}

export function ChannelPluginsSettings({
  serverUrl = null,
  serverNamesById = null,
  availableSessions: propSessions,
}: ChannelPluginsSettingsProps) {
  const { t } = useTranslation();
  const [subTab, setSubTab] = useState<ChannelSubTab>('bots');
  const [catalog, setCatalog] = useState<ChannelPluginManifest[]>([]);
  const [bots, setBots] = useState<ChannelBotDto[]>([]);
  const [servers, setServers] = useState<ChannelServerSummary[]>([]);
  const [loadedSessions, setLoadedSessions] = useState<WorkPlanSessionOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [editorState, setEditorState] = useState<{
    open: boolean;
    mode: 'create' | 'edit';
    manifest: ChannelPluginManifest | null;
    bot: ChannelBotDto | null;
  }>({ open: false, mode: 'create', manifest: null, bot: null });
  const [bindingsBot, setBindingsBot] = useState<ChannelBotDto | null>(null);
  const [testingBotId, setTestingBotId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ChannelBotTestResult>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const availableSessions = propSessions && propSessions.length > 0 ? propSessions : loadedSessions;

  const tRef = useRef(t);
  tRef.current = t;
  const serverNamesRef = useRef(serverNamesById);
  serverNamesRef.current = serverNamesById;

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [manifests, botList] = await Promise.all([
        fetchChannelCatalog(),
        listChannelBots(),
      ]);
      setCatalog(manifests);
      setBots(botList);
    } catch (err) {
      setError(extractApiErrorMessage(err, tRef.current('channels.error_load_catalog')));
    } finally {
      setLoading(false);
    }
    try {
      const sessionInfo = await fetchChannelSessionOptions(undefined, serverNamesRef.current);
      setServers(sessionInfo.servers);
      setLoadedSessions(sessionInfo.sessions);
    } catch {
      // Non-fatal: manual session binding fallback remains intact if server listing fails.
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const manifestMap = useMemo(() => {
    const map = new Map<string, ChannelPluginManifest>();
    for (const m of catalog) map.set(m.id, m);
    return map;
  }, [catalog]);

  const groupedCatalog = useMemo(() => groupManifestsByCategory(catalog), [catalog]);

  const mergedServerNames = useMemo(() => {
    const out: Record<string, string> = { ...(serverNamesById ?? {}) };
    for (const s of servers) {
      if (!out[s.id]) out[s.id] = s.name;
    }
    return out;
  }, [serverNamesById, servers]);

  const mergedServers = useMemo(
    () => mergeServerSummaries(servers, availableSessions, mergedServerNames),
    [servers, availableSessions, mergedServerNames],
  );

  const handleToggleEnabled = async (bot: ChannelBotDto) => {
    if (!bot.enabled && bot.transport === CHANNEL_TRANSPORTS.LONG_CONN && !bot.defaultServerId?.trim()) {
      setError(t('channels.error_host_server_required'));
      return;
    }
    setError(null);
    try {
      const updated = await updateChannelBot(bot.botId, { enabled: !bot.enabled });
      setBots((prev) => prev.map((b) => (b.botId === updated.botId ? updated : b)));
    } catch (err) {
      setError(extractApiErrorMessage(err, t('channels.error_save_failed')));
    }
  };

  const handleTestBot = async (bot: ChannelBotDto) => {
    if (testingBotId === bot.botId) return;
    setTestingBotId(bot.botId);
    try {
      const res = await testChannelBot(bot.botId);
      setTestResults((prev) => ({ ...prev, [bot.botId]: res }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [bot.botId]: { ok: false, error: extractApiErrorMessage(err, t('channels.test_failed')) },
      }));
    } finally {
      setTestingBotId((prev) => (prev === bot.botId ? null : prev));
    }
  };

  const handleDeleteBot = async (botId: string) => {
    setError(null);
    try {
      await deleteChannelBot(botId);
      setBots((prev) => prev.filter((b) => b.botId !== botId));
      setConfirmDeleteId(null);
    } catch (err) {
      setError(extractApiErrorMessage(err, t('channels.error_delete_failed')));
    }
  };

  const handleCopy = async (key: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    }
  };

  const handleBotSaved = (saved: ChannelBotDto) => {
    setBots((prev) => {
      const exists = prev.some((b) => b.botId === saved.botId);
      return exists ? prev.map((b) => (b.botId === saved.botId ? saved : b)) : [saved, ...prev];
    });
    setEditorState({ open: false, mode: 'create', manifest: null, bot: null });
  };

  return (
    <div class="settings-card cp-root" data-testid="channel-plugins-settings">
      <div class="cp-header">
        <div>
          <h2 class="settings-card-heading cp-title">{t('channels.page_title')}</h2>
          <p class="cp-desc">{t('channels.page_desc')}</p>
        </div>
        <button
          type="button"
          class="settings-btn-secondary"
          data-testid="cp-refresh-btn"
          onClick={() => { void loadAll(); }}
          disabled={loading}
        >
          {t('channels.refresh')}
        </button>
      </div>

      <div class="cp-subtabs" role="tablist" aria-label={t('channels.page_title')}>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'bots'}
          data-testid="cp-subtab-bots"
          class={`cp-subtab-btn${subTab === 'bots' ? ' is-active' : ''}`}
          onClick={() => setSubTab('bots')}
        >
          {t('channels.subtab_bots')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'webhooks'}
          data-testid="cp-subtab-webhooks"
          class={`cp-subtab-btn${subTab === 'webhooks' ? ' is-active' : ''}`}
          onClick={() => setSubTab('webhooks')}
        >
          {t('channels.subtab_webhooks')}
        </button>
      </div>

      {subTab === 'bots' ? (
        <div class="cp-bots-view" data-testid="cp-bots-view">
          {error && <div class="cp-banner is-err" role="alert">{error}</div>}

          <section class="cp-block">
            <h3 class="cp-heading">{t('channels.configured_bots_title')}</h3>
            {loading ? (
              <p class="cp-empty-text">{t('common.loading')}</p>
            ) : bots.length === 0 ? (
              <div class="cp-empty-card" data-testid="cp-bots-empty">
                <p class="cp-empty-text">{t('channels.configured_bots_empty')}</p>
              </div>
            ) : (
              <div class="cp-bot-list">
                {bots.map((bot) => {
                  const manifest = manifestMap.get(bot.pluginId) ?? buildFallbackManifest(bot);
                  const testRes = testResults[bot.botId];
                  const isDeleting = confirmDeleteId === bot.botId;
                  const fullWebhookUrl = bot.webhookUrl
                    ? resolveWebhookDisplayUrl(bot.webhookUrl, serverUrl)
                    : '';
                  const targetLabel = bot.defaultSessionName
                    ? `${mergedServerNames[bot.defaultServerId ?? ''] || bot.defaultServerId || ''} · ${bot.defaultSessionName}`
                    : (bot.defaultServerId
                        ? (mergedServerNames[bot.defaultServerId] || bot.defaultServerId)
                        : null);

                  return (
                    <article key={bot.botId} class="cp-card" data-testid={`cp-bot-card-${bot.botId}`}>
                      <div class="cp-card-head">
                        <div class="cp-card-title-group">
                          <span
                            class={`cp-status-dot is-${bot.runtimeStatus}`}
                            title={t(statusLabelKey(bot.runtimeStatus))}
                          />
                          <strong class="cp-card-name">{bot.label || manifest.name}</strong>
                          <span class="cp-pill">{manifest.name}</span>
                          <span class={`cp-transport-badge is-${bot.transport}`}>
                            {t(getTransportLabelKey(bot.transport))}
                          </span>
                          <span class="cp-pill is-muted">{t(statusLabelKey(bot.runtimeStatus))}</span>
                        </div>
                        <label class="cp-checkbox-row cp-enabled-inline">
                          <input
                            type="checkbox"
                            checked={bot.enabled}
                            data-testid={`cp-bot-toggle-${bot.botId}`}
                            onChange={() => { void handleToggleEnabled(bot); }}
                          />
                          <span>{bot.enabled ? t('channels.enabled') : t('channels.disabled')}</span>
                        </label>
                      </div>

                      <div class="cp-meta-row">
                        {targetLabel && (
                          <span class="cp-meta-item">
                            {t('channels.default_session_label')}: <strong>{targetLabel}</strong>
                          </span>
                        )}
                        {bot.notifyConfig?.askQuestion && (
                          <span class="cp-pill is-configured">{t('channels.badge_ask_question')}</span>
                        )}
                        {bot.notifyConfig?.workReports && (
                          <span class="cp-pill is-configured">{t('channels.badge_work_reports')}</span>
                        )}
                        {bot.notifyConfig?.cronAlerts && (
                          <span class="cp-pill is-configured">{t('channels.badge_cron_alerts')}</span>
                        )}
                      </div>

                      {bot.runtimeStatus === 'error' && bot.runtimeError && (
                        <div class="cp-banner is-err cp-compact-banner">{bot.runtimeError}</div>
                      )}

                      {fullWebhookUrl && (
                        <div class="cp-webhook-inline">
                          <code class="cp-inline-code cp-url-truncate">{fullWebhookUrl}</code>
                          <button
                            type="button"
                            class="cp-btn-sm"
                            onClick={() => { void handleCopy(`bot-url-${bot.botId}`, fullWebhookUrl); }}
                          >
                            {copiedKey === `bot-url-${bot.botId}` ? t('channels.copied') : t('channels.copy_url')}
                          </button>
                        </div>
                      )}

                      {testRes && (
                        <div
                          class={`cp-banner cp-compact-banner ${testRes.ok ? 'is-ok' : 'is-err'}`}
                          data-testid={`cp-bot-test-result-${bot.botId}`}
                          role="status"
                        >
                          {testRes.ok
                            ? (testRes.message || t('channels.test_ok'))
                            : (testRes.error || testRes.message || t('channels.test_failed'))}
                        </div>
                      )}

                      <div class="cp-card-actions">
                        <button
                          type="button"
                          class="cp-btn-sm"
                          data-testid={`cp-bot-test-${bot.botId}`}
                          disabled={testingBotId === bot.botId}
                          onClick={() => { void handleTestBot(bot); }}
                        >
                          {testingBotId === bot.botId ? t('channels.testing') : t('channels.test_send')}
                        </button>
                        <button
                          type="button"
                          class="cp-btn-sm"
                          data-testid={`cp-bot-bindings-${bot.botId}`}
                          onClick={() => setBindingsBot(bot)}
                        >
                          {t('channels.manage_bindings')}
                        </button>
                        <button
                          type="button"
                          class="cp-btn-sm"
                          data-testid={`cp-bot-edit-${bot.botId}`}
                          onClick={() => setEditorState({ open: true, mode: 'edit', manifest, bot })}
                        >
                          {t('channels.edit')}
                        </button>
                        {isDeleting ? (
                          <>
                            <button
                              type="button"
                              class="cp-btn-sm is-danger"
                              data-testid={`cp-bot-confirm-delete-${bot.botId}`}
                              onClick={() => { void handleDeleteBot(bot.botId); }}
                            >
                              {t('channels.confirm_delete')}
                            </button>
                            <button type="button" class="cp-btn-sm" onClick={() => setConfirmDeleteId(null)}>
                              {t('common.cancel')}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            class="cp-btn-sm is-danger"
                            data-testid={`cp-bot-delete-${bot.botId}`}
                            onClick={() => setConfirmDeleteId(bot.botId)}
                          >
                            {t('common.delete')}
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          <section class="cp-block">
            <h3 class="cp-heading">{t('channels.catalog_title')}</h3>
            <p class="cp-desc">{t('channels.catalog_desc')}</p>
            {groupedCatalog.map((group) => (
              <div key={group.id} class="cp-catalog-group" data-testid={`cp-catalog-group-${group.id}`}>
                <h4 class="cp-group-title">{t(getCategoryLabelKey(group.id))}</h4>
                <div class="cp-catalog-grid">
                  {group.plugins.map((manifest) => (
                    <article
                      key={manifest.id}
                      class="cp-catalog-card"
                      data-testid={`cp-plugin-card-${manifest.id}`}
                    >
                      <div class="cp-catalog-card-top">
                        <strong class="cp-catalog-name">{manifest.name}</strong>
                        {!manifest.builtin && (
                          <span class="cp-pill is-external">{t('channels.badge_external')}</span>
                        )}
                      </div>
                      <div class="cp-capability-row">
                        {manifest.transports.map((tr) => (
                          <span key={tr} class={`cp-transport-badge is-${tr}`}>
                            {t(getTransportLabelKey(tr))}
                          </span>
                        ))}
                        {manifest.supportsApprovalCards && (
                          <span class="cp-pill is-muted">{t('channels.cap_approval')}</span>
                        )}
                        {manifest.supportsAttachments && (
                          <span class="cp-pill is-muted">{t('channels.cap_attachments')}</span>
                        )}
                      </div>
                      <button
                        type="button"
                        class="settings-btn-secondary cp-connect-btn"
                        data-testid={`cp-plugin-connect-${manifest.id}`}
                        onClick={() => setEditorState({ open: true, mode: 'create', manifest, bot: null })}
                      >
                        {t('channels.connect_btn')}
                      </button>
                    </article>
                  ))}
                </div>
              </div>
            ))}
          </section>
        </div>
      ) : (
        <AutomationWebhooksSection
          serverUrl={serverUrl}
          serverNamesById={mergedServerNames}
          availableSessions={availableSessions}
        />
      )}

      <ChannelBotEditorModal
        open={editorState.open}
        mode={editorState.mode}
        manifest={editorState.manifest}
        bot={editorState.bot}
        servers={mergedServers}
        serverUrl={serverUrl}
        serverNamesById={mergedServerNames}
        availableSessions={availableSessions}
        onSaved={handleBotSaved}
        onClose={() => setEditorState({ open: false, mode: 'create', manifest: null, bot: null })}
      />

      <ChannelBotBindingsModal
        open={Boolean(bindingsBot)}
        bot={bindingsBot}
        pluginName={bindingsBot ? (manifestMap.get(bindingsBot.pluginId)?.name ?? bindingsBot.pluginId) : ''}
        servers={mergedServers}
        availableSessions={availableSessions}
        onClose={() => setBindingsBot(null)}
      />
    </div>
  );
}
