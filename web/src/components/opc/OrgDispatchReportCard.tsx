import type { ComponentChildren } from 'preact';
import { useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { DelegationSenderCard } from '@shared/agent-delegation-markers.js';
import {
  ORG_DISPATCH_DERIVED_BADGE,
  ORG_DISPATCH_STATUS,
  type OrgDispatchReportStatus,
  type ParsedOrgDispatchReportMessage,
} from '@shared/org-dispatches.js';
import type { OrgUnitRecord } from '@shared/org-units.js';
import { formatReadableSessionDisplayName } from '@shared/sanitize-project-name.js';
import { useOrgUnitsSnapshot } from '../../stores/org-units-store.js';
import { getOpcAppBridge } from '../../stores/opc-hub-store.js';
import { useMessageLineFold } from '../../util/message-fold.js';
import { ChatMarkdown } from '../ChatMarkdown.js';
import type { OrgDispatchInboundRichProps } from './OrgDispatchInboundCard.js';

const ORG_DISPATCH_REPORT_FOLD_LINE_LIMIT = 10;
const MAX_ORG_ANCESTOR_DEPTH = 32;

function mapReportStatusToBadge(status: OrgDispatchReportStatus): string {
  if (status === ORG_DISPATCH_STATUS.DISPATCHED) return ORG_DISPATCH_DERIVED_BADGE.IN_PROGRESS;
  return status;
}

export interface DirectDepartmentReplyMatchInput {
  senderServerId?: string | null;
  senderSessionName?: string | null;
  currentServerId?: string | null;
  currentSessionName?: string | null;
}

function matchUnitByServerAndSession(
  units: readonly OrgUnitRecord[],
  serverId: string,
  sessionName: string,
): OrgUnitRecord | null {
  for (const unit of units) {
    if (unit.headSessionKey?.trim() !== sessionName) continue;
    if (unit.headServerId?.trim() === serverId) {
      return unit;
    }
  }
  return null;
}

/**
 * Resolve a registered subordinate org unit for a direct same-server reply.
 * Strictly checks BOTH `(serverId, sessionName)` ownership AND upward hierarchy
 * (`currentUnit` must be a strict ancestor of `senderUnit`) so:
 * - Same-name sessions on other servers are never misattributed.
 * - Downward, lateral (sibling), and self-echo messages stay plain messages.
 */
export function resolveDirectDepartmentReplyUnit(
  units: readonly OrgUnitRecord[],
  input: DirectDepartmentReplyMatchInput,
): OrgUnitRecord | null {
  const cleanSenderServer = input.senderServerId?.trim() || '';
  const cleanSenderSession = input.senderSessionName?.trim() || '';
  const cleanCurrentServer = input.currentServerId?.trim() || '';
  const cleanCurrentSession = input.currentSessionName?.trim() || '';
  if (!cleanSenderServer || !cleanSenderSession || !cleanCurrentServer || !cleanCurrentSession) {
    return null;
  }
  if (units.length === 0) return null;
  if (cleanSenderServer === cleanCurrentServer && cleanSenderSession === cleanCurrentSession) {
    return null;
  }

  const senderUnit = matchUnitByServerAndSession(units, cleanSenderServer, cleanSenderSession);
  const currentUnit = matchUnitByServerAndSession(units, cleanCurrentServer, cleanCurrentSession);
  if (!senderUnit || !currentUnit || senderUnit.id === currentUnit.id) return null;

  const byId = new Map<string, OrgUnitRecord>();
  for (const u of units) byId.set(u.id, u);

  // Confirm `currentUnit` is a strict ancestor of `senderUnit` (upward direction only).
  let cursorId: string | null = senderUnit.parentId ?? null;
  const visited = new Set<string>([senderUnit.id]);
  let depth = 0;
  while (cursorId && depth < MAX_ORG_ANCESTOR_DEPTH) {
    if (cursorId === currentUnit.id) {
      return senderUnit;
    }
    if (visited.has(cursorId)) break;
    visited.add(cursorId);
    const parent = byId.get(cursorId);
    cursorId = parent?.parentId ?? null;
    depth += 1;
  }
  return null;
}

function findUnitJumpTarget(
  unit: OrgUnitRecord | null,
  fallbackServerId?: string | null,
  fallbackSessionKey?: string | null,
): { serverId: string; sessionKey: string } | null {
  const sessionKey = unit?.headSessionKey?.trim() || fallbackSessionKey?.trim() || '';
  const serverId = unit?.headServerId?.trim() || fallbackServerId?.trim() || '';
  if (!serverId || !sessionKey) return null;
  return { serverId, sessionKey };
}

/**
 * Shared upward report metadata strip (badge + resolved department name +
 * localized status pill + optional jump button) reused by both same-server
 * `OrgDispatchReportCard` and cross-server `CollabMessageCard`.
 */
export function OrgDispatchReportMetaRow({
  parsed,
  leadingSender,
  currentServerId,
  showJump = true,
}: {
  parsed: ParsedOrgDispatchReportMessage;
  leadingSender?: DelegationSenderCard | null;
  currentServerId?: string | null;
  showJump?: boolean;
}) {
  const { t } = useTranslation();
  const orgState = useOrgUnitsSnapshot(undefined, { autoFetch: false });

  const matchedUnit = useMemo(
    () => orgState.units.find((u) => u.id === parsed.fromUnitId) ?? null,
    [orgState.units, parsed.fromUnitId],
  );

  const deptDisplay = (
    matchedUnit?.name?.trim()
    || parsed.fromUnitName?.trim()
    || formatReadableSessionDisplayName({
      sessionName: leadingSender?.sessionName,
      label: leadingSender?.label,
      subFallbackLabel: t('quick_collab_approval.kind_sub'),
    })
    || t('opcHub.unknownDepartment')
  ).trim();

  const jumpTarget = showJump
    ? findUnitJumpTarget(matchedUnit, currentServerId, leadingSender?.sessionName)
    : null;
  const badgeKey = mapReportStatusToBadge(parsed.status);

  return (
    <div class={`opc-report-meta-row is-${badgeKey}`} data-testid="org-dispatch-report-meta" data-badge={badgeKey}>
      <div class="opc-report-card-header-left">
        <span class="opc-report-badge" data-testid="org-dispatch-report-badge">
          <svg
            class="opc-report-badge-icon"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M8 12.5v-9" />
            <path d="m4.5 7 3.5-3.5L11.5 7" />
          </svg>
          <span>{t('opcHub.reportCard.badge')}</span>
        </span>
        <span class="opc-report-sender" data-testid="org-dispatch-report-sender">
          {deptDisplay}
        </span>
      </div>
      <div class="opc-report-card-header-right">
        <span
          class={`opc-dispatch-status-badge is-${badgeKey}`}
          data-testid="org-dispatch-report-status"
        >
          {t(`opcHub.dispatchStatus.${badgeKey}`)}
        </span>
        {jumpTarget && (
          <button
            type="button"
            class="opc-btn opc-btn-ghost opc-btn-xs"
            data-testid="org-dispatch-report-jump-btn"
            onClick={() => getOpcAppBridge().jumpToSession?.(jumpTarget.serverId, jumpTarget.sessionKey)}
          >
            {t('opcHub.actions.openDepartmentChat')}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Shared protocol metadata grid & raw payload block reused inside the
 * collapsed details panel of both `OrgDispatchReportCard` and `CollabMessageCard`.
 */
export function OrgDispatchReportProtocolRows({
  parsed,
}: {
  parsed: ParsedOrgDispatchReportMessage;
}) {
  const { t } = useTranslation();
  return (
    <>
      <div class="opc-inbound-protocol-grid" data-testid="org-dispatch-report-protocol-meta">
        <div class="opc-inbound-protocol-row">
          <span class="opc-inbound-protocol-label">{t('opcHub.reportCard.dispatchIdLabel')}</span>
          <code>{parsed.dispatchId}</code>
        </div>
        <div class="opc-inbound-protocol-row">
          <span class="opc-inbound-protocol-label">{t('opcHub.reportCard.fromUnit')}</span>
          <code>{parsed.fromUnitId}</code>
        </div>
        <div class="opc-inbound-protocol-row">
          <span class="opc-inbound-protocol-label">{t('opcHub.reportCard.statusLabel')}</span>
          <code>{parsed.status}</code>
        </div>
        {parsed.taskId && (
          <div class="opc-inbound-protocol-row">
            <span class="opc-inbound-protocol-label">{t('opcHub.reportCard.taskIdLabel')}</span>
            <code>{parsed.taskId}</code>
          </div>
        )}
      </div>
      <div class="opc-inbound-protocol-raw-label">{t('opcHub.inboundCard.rawPayload')}</div>
      <pre class="opc-inbound-protocol-raw" data-testid="org-dispatch-report-protocol-raw">{parsed.raw}</pre>
    </>
  );
}

/**
 * Shared human-facing upward report body rendered by both same-server
 * `OrgDispatchReportCard` and cross-server `CollabMessageCard`.
 */
export function OrgDispatchReportBody({
  parsed,
  eventId,
  visible = true,
  showFoldToggle = true,
  showMetaRow = false,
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
  parsed: ParsedOrgDispatchReportMessage;
  eventId?: string;
  visible?: boolean;
  showFoldToggle?: boolean;
  /** Render the upward report badge, department name, and status pill (used inside CollabMessageCard). */
  showMetaRow?: boolean;
}) {
  const { t } = useTranslation();
  const summaryRef = useRef<HTMLDivElement>(null);
  const {
    shouldFold,
    measuring,
    folded,
    expanded,
    toggleExpanded,
  } = useMessageLineFold(
    summaryRef,
    parsed.summary,
    ORG_DISPATCH_REPORT_FOLD_LINE_LIMIT,
    visible,
    !parsed.summary,
  );

  return (
    <div class="opc-report-body">
      {showMetaRow && <OrgDispatchReportMetaRow parsed={parsed} showJump={false} />}
      <div class="opc-report-title" data-testid="org-dispatch-report-title">
        {parsed.title}
      </div>
      {parsed.summary && (
        <div
          class={`opc-report-details-wrap${shouldFold ? ' is-foldable' : ''}${folded ? ' is-folded' : ''}${measuring ? ' is-measuring' : ''}`}
        >
          <div
            ref={summaryRef}
            class={`opc-report-details${folded ? ' is-folded' : ''}${measuring ? ' is-measuring' : ''}`}
            data-testid="org-dispatch-report-summary"
          >
            <ChatMarkdown
              text={parsed.summary}
              cacheKey={eventId ? `org-dispatch-report:${eventId}` : undefined}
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
              class="chat-user-message-fold-toggle opc-report-fold-toggle"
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

export interface OrgDispatchReportCardProps extends OrgDispatchInboundRichProps {
  parsed: ParsedOrgDispatchReportMessage;
  leadingSender?: DelegationSenderCard | null;
  currentServerId?: string | null;
  eventId?: string;
  visible?: boolean;
  beforeFooter?: ComponentChildren;
  footerRight?: ComponentChildren;
}

/**
 * Structured upward department status report card for `[OrgDispatchReport]`
 * messages. Hides raw English protocol headers/footers inside a collapsed
 * disclosure and surfaces department name, localized status, summary, and jump.
 */
export function OrgDispatchReportCard({
  parsed,
  leadingSender,
  currentServerId,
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
}: OrgDispatchReportCardProps) {
  const { t } = useTranslation();
  const [protocolOpen, setProtocolOpen] = useState(false);

  const badgeKey = mapReportStatusToBadge(parsed.status);
  const safeIdSuffix = (eventId || parsed.dispatchId || 'report').replace(/[^a-zA-Z0-9_-]/gu, '-');
  const protocolId = `opc-report-protocol-${safeIdSuffix}`;

  return (
    <section
      class={`opc-report-card is-${badgeKey}`}
      data-testid="org-dispatch-report-card"
      data-badge={badgeKey}
      aria-label={t('opcHub.reportCard.badge')}
    >
      <header class="opc-report-card-header" data-copy-ignore="true">
        <OrgDispatchReportMetaRow
          parsed={parsed}
          leadingSender={leadingSender}
          currentServerId={currentServerId}
          showJump
        />
      </header>

      <OrgDispatchReportBody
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

      <footer class="opc-report-card-footer" data-copy-ignore="true">
        <button
          type="button"
          class="opc-inbound-protocol-toggle"
          data-testid="org-dispatch-report-protocol-toggle"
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
          data-testid="org-dispatch-report-protocol-panel"
          data-copy-ignore="true"
        >
          <OrgDispatchReportProtocolRows parsed={parsed} />
        </div>
      )}
    </section>
  );
}

export interface OrgDepartmentReplyCardProps extends OrgDispatchInboundRichProps {
  unit: OrgUnitRecord;
  text: string;
  currentServerId?: string | null;
  leadingSender?: DelegationSenderCard | null;
  eventId?: string;
  visible?: boolean;
  beforeFooter?: ComponentChildren;
  footerRight?: ComponentChildren;
}

/**
 * Clean upward reply card rendered for direct messages sent from a registered
 * subordinate org-unit session to its ancestor unit (e.g. Chairman's Office).
 */
export function OrgDepartmentReplyCard({
  unit,
  text,
  currentServerId,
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
}: OrgDepartmentReplyCardProps) {
  const { t } = useTranslation();
  const bodyRef = useRef<HTMLDivElement>(null);
  const {
    shouldFold,
    measuring,
    folded,
    expanded,
    toggleExpanded,
  } = useMessageLineFold(
    bodyRef,
    text,
    ORG_DISPATCH_REPORT_FOLD_LINE_LIMIT,
    visible,
    !text,
  );

  const jumpTarget = findUnitJumpTarget(unit, currentServerId, leadingSender?.sessionName);

  return (
    <section
      class="opc-report-card is-reply"
      data-testid="org-department-reply-card"
      aria-label={t('opcHub.reportCard.replyBadge')}
    >
      <header class="opc-report-card-header" data-copy-ignore="true">
        <div class="opc-report-card-header-left">
          <span class="opc-report-badge is-reply">
            <svg
              class="opc-report-badge-icon"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M6.5 4.5 3 8l3.5 3.5" />
              <path d="M3 8h7a3 3 0 0 1 3 3v1" />
            </svg>
            <span>{t('opcHub.reportCard.replyBadge')}</span>
          </span>
          <span class="opc-report-sender" data-testid="org-department-reply-sender">
            {unit.name}
          </span>
        </div>
        {jumpTarget && (
          <button
            type="button"
            class="opc-btn opc-btn-ghost opc-btn-xs"
            data-testid="org-department-reply-jump-btn"
            onClick={() => getOpcAppBridge().jumpToSession?.(jumpTarget.serverId, jumpTarget.sessionKey)}
          >
            {t('opcHub.actions.openDepartmentChat')}
          </button>
        )}
      </header>

      <div class="opc-report-body">
        <div
          class={`opc-report-details-wrap${shouldFold ? ' is-foldable' : ''}${folded ? ' is-folded' : ''}${measuring ? ' is-measuring' : ''}`}
        >
          <div
            ref={bodyRef}
            class={`opc-report-details${folded ? ' is-folded' : ''}${measuring ? ' is-measuring' : ''}`}
            data-testid="org-department-reply-body"
          >
            <ChatMarkdown
              text={text}
              cacheKey={eventId ? `org-dept-reply:${eventId}` : undefined}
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
          {shouldFold && (
            <button
              type="button"
              class="chat-user-message-fold-toggle opc-report-fold-toggle"
              data-copy-ignore="true"
              aria-expanded={expanded}
              onClick={toggleExpanded}
            >
              {expanded ? t('chat.user_message_collapse') : t('chat.user_message_expand')}
            </button>
          )}
        </div>
      </div>

      {beforeFooter}
      {footerRight && (
        <footer class="opc-report-card-footer is-end" data-copy-ignore="true">
          <span class="chat-user-footer-right">{footerRight}</span>
        </footer>
      )}
    </section>
  );
}

export interface OrgDepartmentReplySlotProps extends OrgDispatchInboundRichProps {
  leadingSender?: DelegationSenderCard | null;
  currentServerId?: string | null;
  currentSessionName?: string | null;
  proseText: string;
  eventId?: string;
  visible?: boolean;
  beforeFooter?: ComponentChildren;
  footerRight?: ComponentChildren;
  trailingReplyCard?: ComponentChildren;
  renderFallback: () => ComponentChildren;
}

/**
 * Passive org-unit reply matcher keeping `ChatView.tsx` thin and avoiding
 * root-level hooks or fetches per message bubble. Never falls back to raw
 * delegation protocol text when prose is empty, and preserves trailing reply
 * instruction cards when rendered as a department reply.
 */
export function OrgDepartmentReplySlot({
  leadingSender,
  currentServerId,
  currentSessionName,
  proseText,
  eventId,
  visible = true,
  beforeFooter,
  footerRight,
  trailingReplyCard,
  renderFallback,
  ...richProps
}: OrgDepartmentReplySlotProps) {
  const orgState = useOrgUnitsSnapshot(undefined, { autoFetch: false });
  const unit = useMemo(
    () => resolveDirectDepartmentReplyUnit(orgState.units, {
      senderServerId: currentServerId,
      senderSessionName: leadingSender?.sessionName,
      currentServerId,
      currentSessionName,
    }),
    [currentServerId, currentSessionName, leadingSender?.sessionName, orgState.units],
  );
  const body = proseText.trim();
  if (!unit || !body) {
    return <>{renderFallback()}</>;
  }
  return (
    <>
      <OrgDepartmentReplyCard
        unit={unit}
        text={body}
        currentServerId={currentServerId}
        leadingSender={leadingSender}
        eventId={eventId}
        visible={visible}
        beforeFooter={beforeFooter}
        footerRight={footerRight}
        {...richProps}
      />
      {trailingReplyCard}
    </>
  );
}
