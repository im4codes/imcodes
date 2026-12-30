import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'preact/hooks';
import {
  RECENT_TOPIC_SCOPE_LIST,
  RECENT_TOPIC_SCOPES,
  type RecentTopicRecord,
} from '@shared/recent-topics.js';
import { useVerticalResize } from '../hooks/useVerticalResize.js';
import {
  getRecentTopicsState,
  refreshRecentTopics,
  registerRecentTopicsPanelVisibility,
  removeRecentTopic,
  setRecentTopicsAuthScope,
  setRecentTopicsCollapsed,
  setRecentTopicsHeight,
  setRecentTopicsScope,
  subscribeRecentTopicsStore,
  togglePinRecentTopic,
  toggleRecentTopicsPanel,
  type RecentTopicsState,
} from '../recent-topics-store.js';

function useRecentTopicsSnapshot(): RecentTopicsState {
  const [snap, setSnap] = useState<RecentTopicsState>(getRecentTopicsState);
  useEffect(() => {
    const unsubscribe = subscribeRecentTopicsStore(setSnap);
    setSnap(getRecentTopicsState());
    return unsubscribe;
  }, []);
  return snap;
}

export function RecentTopicsGlyphIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.9"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

/**
 * Leaf toggle button subscribed directly to the external Recent Topics store
 * so open/collapse/count updates never re-render the root `App()`.
 */
export function RecentTopicsToggleButton({
  className = 'btn',
  testId = 'recent-topics-toggle-btn',
  size = 15,
}: {
  className?: string;
  testId?: string;
  size?: number;
}) {
  const { t } = useTranslation();
  const snap = useRecentTopicsSnapshot();
  const active = snap.panelOpen && !snap.collapsed;
  return (
    <button
      type="button"
      class={`${className}${active ? ' active' : ''}`}
      data-testid={testId}
      title={t('recentTopics.toggle')}
      aria-label={t('recentTopics.toggle')}
      aria-pressed={active}
      onClick={() => toggleRecentTopicsPanel()}
    >
      <RecentTopicsGlyphIcon size={size} />
    </button>
  );
}

function formatRelativeTime(timestamp: number, nowMs: number, t: (key: string, opts?: Record<string, unknown>) => string): string {
  const diffMs = Math.max(0, nowMs - timestamp);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return t('recentTopics.time.justNow');
  if (minutes < 60) return t('recentTopics.time.minutesAgo', { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('recentTopics.time.hoursAgo', { count: hours });
  const days = Math.floor(hours / 24);
  return t('recentTopics.time.daysAgo', { count: days });
}

function formatSourceLabel(topic: RecentTopicRecord): string {
  const server = topic.serverName?.trim() || topic.serverId || '—';
  const session = topic.mainSessionLabel?.trim() || topic.sessionName?.trim() || topic.mainSessionName?.trim() || '—';
  return `${server} · ${session}`;
}

export interface RecentTopicsPanelProps {
  authUserId: string | null;
  authBaseUrl?: string | null;
  selectedServerId: string | null;
  activeSessionName: string | null;
  visible?: boolean;
  onJumpTopic: (topic: RecentTopicRecord) => void;
  onQuoteTopic: (topic: RecentTopicRecord) => void;
  onAfterNavigate?: () => void;
}

export function RecentTopicsPanel({
  authUserId,
  authBaseUrl = null,
  selectedServerId,
  activeSessionName,
  visible = true,
  onJumpTopic,
  onQuoteTopic,
  onAfterNavigate,
}: RecentTopicsPanelProps) {
  const { t } = useTranslation();
  const snap = useRecentTopicsSnapshot();

  const resize = useVerticalResize({
    height: snap.height,
    minHeight: 120,
    onResize: setRecentTopicsHeight,
  });

  useEffect(() => {
    setRecentTopicsAuthScope(authUserId ? { userId: authUserId, baseUrl: authBaseUrl } : null);
  }, [authUserId, authBaseUrl]);

  useEffect(() => {
    if (!authUserId || !visible || !snap.panelOpen || snap.collapsed) return;
    const unregister = registerRecentTopicsPanelVisibility();
    void refreshRecentTopics({
      serverId: selectedServerId,
      sessionName: activeSessionName,
    });
    return unregister;
  }, [authUserId, visible, snap.panelOpen, snap.collapsed, snap.scope, snap.revision, selectedServerId, activeSessionName]);

  if (!authUserId || !snap.panelOpen) return null;

  const nowMs = snap.lastSyncedAt ?? Date.now();

  return (
    <section
      class={`recent-topics-panel${snap.collapsed ? ' is-collapsed' : ''}`}
      data-testid="recent-topics-panel"
      aria-label={t('recentTopics.title')}
    >
      <div class="recent-topics-header">
        <button
          type="button"
          class="recent-topics-title-btn"
          data-testid="recent-topics-collapse-btn"
          aria-expanded={!snap.collapsed}
          onClick={() => setRecentTopicsCollapsed(!snap.collapsed)}
        >
          <span class="recent-topics-chevron" aria-hidden="true">{snap.collapsed ? '▸' : '▾'}</span>
          <RecentTopicsGlyphIcon size={13} />
          <span class="recent-topics-title">{t('recentTopics.title')}</span>
          {snap.counts.total > 0 && (
            <span class="recent-topics-count" data-testid="recent-topics-count">{snap.counts.total}</span>
          )}
        </button>
        {!snap.collapsed && (
          <div class="recent-topics-header-actions">
            <button
              type="button"
              class="recent-topics-icon-btn"
              data-testid="recent-topics-refresh-btn"
              title={t('recentTopics.refresh')}
              aria-label={t('recentTopics.refresh')}
              disabled={snap.loading}
              onClick={() => void refreshRecentTopics({ serverId: selectedServerId, sessionName: activeSessionName, force: true })}
            >
              {snap.loading ? '…' : '↻'}
            </button>
          </div>
        )}
      </div>

      {!snap.collapsed && (
        <>
          <div class="recent-topics-controls">
            <div class="recent-topics-segmented" role="group" aria-label={t('recentTopics.scope.label')}>
              {RECENT_TOPIC_SCOPE_LIST.map((scope) => {
                const disabled = (scope === RECENT_TOPIC_SCOPES.SERVER && !selectedServerId)
                  || (scope === RECENT_TOPIC_SCOPES.SESSION && (!selectedServerId || !activeSessionName));
                return (
                  <button
                    key={scope}
                    type="button"
                    class={`recent-topics-seg-btn${snap.scope === scope ? ' is-active' : ''}`}
                    data-testid={`recent-topics-scope-${scope}`}
                    aria-pressed={snap.scope === scope}
                    disabled={disabled}
                    onClick={() => setRecentTopicsScope(scope)}
                  >
                    {t(`recentTopics.scope.${scope}`)}
                  </button>
                );
              })}
            </div>
          </div>

          <div class="recent-topics-body" style={{ height: `${resize.height}px` }}>
            {snap.error && (
              <div class="recent-topics-error" role="alert" data-testid="recent-topics-error">
                <span>{t('recentTopics.error')}</span>
                <button
                  type="button"
                  class="recent-topics-retry-btn"
                  onClick={() => void refreshRecentTopics({ serverId: selectedServerId, sessionName: activeSessionName, force: true })}
                >
                  {t('recentTopics.retry')}
                </button>
              </div>
            )}

            {!snap.error && snap.loading && snap.items.length === 0 && (
              <div class="recent-topics-empty" data-testid="recent-topics-loading">
                {t('recentTopics.loading')}
              </div>
            )}

            {!snap.error && !snap.loading && snap.items.length === 0 && (
              <div class="recent-topics-empty" data-testid="recent-topics-empty">
                {t('recentTopics.empty')}
              </div>
            )}

            {snap.items.length > 0 && (
              <ul class="recent-topics-list">
                {snap.items.map((topic) => {
                  const hasAnchor = Boolean(topic.endEventId || topic.startEventId || topic.endEventTs || topic.startEventTs);
                  return (
                    <li
                      key={topic.id}
                      class={`recent-topic-card is-status-${topic.status}${topic.pinned ? ' is-pinned' : ''}`}
                      data-testid={`recent-topic-card-${topic.id}`}
                    >
                      <button
                        type="button"
                        class="recent-topic-main-btn"
                        data-testid="recent-topic-jump-btn"
                        title={t('recentTopics.jumpHint')}
                        onClick={() => {
                          onJumpTopic(topic);
                          onAfterNavigate?.();
                        }}
                      >
                        <div class="recent-topic-row-top">
                          <span
                            class={`recent-topic-status-dot is-${topic.status}`}
                            aria-label={t(`recentTopics.status.${topic.status}`)}
                          />
                          <span class="recent-topic-title">{topic.title}</span>
                          {topic.pinned && (
                            <span class="recent-topic-pin-mark" aria-label={t('recentTopics.pinned')}>📌</span>
                          )}
                          <span class="recent-topic-time">
                            {formatRelativeTime(topic.updatedAt, nowMs, t)}
                          </span>
                        </div>
                        {topic.summary && (
                          <p class="recent-topic-summary">{topic.summary}</p>
                        )}
                        <div class="recent-topic-meta">
                          <span class="recent-topic-source">{formatSourceLabel(topic)}</span>
                          {topic.turnCount > 1 && (
                            <span class="recent-topic-badge" data-testid="recent-topic-turn-count">
                              {t('recentTopics.turnCount', { count: topic.turnCount })}
                            </span>
                          )}
                          {hasAnchor && (
                            <span class="recent-topic-badge" data-testid="recent-topic-anchor-badge">
                              {t('recentTopics.anchored')}
                            </span>
                          )}
                        </div>
                      </button>

                      <div class="recent-topic-actions">
                        <button
                          type="button"
                          class={`recent-topic-action-btn${topic.pinned ? ' is-active' : ''}`}
                          data-testid="recent-topic-pin-btn"
                          title={topic.pinned ? t('recentTopics.unpin') : t('recentTopics.pin')}
                          aria-label={topic.pinned ? t('recentTopics.unpin') : t('recentTopics.pin')}
                          onClick={() => void togglePinRecentTopic(topic)}
                        >
                          {topic.pinned ? t('recentTopics.unpin') : t('recentTopics.pin')}
                        </button>
                        <button
                          type="button"
                          class="recent-topic-action-btn"
                          data-testid="recent-topic-quote-btn"
                          title={t('recentTopics.quoteToCurrent')}
                          onClick={() => {
                            onQuoteTopic(topic);
                            onAfterNavigate?.();
                          }}
                        >
                          {t('recentTopics.quote')}
                        </button>
                        <button
                          type="button"
                          class="recent-topic-action-btn is-danger"
                          data-testid="recent-topic-delete-btn"
                          title={t('recentTopics.delete')}
                          aria-label={t('recentTopics.delete')}
                          onClick={() => void removeRecentTopic(topic.id)}
                        >
                          {t('recentTopics.delete')}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <div
            class="recent-topics-resize-handle"
            role="separator"
            aria-orientation="horizontal"
            aria-label={t('recentTopics.resize')}
            onMouseDown={resize.onMouseDown}
            onTouchStart={resize.onTouchStart}
          />
        </>
      )}
    </section>
  );
}
