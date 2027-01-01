import type { ComponentChildren } from 'preact';
import { useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { DelegationSenderCard } from '@shared/agent-delegation-markers.js';
import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import {
  deriveOrgDispatchDisplayState,
  type ParsedOrgDispatchDeliveryMessage,
} from '@shared/org-dispatches.js';
import { formatReadableSessionDisplayName } from '@shared/sanitize-project-name.js';
import { useOrgDispatches } from '../../stores/org-dispatches-store.js';
import { useOrgUnitsSnapshot } from '../../stores/org-units-store.js';
import { useMessageLineFold } from '../../util/message-fold.js';
import type { ChatPathDownloadHandler } from '../../chat-path-actions.js';
import type { ChatLocalImagePreviewLoader } from '../ChatLocalImagePreview.js';
import type { ChatLocalWebPreviewOpenHandler } from '../ChatLoopbackLink.js';
import { ChatMarkdown } from '../ChatMarkdown.js';

const ORG_DISPATCH_DETAILS_FOLD_LINE_LIMIT = 10;

export interface OrgDispatchInboundRichProps {
  onPathClick?: (p: string) => void;
  onCloudDocClick?: (docId: string) => void;
  onRemoteDesktopClick?: (targetId: string) => void;
  onRemoteDesktopQuote?: (text: string) => void;
  onCollabJump?: (target: CollabJumpTarget) => void;
  onUrlClick?: (url: string) => void;
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
}

export interface OrgDispatchInboundCardProps extends OrgDispatchInboundRichProps {
  parsed: ParsedOrgDispatchDeliveryMessage;
  leadingSender?: DelegationSenderCard | null;
  eventId?: string;
  visible?: boolean;
  beforeFooter?: ComponentChildren;
  footerRight?: ComponentChildren;
}

/**
 * Shared human-facing task card body for inbound cross-department dispatches
 * (used by both same-server `OrgDispatchInboundCard` and cross-server
 * `CollabMessageCard` so both paths hide raw envelopes and receipt boilerplate).
 */
export function OrgDispatchInboundBody({
  parsed,
  eventId,
  visible = true,
  showFoldToggle = true,
  onPathClick,
  onCloudDocClick,
  onRemoteDesktopClick,
  onRemoteDesktopQuote,
  onCollabJump,
  onUrlClick,
  onDownload,
  onHtmlPreview,
  onImagePreview,
  onOpenLocalWebPreview,
}: OrgDispatchInboundRichProps & {
  parsed: ParsedOrgDispatchDeliveryMessage;
  eventId?: string;
  visible?: boolean;
  showFoldToggle?: boolean;
}) {
  const { t } = useTranslation();
  const detailsRef = useRef<HTMLDivElement>(null);
  const {
    shouldFold,
    measuring,
    folded,
    expanded,
    toggleExpanded,
  } = useMessageLineFold(
    detailsRef,
    parsed.details,
    ORG_DISPATCH_DETAILS_FOLD_LINE_LIMIT,
    visible,
    !parsed.details,
  );

  return (
    <div class="opc-inbound-body">
      <div class="opc-inbound-title" data-testid="org-dispatch-inbound-title">
        {parsed.title}
      </div>
      {parsed.details && (
        <div
          class={`opc-inbound-details-wrap${shouldFold ? ' is-foldable' : ''}${folded ? ' is-folded' : ''}${measuring ? ' is-measuring' : ''}`}
        >
          <div
            ref={detailsRef}
            class={`opc-inbound-details${folded ? ' is-folded' : ''}${measuring ? ' is-measuring' : ''}`}
            data-testid="org-dispatch-inbound-details"
          >
            <ChatMarkdown
              text={parsed.details}
              cacheKey={eventId ? `org-dispatch:${eventId}` : undefined}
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
          {showFoldToggle && shouldFold && (
            <button
              type="button"
              class="chat-user-message-fold-toggle opc-inbound-fold-toggle"
              data-copy-ignore="true"
              aria-expanded={expanded}
              onClick={toggleExpanded}
            >
              {expanded ? t('chat.user_message_collapse') : t('chat.user_message_expand')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Clean human-facing inbound task card for department chat windows.
 * Hides `<!-- IMCODES_ORG_DISPATCH_START ... -->`, raw JSON, `Task:`/`Details:`
 * prefixes, and agent receipt boilerplate by default while keeping protocol
 * metadata inspectable inside a collapsed footer disclosure.
 */
export function OrgDispatchInboundCard({
  parsed,
  leadingSender,
  eventId,
  visible = true,
  beforeFooter,
  footerRight,
  onPathClick,
  onCloudDocClick,
  onRemoteDesktopClick,
  onRemoteDesktopQuote,
  onCollabJump,
  onUrlClick,
  onDownload,
  onHtmlPreview,
  onImagePreview,
  onOpenLocalWebPreview,
}: OrgDispatchInboundCardProps) {
  const { t } = useTranslation();
  const [protocolOpen, setProtocolOpen] = useState(false);

  // Passively subscribe without triggering network fetches per chat bubble.
  const orgState = useOrgUnitsSnapshot(undefined, { autoFetch: false });
  const dispatchState = useOrgDispatches({ autoFetch: false });

  const matchedDispatch = useMemo(() => (
    dispatchState.dispatches.find(
      (d) => d.dispatchId === parsed.envelope.orgDispatchId && d.targetUnitId === parsed.envelope.toUnitId,
    ) ?? null
  ), [dispatchState.dispatches, parsed.envelope.orgDispatchId, parsed.envelope.toUnitId]);

  const fromUnitName = useMemo(() => {
    const unitId = parsed.envelope.fromUnitId ?? matchedDispatch?.fromUnitId ?? null;
    if (unitId) {
      const unit = orgState.units.find((u) => u.id === unitId);
      if (unit?.name?.trim()) return unit.name.trim();
    }
    if (matchedDispatch?.fromUnitName?.trim()) return matchedDispatch.fromUnitName.trim();
    if (leadingSender?.label?.trim()) return leadingSender.label.trim();
    return null;
  }, [leadingSender?.label, matchedDispatch?.fromUnitId, matchedDispatch?.fromUnitName, orgState.units, parsed.envelope.fromUnitId]);

  const senderDisplay = fromUnitName
    || formatReadableSessionDisplayName({
      sessionName: leadingSender?.sessionName,
      label: leadingSender?.label,
      subFallbackLabel: t('quick_collab_approval.kind_sub'),
    })
    || null;

  const displayState = matchedDispatch ? deriveOrgDispatchDisplayState(matchedDispatch) : null;
  const safeIdSuffix = (eventId || parsed.envelope.orgDispatchId || 'dispatch').replace(/[^a-zA-Z0-9_-]/gu, '-');
  const protocolId = `opc-inbound-protocol-${safeIdSuffix}`;

  return (
    <section
      class={`opc-inbound-card${displayState ? ` is-${displayState.badge}` : ''}`}
      data-testid="org-dispatch-inbound-card"
      data-badge={displayState?.badge}
      aria-label={t('opcHub.inboundCard.badge')}
    >
      <header class="opc-inbound-card-header" data-copy-ignore="true">
        <div class="opc-inbound-card-header-left">
          <span class="opc-inbound-badge">
            <svg
              class="opc-inbound-badge-icon"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
              <path d="M5.5 6h5" />
              <path d="M5.5 9h3.5" />
            </svg>
            <span>{t('opcHub.inboundCard.badge')}</span>
          </span>
          {senderDisplay && (
            <span class="opc-inbound-sender" data-testid="org-dispatch-inbound-sender">
              {t('opcHub.inboundCard.fromLabel', { sender: senderDisplay })}
            </span>
          )}
        </div>
        {displayState && (
          <span
            class={`opc-dispatch-status-badge is-${displayState.badge}`}
            data-testid="org-dispatch-inbound-status"
          >
            {t(`opcHub.dispatchStatus.${displayState.badge}`)}
          </span>
        )}
      </header>

      <OrgDispatchInboundBody
        parsed={parsed}
        eventId={eventId}
        visible={visible}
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

      {beforeFooter}

      <footer class="opc-inbound-card-footer" data-copy-ignore="true">
        <button
          type="button"
          class="opc-inbound-protocol-toggle"
          data-testid="org-dispatch-inbound-protocol-toggle"
          data-copy-ignore="true"
          aria-expanded={protocolOpen}
          aria-controls={protocolId}
          onClick={() => setProtocolOpen((v) => !v)}
        >
          <span>{protocolOpen ? t('opcHub.inboundCard.hideProtocol') : t('opcHub.inboundCard.showProtocol')}</span>
          <svg
            class={`opc-inbound-chevron${protocolOpen ? ' is-expanded' : ''}`}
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
        {footerRight && <span class="chat-user-footer-right">{footerRight}</span>}
      </footer>

      {protocolOpen && (
        <div
          id={protocolId}
          class="opc-inbound-protocol-panel"
          data-testid="org-dispatch-inbound-protocol-panel"
          data-copy-ignore="true"
        >
          <div class="opc-inbound-protocol-grid">
            <div class="opc-inbound-protocol-row">
              <span class="opc-inbound-protocol-label">{t('opcHub.inboundCard.dispatchId')}</span>
              <code>{parsed.envelope.orgDispatchId}</code>
            </div>
            {parsed.envelope.fromUnitId && (
              <div class="opc-inbound-protocol-row">
                <span class="opc-inbound-protocol-label">{t('opcHub.inboundCard.fromUnit')}</span>
                <code>{parsed.envelope.fromUnitId}</code>
              </div>
            )}
            <div class="opc-inbound-protocol-row">
              <span class="opc-inbound-protocol-label">{t('opcHub.inboundCard.toUnit')}</span>
              <code>{parsed.envelope.toUnitId}</code>
            </div>
            {parsed.envelope.replyTo && (
              <div class="opc-inbound-protocol-row">
                <span class="opc-inbound-protocol-label">{t('opcHub.inboundCard.replyTo')}</span>
                <code>{parsed.envelope.replyTo}</code>
              </div>
            )}
            {leadingSender?.sessionName && (
              <div class="opc-inbound-protocol-row">
                <span class="opc-inbound-protocol-label">{t('opcHub.inboundCard.senderSession')}</span>
                <code>{leadingSender.sessionName}</code>
              </div>
            )}
          </div>
          <div class="opc-inbound-protocol-raw-label">{t('opcHub.inboundCard.rawPayload')}</div>
          <pre class="opc-inbound-protocol-raw">{parsed.raw}</pre>
        </div>
      )}
    </section>
  );
}
