import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { MOBILE_ASSISTANT_ERROR, type MobileAssistantDeviceSummary } from '@shared/mobile-assistant.js';
import {
  defaultMobileAssistantSmsFilterConfig,
  type MobileAssistantEventCategory,
  type MobileAssistantSmsFilterConfig,
  type MobileAssistantSmsMessage,
  type MobileAssistantSmsRule,
  type MobileAssistantSmsWebhook,
} from '@shared/mobile-assistant-sms.js';
import { ApiError } from '../api.js';
import { fetchChannelSessionOptions } from '../api/channels.js';
import { listMobileAssistantDevices } from '../api/mobile-assistant.js';
import {
  clearSmsMessages,
  createSmsRule,
  createSmsWebhook,
  deleteSmsMessage,
  deleteSmsRule,
  deleteSmsWebhook,
  getSmsFilter,
  listSmsMessages,
  listSmsRules,
  listSmsWebhooks,
  rotateSmsWebhook,
  saveSmsFilter,
  updateSmsRule,
  updateSmsWebhook,
  type CreateSmsRuleInput,
  type CreateSmsWebhookInput,
  type UpdateSmsRuleInput,
  type UpdateSmsWebhookInput,
} from '../api/mobile-assistant-sms.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';
import {
  getNativePersonalAssistantPlatform,
  hasNativePersonalAssistantSmsOptions,
  setNativePersonalAssistantSmsOptions,
} from '../mobile-assistant-bridge.js';
import { extractApiErrorMessage } from '../util/channel-plugins-ui.js';
import { MobileAssistantSmsFilterSection } from './MobileAssistantSmsFilterSection.js';
import { MobileAssistantSmsInboxSection } from './MobileAssistantSmsInboxSection.js';
import { MobileAssistantSmsIphoneSection } from './MobileAssistantSmsIphoneSection.js';
import { MobileAssistantSmsRulesSection } from './MobileAssistantSmsRulesSection.js';

export interface MobileAssistantSmsCardProps {
  activeServerId?: string | null;
  activeSessionName?: string | null;
  serverNamesById?: Record<string, string> | null;
}

export type MobileAssistantSmsTab = 'rules' | 'inbox' | 'filter' | 'setup';

const SMS_TAB_ORDER: readonly MobileAssistantSmsTab[] = ['rules', 'inbox', 'filter', 'setup'];

function countActiveFilterEntries(config: MobileAssistantSmsFilterConfig, platform: string): number {
  const base = config.allowSenders.length
    + config.allowKeywords.length
    + config.denySenders.length
    + config.denyKeywords.length;
  if (platform === 'ios') return base;
  return base + (config.allowApps?.length ?? 0) + (config.denyApps?.length ?? 0);
}

function isSmsNotFoundError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 404
      || err.code === MOBILE_ASSISTANT_ERROR.NOT_FOUND
      || err.errorCode === MOBILE_ASSISTANT_ERROR.NOT_FOUND;
  }
  return false;
}

export function MobileAssistantSmsCard({
  activeServerId = null,
  activeSessionName = null,
  serverNamesById = null,
}: MobileAssistantSmsCardProps) {
  const { t } = useTranslation();
  const [filterConfig, setFilterConfig] = useState<MobileAssistantSmsFilterConfig>(() => defaultMobileAssistantSmsFilterConfig());
  const [webhooks, setWebhooks] = useState<MobileAssistantSmsWebhook[]>([]);
  const [rules, setRules] = useState<MobileAssistantSmsRule[]>([]);
  const [messages, setMessages] = useState<MobileAssistantSmsMessage[]>([]);
  const [devices, setDevices] = useState<MobileAssistantDeviceSummary[]>([]);
  const [availableSessions, setAvailableSessions] = useState<WorkPlanSessionOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [filterLoaded, setFilterLoaded] = useState(false);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<MobileAssistantEventCategory | 'all'>('all');
  const [appliedCategory, setAppliedCategory] = useState<MobileAssistantEventCategory | 'all'>('all');
  const [inboxError, setInboxError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingFilter, setSavingFilter] = useState(false);
  const [filterNotice, setFilterNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [androidSynced, setAndroidSynced] = useState(false);
  const [activeTab, setActiveTab] = useState<MobileAssistantSmsTab>('rules');

  const serverNamesRef = useRef(serverNamesById);
  serverNamesRef.current = serverNamesById;
  const searchSeqRef = useRef(0);
  const tRef = useRef(t);
  tRef.current = t;

  const refreshMessages = useCallback(async (
    query: string,
    category: MobileAssistantEventCategory | 'all' = 'all',
    signal?: AbortSignal,
  ) => {
    const seq = ++searchSeqRef.current;
    setInboxLoading(true);
    setInboxError(null);
    try {
      const res = await listSmsMessages(
        {
          limit: 30,
          ...(category !== 'all' ? { category } : {}),
          ...(query.trim() ? { query: query.trim() } : {}),
        },
        signal,
      );
      if (signal?.aborted || seq !== searchSeqRef.current) return;
      setMessages(res.messages);
      setAppliedCategory(category);
      setInboxError(null);
    } catch (err) {
      if (signal?.aborted || seq !== searchSeqRef.current) return;
      setInboxError(extractApiErrorMessage(err, tRef.current('mobile_assistant_sms.inbox.load_error')));
    } finally {
      if (!signal?.aborted && seq === searchSeqRef.current) setInboxLoading(false);
    }
  }, []);

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setLoadError(null);
    setFilterLoaded(false);
    try {
      const [filterRes, webhooksRes, rulesRes, devicesRes, sessionsRes, msgsRes] = await Promise.allSettled([
        getSmsFilter(null, signal),
        listSmsWebhooks(signal),
        listSmsRules(signal),
        listMobileAssistantDevices(signal),
        fetchChannelSessionOptions(signal, serverNamesRef.current, { includeSubSessions: true }),
        listSmsMessages({ limit: 30 }, signal),
      ]);
      if (signal?.aborted) return;

      if (filterRes.status === 'fulfilled') {
        setFilterConfig(filterRes.value.defaultConfig);
        setFilterLoaded(true);
      } else if (isSmsNotFoundError(filterRes.reason)) {
        setLoadError(tRef.current('mobile_assistant_sms.error_server_upgrade_required'));
      } else {
        setLoadError(extractApiErrorMessage(filterRes.reason, tRef.current('mobile_assistant_sms.error_load')));
      }
      if (webhooksRes.status === 'fulfilled') setWebhooks(webhooksRes.value);
      if (rulesRes.status === 'fulfilled') setRules(rulesRes.value);
      if (devicesRes.status === 'fulfilled') setDevices(devicesRes.value);
      if (sessionsRes.status === 'fulfilled') setAvailableSessions(sessionsRes.value.sessions);
      if (msgsRes.status === 'fulfilled') {
        setMessages(msgsRes.value.messages);
        setAppliedCategory('all');
        setInboxError(null);
      } else {
        setInboxError(extractApiErrorMessage(msgsRes.reason, tRef.current('mobile_assistant_sms.inbox.load_error')));
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  const handleSaveFilter = async (next: MobileAssistantSmsFilterConfig) => {
    if (!filterLoaded) return;
    setSavingFilter(true);
    setFilterNotice(null);
    setAndroidSynced(false);
    try {
      // Re-fetch latest server config before PUT so hidden Android app lists updated
      // on another device are never overwritten by a stale iOS snapshot.
      const latestRes = await getSmsFilter(null);
      const latest = latestRes.defaultConfig;
      const merged: MobileAssistantSmsFilterConfig = platform === 'ios'
        ? {
            ...next,
            allowApps: latest.allowApps,
            denyApps: latest.denyApps,
          }
        : next;
      const saved = await saveSmsFilter({ filterConfig: merged });
      setFilterConfig(saved.defaultConfig);
      let syncedToAndroid = false;
      if (hasNativePersonalAssistantSmsOptions()) {
        const nativeRes = await setNativePersonalAssistantSmsOptions(saved.defaultConfig);
        syncedToAndroid = Boolean(nativeRes?.ok);
      }
      setAndroidSynced(syncedToAndroid);
      setFilterNotice({
        kind: 'ok',
        text: t('mobile_assistant_sms.filter.saved'),
      });
    } catch (err) {
      setFilterNotice({
        kind: 'err',
        text: extractApiErrorMessage(err, t('mobile_assistant_sms.filter.save_failed')),
      });
    } finally {
      setSavingFilter(false);
    }
  };

  const handleCreateWebhook = async (input: CreateSmsWebhookInput) => {
    const created = await createSmsWebhook(input);
    setWebhooks((prev) => [created.webhook, ...prev]);
    return created;
  };

  const handleUpdateWebhook = async (id: string, input: UpdateSmsWebhookInput) => {
    const updated = await updateSmsWebhook(id, input);
    setWebhooks((prev) => prev.map((wh) => (wh.id === id ? updated : wh)));
    return updated;
  };

  const handleRotateWebhook = async (id: string) => {
    const rotated = await rotateSmsWebhook(id);
    setWebhooks((prev) => prev.map((wh) => (wh.id === id ? rotated.webhook : wh)));
    return rotated;
  };

  const handleDeleteWebhook = async (id: string) => {
    await deleteSmsWebhook(id);
    setWebhooks((prev) => prev.filter((wh) => wh.id !== id));
  };

  const handleCreateRule = async (input: CreateSmsRuleInput) => {
    const created = await createSmsRule(input);
    setRules((prev) => [created, ...prev]);
    return created;
  };

  const handleUpdateRule = async (id: string, input: UpdateSmsRuleInput) => {
    const updated = await updateSmsRule(id, input);
    setRules((prev) => prev.map((r) => (r.id === id ? updated : r)));
    return updated;
  };

  const handleDeleteRule = async (id: string) => {
    await deleteSmsRule(id);
    setRules((prev) => prev.filter((r) => r.id !== id));
  };

  const handleSearchChange = (q: string) => {
    setSearchQuery(q);
    void refreshMessages(q, selectedCategory);
  };

  const handleCategoryChange = (cat: MobileAssistantEventCategory | 'all') => {
    setSelectedCategory(cat);
    void refreshMessages(searchQuery, cat);
  };

  const handleDeleteMessage = async (id: string) => {
    await deleteSmsMessage(id);
    setMessages((prev) => prev.filter((m) => m.id !== id));
  };

  const handleClearMessages = async () => {
    await clearSmsMessages();
    setMessages([]);
  };

  const platform = getNativePersonalAssistantPlatform();
  const filterEntryCount = countActiveFilterEntries(filterConfig, platform);

  const handleTabKeyDown = (e: KeyboardEvent, current: MobileAssistantSmsTab) => {
    const idx = SMS_TAB_ORDER.indexOf(current);
    if (idx < 0) return;
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % SMS_TAB_ORDER.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + SMS_TAB_ORDER.length) % SMS_TAB_ORDER.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = SMS_TAB_ORDER.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextTab = SMS_TAB_ORDER[nextIdx]!;
    setActiveTab(nextTab);
    document.getElementById(`mas-tab-${nextTab}`)?.focus();
  };

  const tabCounts: Record<MobileAssistantSmsTab, number> = {
    rules: rules.length,
    inbox: messages.length,
    filter: filterEntryCount,
    setup: webhooks.length,
  };

  return (
    <div class="settings-card mas-card" data-testid="mobile-assistant-sms-card">
      <div class="la-card-head">
        <div>
          <h2 class="settings-card-heading">{t('mobile_assistant_sms.title')}</h2>
          <p class="la-desc">{t('mobile_assistant_sms.desc')}</p>
        </div>
      </div>

      {loadError && (
        <div class="mas-banner is-err" role="alert" data-testid="mas-load-error">
          {loadError}
        </div>
      )}

      {loading ? (
        <p class="mas-muted">{t('common.loading')}</p>
      ) : (
        <div class="mas-tabbed">
          <div
            class="mas-tablist"
            role="tablist"
            aria-label={t('mobile_assistant_sms.tabs.aria_label')}
            data-testid="mas-tablist"
          >
            {SMS_TAB_ORDER.map((tab) => {
              const selected = activeTab === tab;
              const count = tabCounts[tab];
              return (
                <button
                  key={tab}
                  id={`mas-tab-${tab}`}
                  type="button"
                  role="tab"
                  class={`mas-tab-btn${selected ? ' is-active' : ''}`}
                  aria-selected={selected}
                  aria-controls={`mas-panel-${tab}`}
                  tabIndex={selected ? 0 : -1}
                  data-testid={`mas-tab-${tab}`}
                  onClick={() => setActiveTab(tab)}
                  onKeyDown={(e) => handleTabKeyDown(e, tab)}
                >
                  <span class="mas-tab-label">{t(`mobile_assistant_sms.tabs.${tab}`)}</span>
                  {count > 0 && (
                    <span class="mas-tab-count" data-testid={`mas-tab-count-${tab}`}>{count}</span>
                  )}
                </button>
              );
            })}
          </div>

          <div
            id="mas-panel-rules"
            role="tabpanel"
            aria-labelledby="mas-tab-rules"
            hidden={activeTab !== 'rules'}
            class="mas-tabpanel"
            data-testid="mas-panel-rules"
          >
            <MobileAssistantSmsRulesSection
              rules={rules}
              devices={devices}
              webhooks={webhooks}
              availableSessions={availableSessions}
              serverNamesById={serverNamesById}
              activeServerId={activeServerId}
              activeSessionName={activeSessionName}
              onCreate={handleCreateRule}
              onUpdate={handleUpdateRule}
              onDelete={handleDeleteRule}
            />
          </div>

          <div
            id="mas-panel-inbox"
            role="tabpanel"
            aria-labelledby="mas-tab-inbox"
            hidden={activeTab !== 'inbox'}
            class="mas-tabpanel"
            data-testid="mas-panel-inbox"
          >
            <MobileAssistantSmsInboxSection
              messages={messages}
              loading={inboxLoading}
              loadError={inboxError}
              categoryMismatch={selectedCategory !== appliedCategory}
              searchQuery={searchQuery}
              selectedCategory={selectedCategory}
              onSearchChange={handleSearchChange}
              onCategoryChange={handleCategoryChange}
              onRefresh={() => void refreshMessages(searchQuery, selectedCategory)}
              onDelete={handleDeleteMessage}
              onClearAll={handleClearMessages}
            />
          </div>

          <div
            id="mas-panel-filter"
            role="tabpanel"
            aria-labelledby="mas-tab-filter"
            hidden={activeTab !== 'filter'}
            class="mas-tabpanel"
            data-testid="mas-panel-filter"
          >
            <MobileAssistantSmsFilterSection
              config={filterConfig}
              saving={savingFilter}
              disabled={!filterLoaded}
              notice={filterNotice}
              androidSynced={androidSynced}
              platform={platform}
              onSave={handleSaveFilter}
            />
          </div>

          <div
            id="mas-panel-setup"
            role="tabpanel"
            aria-labelledby="mas-tab-setup"
            hidden={activeTab !== 'setup'}
            class="mas-tabpanel"
            data-testid="mas-panel-setup"
          >
            <MobileAssistantSmsIphoneSection
              webhooks={webhooks}
              platform={platform}
              onCreate={handleCreateWebhook}
              onUpdate={handleUpdateWebhook}
              onRotate={handleRotateWebhook}
              onDelete={handleDeleteWebhook}
              onMessageReceived={() => void refreshMessages(searchQuery, selectedCategory)}
            />
          </div>
        </div>
      )}
    </div>
  );
}
