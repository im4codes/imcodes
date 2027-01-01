import { useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import {
  formatQuickCollabAliasDisplayName,
  formatQuickCollabSessionDisplayName,
  type ParsedQuickCollabInboundMessage,
} from '@shared/quick-collab-agents.js';
import type { ChatLocalImagePreviewLoader } from './ChatLocalImagePreview.js';
import type { ChatPathDownloadHandler } from '../chat-path-actions.js';
import { parseTimelineDisplayText } from '../timeline-display-text.js';
import { formatChatDateTime, resolveI18nLocale } from '../util/chat-datetime.js';
import { useMessageLineFold } from '../util/message-fold.js';
import { ChatMarkdown } from './ChatMarkdown.js';
import type { ChatLocalWebPreviewOpenHandler } from './ChatLoopbackLink.js';

const QUICK_COLLAB_INBOUND_COLLAPSE_LINE_LIMIT = 10;

export interface QuickCollabInboundCardProps {
  message: ParsedQuickCollabInboundMessage;
  eventId?: string;
  ts?: number;
  visible?: boolean;
  onCollabJump?: (target: CollabJumpTarget) => void;
  onPathClick?: (p: string) => void;
  onCloudDocClick?: (docId: string) => void;
  onRemoteDesktopClick?: (targetId: string) => void;
  onRemoteDesktopQuote?: (text: string) => void;
  onUrlClick?: (url: string) => void;
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
}

export function QuickCollabInboundCard({
  message,
  eventId,
  ts,
  visible = true,
  onCollabJump,
  onPathClick,
  onCloudDocClick,
  onRemoteDesktopClick,
  onRemoteDesktopQuote,
  onUrlClick,
  onDownload,
  onHtmlPreview,
  onImagePreview,
  onOpenLocalWebPreview,
}: QuickCollabInboundCardProps) {
  const { t, i18n } = useTranslation();
  const locale = resolveI18nLocale(i18n);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  const jumpTarget: CollabJumpTarget = {
    serverId: message.fromServerId,
    sessionName: message.fromSessionKey,
    serverName: message.fromServerName,
    requireOnline: true,
  };
  const subFallbackLabel = t('quick_collab_approval.kind_sub');
  const visibleFromAlias = formatQuickCollabSessionDisplayName(
    message.fromSessionKey,
    message.fromSessionAlias,
    null,
    subFallbackLabel,
    message.fromServerId,
  );
  const visibleToAlias = formatQuickCollabAliasDisplayName(
    message.toAlias,
    { subFallbackLabel },
  );
  const visibleFromServerName = message.fromServerName?.trim() && message.fromServerName.trim() !== message.fromServerId
    ? message.fromServerName.trim()
    : '';
  const jumpDisplayLabel = [
    visibleFromServerName,
    visibleFromAlias,
  ].filter((part): part is string => typeof part === 'string' && part.length > 0).join(' · ');
  const canJump = Boolean(onCollabJump && message.fromServerId && message.fromSessionKey);

  const displayBody = parseTimelineDisplayText(message.body);
  const {
    shouldFold,
    measuring,
    folded,
    expanded,
    toggleExpanded,
  } = useMessageLineFold(bodyRef, displayBody, QUICK_COLLAB_INBOUND_COLLAPSE_LINE_LIMIT, visible);

  const safeIdSuffix = (eventId || message.correlationId || 'qc').replace(/[^a-zA-Z0-9_-]/gu, '-');
  const detailsId = `quick-collab-inbound-details-${safeIdSuffix}`;
  const hasTime = typeof ts === 'number' && Number.isFinite(ts) && ts > 0;

  return (
    <section
      class="chat-collab-card chat-quick-collab-inbound-card"
      aria-label={t('quick_collab.inbound_aria', { source: jumpDisplayLabel || message.fromServerName })}
    >
      <header class="chat-collab-card-header" data-copy-ignore="true">
        <div class="chat-quick-collab-inbound-header-left">
          <span class="chat-collab-card-badge">
            <svg
              class="chat-collab-card-badge-icon"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect x="2" y="2.5" width="5" height="4.5" rx="1" />
              <rect x="9" y="9" width="5" height="4.5" rx="1" />
              <path d="M7 4.75h2.75a1.75 1.75 0 0 1 1.75 1.75V9" />
              <path d="M9 11.25H6.25A1.75 1.75 0 0 1 4.5 9.5V7" />
            </svg>
            <span>{t('quick_collab.inbound_badge')}</span>
          </span>
          {visibleToAlias && (
            <span class="chat-quick-collab-inbound-target">
              → @{visibleToAlias}
            </span>
          )}
          {message.isAll && (
            <span class="chat-quick-collab-inbound-all">@all</span>
          )}
        </div>
        <button
          type="button"
          class="chat-collab-card-jump"
          disabled={!canJump}
          aria-disabled={canJump ? undefined : 'true'}
          title={canJump
            ? t('collab.card.jump_title', { target: jumpDisplayLabel })
            : t('collab.card.jump_unavailable')}
          onClick={() => {
            if (canJump) onCollabJump?.(jumpTarget);
          }}
        >
          <span class="chat-collab-card-jump-label">{jumpDisplayLabel}</span>
          <svg
            class="chat-collab-card-jump-icon"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M6.5 3.5h6v6" />
            <path d="M12.5 3.5 5.5 10.5" />
          </svg>
        </button>
      </header>

      {displayBody && (
        <div
          class={`chat-collab-card-body-wrap${shouldFold ? ' is-foldable' : ''}${folded ? ' is-folded' : ''}${measuring ? ' is-measuring' : ''}`}
        >
          <div
            ref={bodyRef}
            class={`chat-collab-card-body${folded ? ' is-folded' : ''}${measuring ? ' is-measuring' : ''}`}
          >
            <ChatMarkdown
              text={displayBody}
              cacheKey={eventId ? `qc-inbound:${eventId}` : undefined}
              onPathClick={onPathClick}
              onCloudDocClick={onCloudDocClick}
              onRemoteDesktopClick={onRemoteDesktopClick}
              onRemoteDesktopQuote={onRemoteDesktopQuote}
              onCollabJump={onCollabJump}
              onUrlClick={onUrlClick}
              onDownload={onDownload}
              onHtmlPreview={onHtmlPreview}
              onImagePreview={onImagePreview}
              onOpenLocalWebPreview={onOpenLocalWebPreview}
            />
          </div>
        </div>
      )}

      <footer class="chat-collab-card-footer" data-copy-ignore="true">
        <div class="chat-collab-card-footer-actions">
          {shouldFold && (
            <button
              type="button"
              class="chat-user-message-fold-toggle"
              data-copy-ignore="true"
              aria-expanded={expanded}
              onClick={toggleExpanded}
            >
              {expanded ? t('chat.user_message_collapse') : t('chat.user_message_expand')}
            </button>
          )}
          <button
            type="button"
            class="chat-collab-card-toggle"
            data-copy-ignore="true"
            aria-expanded={detailsOpen}
            aria-controls={detailsId}
            onClick={() => setDetailsOpen((value) => !value)}
          >
            <span>{detailsOpen ? t('collab.card.hide_details') : t('collab.card.show_details')}</span>
            <svg
              class={`chat-collab-card-chevron${detailsOpen ? ' is-expanded' : ''}`}
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="m6 4 4 4-4 4" />
            </svg>
          </button>
        </div>
        {hasTime && (
          <div class="chat-bubble-time">
            {formatChatDateTime(ts, Date.now(), locale)}
          </div>
        )}
      </footer>

      {detailsOpen && (
        <div id={detailsId} class="chat-collab-card-details" data-copy-ignore="true">
          <div class="chat-collab-card-detail-grid">
            <div class="chat-collab-card-detail-row">
              <span class="chat-collab-card-detail-label">{t('collab.card.detail_server_id')}</span>
              <code>{message.fromServerId}</code>
            </div>
            <div class="chat-collab-card-detail-row">
              <span class="chat-collab-card-detail-label">{t('collab.card.detail_session')}</span>
              <code>{message.fromSessionKey}</code>
            </div>
            <div class="chat-collab-card-detail-row">
              <span class="chat-collab-card-detail-label">{t('quick_collab.detail_to')}</span>
              <code>@{message.toAlias}</code>
            </div>
            <div class="chat-collab-card-detail-row">
              <span class="chat-collab-card-detail-label">{t('collab.card.detail_correlation_id')}</span>
              <code>{message.correlationId}</code>
            </div>
            {message.threadId && (
              <div class="chat-collab-card-detail-row">
                <span class="chat-collab-card-detail-label">{t('quick_collab.detail_thread_id')}</span>
                <code>{message.threadId}</code>
              </div>
            )}
            {message.hostServerId && message.hostSessionKey && (
              <div class="chat-collab-card-detail-row">
                <span class="chat-collab-card-detail-label">{t('quick_collab.detail_host')}</span>
                <code>{message.hostAlias ? `@${message.hostAlias} ` : ''}({message.hostServerId} / {message.hostSessionKey})</code>
              </div>
            )}
            {message.rosterLines && message.rosterLines.length > 0 && (
              <div class="chat-collab-card-detail-row">
                <span class="chat-collab-card-detail-label">{t('quick_collab.detail_roster')}</span>
                <span class="chat-collab-card-detail-text">{message.rosterLines.join('\n')}</span>
              </div>
            )}
            {message.hostContextLines && message.hostContextLines.length > 0 && (
              <div class="chat-collab-card-detail-row">
                <span class="chat-collab-card-detail-label">{t('quick_collab.detail_host_context')}</span>
                <span class="chat-collab-card-detail-text">{message.hostContextLines.join('\n')}</span>
              </div>
            )}
            {message.recentContextLines && message.recentContextLines.length > 0 && (
              <div class="chat-collab-card-detail-row">
                <span class="chat-collab-card-detail-label">{t('quick_collab.detail_recent_context')}</span>
                <span class="chat-collab-card-detail-text">{message.recentContextLines.join('\n')}</span>
              </div>
            )}
          </div>
          <div class="chat-collab-card-raw-label">{t('collab.card.detail_raw_envelope')}</div>
          <pre class="chat-collab-card-raw">{message.rawEnvelope}</pre>
        </div>
      )}
    </section>
  );
}
