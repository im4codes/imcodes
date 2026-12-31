import { useTranslation } from 'react-i18next';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  RECENT_TOPIC_LIMITS,
  RECENT_TOPIC_SCOPE_LIST,
  RECENT_TOPIC_SCOPES,
  type RecentTopicRecord,
} from '@shared/recent-topics.js';
import { useVerticalResize } from '../hooks/useVerticalResize.js';
import {
  getRecentTopicsState,
  loadMoreRecentTopics,
  refreshRecentTopics,
  registerRecentTopicsPanelVisibility,
  removeRecentTopic,
  setRecentTopicsAuthScope,
  setRecentTopicsCollapsed,
  setRecentTopicsHeight,
  setRecentTopicsQuery,
  setRecentTopicsScope,
  setRecentTopicsShowSummary,
  subscribeRecentTopicsStore,
  togglePinRecentTopic,
  toggleRecentTopicsPanel,
  type RecentTopicsState,
} from '../recent-topics-store.js';

const SEARCH_DEBOUNCE_MS = 200;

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

function PinActionIcon() {
  return (
    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 1 1 0 0 0 1-1V4a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v1a1 1 0 0 0 1 1 1 1 0 0 1 1 1z" />
    </svg>
  );
}

function QuoteActionIcon() {
  return (
    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z" />
      <path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z" />
    </svg>
  );
}

function DeleteActionIcon() {
  return (
    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </svg>
  );
}

function formatSourceLabel(topic: RecentTopicRecord): string {
  const server = topic.serverName?.trim() || topic.serverId || '—';
  const main = topic.mainSessionLabel?.trim() || topic.mainSessionName?.trim() || topic.sessionName?.trim() || '—';
  const sub = topic.subSessionLabel?.trim();
  const isSub = Boolean(sub) && topic.sessionName !== topic.mainSessionName;
  const session = isSub ? `${main} / ${sub}` : main;
  return `${server} · ${session}`;
}

function formatCompactTooltip(topic: RecentTopicRecord, jumpHint: string): string {
  const lines = [topic.title];
  if (topic.summary) lines.push(topic.summary);
  lines.push(jumpHint);
  return lines.join('\n');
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
  const [searchDraft, setSearchDraft] = useState(snap.query);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevSnapQueryRef = useRef(snap.query);

  const resize = useVerticalResize({
    height: snap.height,
    minHeight: 120,
    onResize: setRecentTopicsHeight,
  });

  useEffect(() => {
    const changed = setRecentTopicsAuthScope(
      authUserId ? { userId: authUserId, baseUrl: authBaseUrl } : null,
    );
    const committedQuery = getRecentTopicsState().query;
    if (changed) {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      prevSnapQueryRef.current = committedQuery;
      setSearchDraft(committedQuery);
      return;
    }
    if (!debounceRef.current) {
      prevSnapQueryRef.current = committedQuery;
      setSearchDraft(committedQuery);
    }
  }, [authUserId, authBaseUrl]);

  useEffect(() => {
    const prev = prevSnapQueryRef.current;
    prevSnapQueryRef.current = snap.query;
    if (prev === snap.query) return;
    if (snap.query === '') {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      setSearchDraft('');
      return;
    }
    if (!debounceRef.current) {
      setSearchDraft(snap.query);
    }
  }, [snap.query]);

  useEffect(() => () => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
  }, []);

  const handleSearchInput = (nextRaw: string) => {
    const clamped = nextRaw.slice(0, RECENT_TOPIC_LIMITS.MAX_QUERY_CHARS);
    setSearchDraft(clamped);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      setRecentTopicsQuery(clamped);
    }, SEARCH_DEBOUNCE_MS);
  };

  const handleSearchClear = () => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    setSearchDraft('');
    setRecentTopicsQuery('');
  };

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
            <div class="recent-topics-search-wrap">
              <input
                type="search"
                class="recent-topics-search-input"
                data-testid="recent-topics-search-input"
                maxLength={RECENT_TOPIC_LIMITS.MAX_QUERY_CHARS}
                value={searchDraft}
                placeholder={t('recentTopics.searchPlaceholder')}
                aria-label={t('recentTopics.searchPlaceholder')}
                onInput={(e) => handleSearchInput((e.currentTarget as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && (searchDraft || snap.query)) {
                    e.preventDefault();
                    handleSearchClear();
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    if (debounceRef.current) {
                      clearTimeout(debounceRef.current);
                      debounceRef.current = null;
                    }
                    setRecentTopicsQuery(searchDraft);
                  }
                }}
              />
              {(searchDraft.length > 0 || snap.query.length > 0) && (
                <button
                  type="button"
                  class="recent-topics-search-clear"
                  data-testid="recent-topics-search-clear"
                  title={t('recentTopics.searchClear')}
                  aria-label={t('recentTopics.searchClear')}
                  onClick={handleSearchClear}
                >
                  ×
                </button>
              )}
            </div>
            <label
              class="recent-topics-summary-toggle"
              title={t('recentTopics.showSummaryHint')}
            >
              <input
                type="checkbox"
                data-testid="recent-topics-summary-toggle"
                checked={snap.showSummary}
                onChange={(e) => setRecentTopicsShowSummary((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>{t('recentTopics.showSummary')}</span>
            </label>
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
              <div
                class="recent-topics-empty"
                data-testid={snap.query ? 'recent-topics-search-empty' : 'recent-topics-empty'}
              >
                {t(snap.query ? 'recentTopics.searchEmpty' : 'recentTopics.empty')}
              </div>
            )}

            {snap.items.length > 0 && (
              <ul class={`recent-topics-list${snap.showSummary ? ' is-summary' : ' is-compact'}`}>
                {snap.items.map((topic) => {
                  const hasAnchor = Boolean(topic.endEventId || topic.startEventId || topic.endEventTs || topic.startEventTs);
                  const compactMode = !snap.showSummary;
                  return (
                    <li
                      key={topic.id}
                      class={`recent-topic-card is-status-${topic.status}${topic.pinned ? ' is-pinned' : ''}${compactMode ? ' is-compact' : ' is-summary'}`}
                      data-testid={`recent-topic-card-${topic.id}`}
                    >
                      <button
                        type="button"
                        class="recent-topic-main-btn"
                        data-testid="recent-topic-jump-btn"
                        title={compactMode ? formatCompactTooltip(topic, t('recentTopics.jumpHint')) : t('recentTopics.jumpHint')}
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
                          {!compactMode && topic.pinned && (
                            <span class="recent-topic-pin-mark" aria-label={t('recentTopics.pinned')}>
                              <PinActionIcon />
                            </span>
                          )}
                          {!compactMode && (
                            <span class="recent-topic-time">
                              {formatRelativeTime(topic.updatedAt, nowMs, t)}
                            </span>
                          )}
                        </div>
                        {!compactMode && topic.summary && (
                          <p class="recent-topic-summary">{topic.summary}</p>
                        )}
                        {!compactMode && (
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
                        )}
                      </button>

                      <div class="recent-topic-actions">
                        <button
                          type="button"
                          class={`recent-topic-action-btn${topic.pinned ? ' is-active' : ''}`}
                          data-testid="recent-topic-pin-btn"
                          title={topic.pinned ? t('recentTopics.unpin') : t('recentTopics.pin')}
                          aria-label={topic.pinned ? t('recentTopics.unpin') : t('recentTopics.pin')}
                          aria-pressed={topic.pinned}
                          onClick={() => void togglePinRecentTopic(topic)}
                        >
                          <PinActionIcon />
                        </button>
                        <button
                          type="button"
                          class="recent-topic-action-btn"
                          data-testid="recent-topic-quote-btn"
                          title={t('recentTopics.quoteToCurrent')}
                          aria-label={t('recentTopics.quoteToCurrent')}
                          onClick={() => {
                            onQuoteTopic(topic);
                            onAfterNavigate?.();
                          }}
                        >
                          <QuoteActionIcon />
                        </button>
                        <button
                          type="button"
                          class="recent-topic-action-btn is-danger"
                          data-testid="recent-topic-delete-btn"
                          title={t('recentTopics.delete')}
                          aria-label={t('recentTopics.delete')}
                          onClick={() => void removeRecentTopic(topic.id)}
                        >
                          <DeleteActionIcon />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {snap.hasMore && (
              <button
                type="button"
                class="recent-topics-load-more-btn"
                data-testid="recent-topics-load-more-btn"
                disabled={snap.loadingMore || snap.loading}
                onClick={() => void loadMoreRecentTopics({ serverId: selectedServerId, sessionName: activeSessionName })}
              >
                {snap.loadingMore ? t('recentTopics.loadingMore') : t('recentTopics.loadMore')}
              </button>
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
