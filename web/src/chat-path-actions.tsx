import { createContext, h, type ComponentChildren } from 'preact';
import { useContext, useEffect } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { ChatMachinePresenceContext } from './chat-machine-presence.js';
import { resolveMachineReferenceMachine } from './remote-desktop-open.js';
import { canOpenMachineTerminal } from './controlled-node-terminal.js';
import { canOpenRemoteDesktopMachine } from './remote-desktop-profile.js';
import {
  chatPathHasFileExtension,
  findNonLocalReferenceRanges,
  hasExplicitLocalPathPrefix,
  isKnownBareFilename,
  isLikelyDomainPath,
  isLocalChatPath,
} from '@shared/chat-local-path.js';
import { formatCloudDocCitation } from '@shared/cloud-docs.js';
import {
  splitPlainTextByCloudDocIds,
  splitTextByCloudDocQuoteTags,
  type CloudDocTextSegment,
} from './cloud-docs-reference.js';
import {
  formatMachineComposerReference,
  splitTextByRemoteDesktopAndMachineReferences,
} from '@shared/machine-reference.js';
import {
  AGENT_SKILL_REFERENCE_MARKER,
  splitTextByAgentSkillReferences,
} from '@shared/agent-skill-references.js';
import {
  buildServerMarker,
  splitTextByServerReferences,
} from '@shared/server-reference.js';
import {
  buildAliasMarker,
  splitTextByAliasReferences,
} from '@shared/alias-types.js';
import {
  buildQuickCollabComposerReference,
  isQuickCollabAllMarker,
  isQuickCollabCouncilMarker,
  splitTextByQuickCollabReferences,
} from '@shared/quick-collab-agents.js';
import { formatReadableSessionDisplayName } from '@shared/sanitize-project-name.js';
import { dispatchOpenQuickCollabManager } from './hooks/useQuickCollabAgents.js';
import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import { splitTextByHttpUrls } from './link-detection.js';
import {
  ChatLoopbackLink,
  type ChatLocalWebPreviewOpenHandler,
} from './components/ChatLoopbackLink.js';
import {
  ChatDeliverableBookmarkContext,
  ChatFileCapsule,
  ChatInlineRefTrailingActions,
  CloudDocSaveBookmarkButton,
  canRenderHtmlPreviewAction,
  chatPathBasename,
  isImagePreviewPath,
  useCopiedFlag,
  type ChatDeliverableBookmarkContextValue,
  type ChatDeliverableBookmarkTarget,
  type ChatInlineRefActionLabels,
  type ChatPathActionHandlers,
  type ChatPathActionLabels,
  type ChatPathActionOptions,
  type ChatPathDownloadHandler,
} from './components/ChatFileCapsule.js';

export {
  ChatDeliverableBookmarkContext,
  canRenderHtmlPreviewAction,
  chatPathBasename,
  chatPathHasFileExtension,
  findNonLocalReferenceRanges,
  hasExplicitLocalPathPrefix,
  isImagePreviewPath,
  isKnownBareFilename,
  isLikelyDomainPath,
  isLocalChatPath,
  type ChatDeliverableBookmarkContextValue,
  type ChatDeliverableBookmarkTarget,
  type ChatPathActionHandlers,
  type ChatPathActionLabels,
  type ChatPathActionOptions,
  type ChatPathDownloadHandler,
};

export function renderChatPathActions(options: ChatPathActionOptions): h.JSX.Element {
  const { key, ...rest } = options;
  return <ChatFileCapsule key={key} {...rest} />;
}

export interface ChatCloudDocActionOptions {
  key?: string | number;
  docId: string;
  content: ComponentChildren;
  copyLabel?: string;
  kind?: CloudDocTextSegment['kind'];
  code?: boolean;
  onCloudDocClick?: (docId: string) => void;
  onQuote?: (text: string) => void;
  labels?: ChatRemoteDesktopActionLabels;
}

/** Render a clickable Cloud Doc chip or inline reference without local-file download/preview chrome. */
export function renderCloudDocAction({
  key,
  docId,
  content,
  copyLabel,
  kind = 'id',
  code = false,
  onCloudDocClick,
  onQuote,
  labels,
}: ChatCloudDocActionOptions): h.JSX.Element {
  const labelText = copyLabel?.trim() || (typeof content === 'string' ? content.trim() : '');
  const copyText = formatCloudDocCitation(labelText || docId, docId);
  const title = copyText;
  const handleActivate = (e: Event) => {
    if (!onCloudDocClick) return;
    e.stopPropagation();
    onCloudDocClick(docId);
  };
  const chipClass = kind === 'quote'
    ? 'chat-cloud-doc-chip'
    : `chat-cloud-doc-link${onCloudDocClick ? ' is-clickable' : ''}${code ? ' chat-inline-code' : ''}`;

  return (
    <span key={key} class="chat-remote-desktop-actions-wrap chat-ref-capsule-wrap is-cloud-doc">
      <button
        type="button"
        class={chipClass}
        data-testid="chat-cloud-doc-link"
        data-cloud-doc-id={docId}
        data-cloud-doc-kind={kind}
        data-copy-text={title}
        title={title}
        aria-label={title}
        disabled={!onCloudDocClick}
        onClick={handleActivate}
      >
        <svg class="chat-cloud-doc-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M5.5 3.5h7.25L16.5 7.25V19a1.5 1.5 0 0 1-1.5 1.5H5.5A1.5 1.5 0 0 1 4 19V5a1.5 1.5 0 0 1 1.5-1.5Z"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linejoin="round"
          />
          <path d="M12.5 3.75v3.5h3.5" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
          <path
            d="M15.7 9.8h4.2a2.1 2.1 0 0 0 .25-4.18 2.85 2.85 0 0 0-5.4-.52A2.35 2.35 0 0 0 15.7 9.8Z"
            fill="#38bdf8"
            stroke="#0f172a"
            stroke-width="1.2"
            stroke-linejoin="round"
          />
        </svg>
        <span class="chat-cloud-doc-label">{content}</span>
      </button>
      <CloudDocSaveBookmarkButton docId={docId} name={labelText || docId} />
      <ChatInlineRefTrailingActions
        copyText={copyText}
        onQuote={onQuote}
        labels={labels}
        copyTestId="chat-cloud-doc-copy-btn"
        quoteTestId="chat-cloud-doc-quote-btn"
      />
    </span>
  );
}

export type ChatRemoteDesktopActionLabels = ChatInlineRefActionLabels;

export interface ChatRemoteDesktopActionOptions {
  key?: string | number;
  targetId: string;
  content: ComponentChildren;
  onRemoteDesktopClick?: (targetId: string) => void;
  onRemoteDesktopQuote?: (text: string) => void;
  labels?: ChatRemoteDesktopActionLabels;
}

function ChatRemoteDesktopActions({
  targetId,
  content,
  onRemoteDesktopClick,
  onRemoteDesktopQuote,
  labels,
}: ChatRemoteDesktopActionOptions): h.JSX.Element {
  const { machines, servers, onTerminalClick, terminalLabel, subscribePresence } = useContext(ChatMachinePresenceContext);
  useEffect(() => subscribePresence?.(), [subscribePresence]);
  const machine = resolveMachineReferenceMachine(targetId, machines, servers);
  const serverStatus = servers.find((server) => server.id === targetId)?.status;
  const presence = machine ? (machine.online ? 'online' : 'offline')
    : serverStatus === 'online' || serverStatus === 'offline' ? serverStatus : 'unknown';
  const showTerminal = Boolean(onRemoteDesktopClick && onTerminalClick && machine
    && canOpenRemoteDesktopMachine(machine) && canOpenMachineTerminal(machine));
  const rawLabel = typeof content === 'string' ? content.trim() : '';
  const title = formatMachineComposerReference(targetId, rawLabel);

  const handleActivate = (e: Event) => {
    if (!onRemoteDesktopClick) return;
    e.stopPropagation();
    onRemoteDesktopClick(targetId);
  };

  return (
    <span class={`chat-remote-desktop-actions-wrap chat-ref-capsule-wrap is-remote-desktop is-${presence}`}>
      <button
        type="button"
        class={`chat-remote-desktop-chip is-${presence}`}
        data-machine-presence={presence}
        data-testid="chat-remote-desktop-link"
        data-remote-desktop-id={targetId}
        data-copy-text={title}
        title={title}
        aria-label={title}
        disabled={!onRemoteDesktopClick}
        onClick={handleActivate}
      >
        <svg class="chat-remote-desktop-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3" y="4" width="18" height="12" rx="2" stroke="currentColor" stroke-width="1.8" />
          <path d="M8 20h8M12 16v4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
        </svg>
        <span class="chat-remote-desktop-label">{content}</span>
      </button>
      <ChatInlineRefTrailingActions
        copyText={title}
        onQuote={onRemoteDesktopQuote}
        labels={labels}
        copyTestId="chat-remote-desktop-copy-btn"
        quoteTestId="chat-remote-desktop-quote-btn"
        leadingAction={showTerminal ? (
          <button
            type="button"
            class="chat-remote-desktop-action-btn is-terminal"
            data-testid="chat-machine-terminal-btn"
            data-copy-ignore="true"
            title={`${terminalLabel}: ${rawLabel || targetId}`}
            aria-label={`${terminalLabel}: ${rawLabel || targetId}`}
            onClick={(e) => {
              e.stopPropagation();
              onTerminalClick?.(targetId);
            }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="2" y="4" width="20" height="16" rx="2" />
              <path d="m6 9 3 3-3 3m6 0h5" />
            </svg>
          </button>
        ) : undefined}
      />
    </span>
  );
}

/** Render a clickable Remote Desktop chip for `[RemoteDesktop: <name> | id=<id>]` references, with trailing copy & quote buttons. */
export function renderRemoteDesktopAction(options: ChatRemoteDesktopActionOptions): h.JSX.Element {
  const { key, ...rest } = options;
  return <ChatRemoteDesktopActions key={key} {...rest} />;
}

/** Bespoke 24x24 wireframe icon representing an AI agent skill. */
export function SkillSparkIcon({ class: className }: { class?: string }): h.JSX.Element {
  return (
    <svg
      class={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.85"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2Z" />
      <path d="M19 3.5v3" />
      <path d="M17.5 5h3" />
      <path d="M5.5 16.5v3" />
      <path d="M4 18h3" />
    </svg>
  );
}

export type ChatSkillActionLabels = ChatInlineRefActionLabels;

export interface ChatAgentSkillActionOptions {
  key?: string | number;
  name: string;
  source?: string;
  raw?: string;
  onQuote?: (text: string) => void;
  labels?: ChatSkillActionLabels;
}

function ChatAgentSkillChip({
  name,
  source,
  raw,
  onQuote,
  labels,
}: ChatAgentSkillActionOptions): h.JSX.Element {
  const { t } = useTranslation();
  const [copied, triggerCopy] = useCopiedFlag();

  const rawMarker = raw ?? `${AGENT_SKILL_REFERENCE_MARKER}${name}${source ? `@${source}` : ''})`;
  const copyLabel = labels?.copy ?? t('common.copy');
  const copiedLabel = labels?.copied ?? t('common.copied');
  const tooltip = source ? `${name} (${source})` : name;
  const handleCopy = (e: Event) => triggerCopy(rawMarker, e);

  return (
    <span class="chat-remote-desktop-actions-wrap chat-ref-capsule-wrap is-skill">
      <button
        type="button"
        class={`chat-skill-chip${copied ? ' is-copied' : ''}`}
        data-testid="chat-skill-chip"
        data-skill-name={name}
        data-skill-source={source}
        data-copy-text={rawMarker}
        title={copied ? copiedLabel : `${tooltip} — ${copyLabel}`}
        aria-label={copied ? copiedLabel : tooltip}
        onClick={handleCopy}
      >
        <SkillSparkIcon class="chat-skill-chip-icon" />
        <span class="chat-skill-chip-label">{name}</span>
      </button>
      <ChatInlineRefTrailingActions
        copyText={rawMarker}
        onQuote={onQuote}
        labels={labels}
        copyTestId="chat-skill-copy-btn"
        quoteTestId="chat-skill-quote-btn"
        copied={copied}
        onCopy={handleCopy}
      />
    </span>
  );
}

/** Render a skill reference pill for `$$(<name>)` / `$$(<name>@<source>)` markers. */
export function renderAgentSkillAction(options: ChatAgentSkillActionOptions): h.JSX.Element {
  const { key, ...rest } = options;
  return <ChatAgentSkillChip key={key} {...rest} />;
}

function ServerGlobeIcon({ class: className }: { class?: string }): h.JSX.Element {
  return (
    <svg
      class={className}
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.85"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3a14 14 0 0 1 0 18" />
      <path d="M12 3a14 14 0 0 0 0 18" />
    </svg>
  );
}

export interface ChatServerRefActionOptions {
  key?: string | number;
  serverId: string;
  label?: string;
  raw?: string;
  onQuote?: (text: string) => void;
  labels?: ChatSkillActionLabels;
}

function ChatServerRefChip({
  serverId,
  label,
  raw,
  onQuote,
  labels,
}: ChatServerRefActionOptions): h.JSX.Element {
  const { t } = useTranslation();
  const [copied, triggerCopy] = useCopiedFlag();

  const displayLabel = label?.trim() || serverId;
  const rawMarker = raw ?? (label ? `${buildServerMarker(serverId)}-(${label})` : buildServerMarker(serverId));
  const copyLabel = labels?.copy ?? t('common.copy');
  const copiedLabel = labels?.copied ?? t('common.copied');
  const tooltip = displayLabel !== serverId ? `${displayLabel} (${serverId})` : serverId;
  const handleCopy = (e: Event) => triggerCopy(rawMarker, e);

  return (
    <span class="chat-remote-desktop-actions-wrap chat-ref-capsule-wrap is-server">
      <button
        type="button"
        class={`chat-server-ref-chip${copied ? ' is-copied' : ''}`}
        data-testid="chat-server-ref-chip"
        data-server-id={serverId}
        data-copy-text={rawMarker}
        title={copied ? copiedLabel : `${tooltip} — ${copyLabel}`}
        aria-label={copied ? copiedLabel : tooltip}
        onClick={handleCopy}
      >
        <ServerGlobeIcon class="chat-server-ref-chip-icon" />
        <span class="chat-server-ref-chip-label">{displayLabel}</span>
      </button>
      <ChatInlineRefTrailingActions
        copyText={rawMarker}
        onQuote={onQuote}
        labels={labels}
        copyTestId="chat-server-ref-copy-btn"
        quoteTestId="chat-server-ref-quote-btn"
        copied={copied}
        onCopy={handleCopy}
      />
    </span>
  );
}

/** Render a cross-server reference pill for `::(<serverId>)` / `::(<serverId>)-(<name>)` markers. */
export function renderServerRefAction(options: ChatServerRefActionOptions): h.JSX.Element {
  const { key, ...rest } = options;
  return <ChatServerRefChip key={key} {...rest} />;
}

/** Small tag/key icon representing a reusable alias reference (`;;(name)`). */
export function AliasTagIcon({ class: className }: { class?: string }): h.JSX.Element {
  return (
    <svg
      class={className}
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.85"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82Z" />
      <circle cx="7.5" cy="7.5" r="1.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

export interface ChatAliasRefActionOptions {
  key?: string | number;
  name: string;
  raw?: string;
  onQuote?: (text: string) => void;
  labels?: ChatSkillActionLabels;
}

/** Render an alias reference pill showing ONLY the alias name (never its secret value). */
function ChatAliasRefChip({
  name,
  raw,
  onQuote,
  labels,
}: ChatAliasRefActionOptions): h.JSX.Element {
  const { t } = useTranslation();
  const [copied, triggerCopy] = useCopiedFlag();

  const rawMarker = raw ?? buildAliasMarker(name);
  const copyLabel = labels?.copy ?? t('common.copy');
  const copiedLabel = labels?.copied ?? t('common.copied');
  const handleCopy = (e: Event) => triggerCopy(rawMarker, e);

  return (
    <span class="chat-remote-desktop-actions-wrap chat-ref-capsule-wrap is-alias">
      <button
        type="button"
        class={`chat-alias-ref-chip${copied ? ' is-copied' : ''}`}
        data-testid="chat-alias-ref-chip"
        data-alias-name={name}
        data-copy-text={rawMarker}
        title={copied ? copiedLabel : `${rawMarker} — ${copyLabel}`}
        aria-label={copied ? copiedLabel : rawMarker}
        onClick={handleCopy}
      >
        <AliasTagIcon class="chat-alias-ref-chip-icon" />
        <span class="chat-alias-ref-chip-label">{name}</span>
      </button>
      <ChatInlineRefTrailingActions
        copyText={rawMarker}
        onQuote={onQuote}
        labels={labels}
        copyTestId="chat-alias-ref-copy-btn"
        quoteTestId="chat-alias-ref-quote-btn"
        copied={copied}
        onCopy={handleCopy}
      />
    </span>
  );
}

/** Render an alias reference pill for `;;(<name>)` markers (name-only, never secret values). */
export function renderAliasRefAction(options: ChatAliasRefActionOptions): h.JSX.Element {
  const { key, ...rest } = options;
  return <ChatAliasRefChip key={key} {...rest} />;
}

export interface ChatQuickCollabRefActionOptions {
  key: string | number;
  serverId: string;
  sessionKey: string;
  alias?: string;
  raw?: string;
  onCollabJump?: (target: CollabJumpTarget) => void;
  onQuote?: (text: string) => void;
  labels?: ChatRemoteDesktopActionLabels;
}

function AtSignIcon({ class: className }: { class?: string }) {
  return (
    <svg
      class={className}
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.85"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
    </svg>
  );
}

export interface ChatQuickCollabHostContextValue {
  serverId?: string;
  sessionName?: string;
  externalRelayOrigin?: string | null;
  onOpenManager?: () => void;
}

export const ChatQuickCollabHostContext = createContext<ChatQuickCollabHostContextValue | null>(null);

function ChatQuickCollabRefChip({
  serverId,
  sessionKey,
  alias,
  raw,
  onCollabJump,
  onQuote,
  labels,
}: Omit<ChatQuickCollabRefActionOptions, 'key'>) {
  const { t } = useTranslation();
  const host = useContext(ChatQuickCollabHostContext);
  const displayAlias = formatReadableSessionDisplayName({
    sessionName: sessionKey,
    label: alias,
    serverId,
    subFallbackLabel: t('quick_collab_approval.kind_sub'),
  }) || t('quick_collab_approval.kind_sub');
  const isAllCapsule = isQuickCollabAllMarker(serverId, sessionKey);
  const isCouncilCapsule = isQuickCollabCouncilMarker(serverId, sessionKey);
  const rawMarker = raw ?? buildQuickCollabComposerReference(serverId, sessionKey, displayAlias);
  const canJump = isAllCapsule || (!isCouncilCapsule && Boolean(onCollabJump && serverId && sessionKey));
  const titleText = isCouncilCapsule
    ? t('advisoryCouncil.broadcast_capsule_title')
    : isAllCapsule
      ? t('quick_collab.all_capsule_title')
      : canJump
        ? t('quick_collab.jump_title', { target: displayAlias })
        : `@${displayAlias}`;

  return (
    <span class={`chat-remote-desktop-actions-wrap chat-ref-capsule-wrap is-quick-collab${isAllCapsule ? ' is-all' : ''}${isCouncilCapsule ? ' is-council' : ''}`}>
      <button
        type="button"
        class={`chat-quick-collab-chip${isAllCapsule ? ' is-all' : ''}${isCouncilCapsule ? ' is-council' : ''}`}
        data-testid={isCouncilCapsule ? 'chat-council-broadcast-chip' : (isAllCapsule ? 'chat-quick-collab-all-chip' : 'chat-quick-collab-chip')}
        data-quick-collab-server-id={serverId}
        data-quick-collab-session-key={sessionKey}
        data-quick-collab-alias={displayAlias}
        data-copy-text={rawMarker}
        disabled={!canJump}
        aria-disabled={canJump ? undefined : 'true'}
        title={titleText}
        aria-label={titleText}
        onClick={(e) => {
          e.stopPropagation();
          if (isCouncilCapsule) return;
          if (isAllCapsule) {
            if (host?.onOpenManager) {
              host.onOpenManager();
              return;
            }
            dispatchOpenQuickCollabManager(
              host && (host.serverId || host.sessionName || host.externalRelayOrigin !== undefined)
                ? {
                    ...(host.serverId ? { serverId: host.serverId } : {}),
                    ...(host.sessionName ? { sessionName: host.sessionName } : {}),
                    ...(host.externalRelayOrigin !== undefined ? { externalRelayOrigin: host.externalRelayOrigin } : {}),
                  }
                : undefined,
            );
            return;
          }
          if (canJump) {
            onCollabJump?.({ serverId, sessionName: sessionKey, requireOnline: true });
          }
        }}
      >
        <AtSignIcon class="chat-quick-collab-chip-icon" />
        <span class="chat-quick-collab-chip-label">{displayAlias}</span>
      </button>
      <ChatInlineRefTrailingActions
        copyText={rawMarker}
        onQuote={onQuote}
        labels={labels}
        copyTestId="chat-quick-collab-copy-btn"
        quoteTestId="chat-quick-collab-quote-btn"
      />
    </span>
  );
}

/** Render a clickable `@<alias>` capsule pill for canonical `@(<serverId>/<sessionKey>)-(<alias>)` markers. */
export function renderQuickCollabRefAction(options: ChatQuickCollabRefActionOptions): h.JSX.Element {
  const { key, ...rest } = options;
  return <ChatQuickCollabRefChip key={key} {...rest} />;
}

/**
 * Split plain text by Cloud Doc quote tags, Remote Desktop citation tags,
 * agent skill markers (`$$(...)`), server references (`::(...)`), alias
 * references (`;;(...)`), HTTP(S) URLs, `cdoc_...` IDs, and filenames paired
 * with `cdoc_...`, delegating only remaining non-URL text chunks to
 * `renderPlainText` for local path detection.
 */
type UrlOrAliasSegment =
  | { type: 'text'; value: string; start: number; end: number }
  | { type: 'url'; value: string; href: string; start: number; end: number }
  | { type: 'alias'; value: string; name: string; start: number; end: number };

/**
 * Resolve overlaps between detected URLs/bare domains and `;;(alias)` markers
 * by leftmost start: an outer URL containing `;;(foo)` wins over the alias,
 * while an alias containing a bare domain like `;;(example.com)` wins over
 * the inner domain match.
 */
function splitTextByUrlsAndAliasReferences(text: string): UrlOrAliasSegment[] {
  const aliasChunks = splitTextByAliasReferences(text);
  const aliases = aliasChunks
    .filter((seg): seg is typeof seg & { name: string } => seg.type === 'alias' && Boolean(seg.name))
    .map((seg) => ({
      type: 'alias' as const,
      value: seg.value,
      name: seg.name,
      start: seg.start,
      end: seg.end,
    }));
  const urlChunks = splitTextByHttpUrls(text);
  if (aliases.length === 0) {
    return urlChunks.map((chunk) => (
      chunk.type === 'url'
        ? { type: 'url' as const, value: chunk.value, href: chunk.href ?? chunk.value, start: chunk.start, end: chunk.start + chunk.value.length }
        : { type: 'text' as const, value: chunk.value, start: chunk.start, end: chunk.start + chunk.value.length }
    ));
  }
  const urls = urlChunks
    .filter((chunk) => chunk.type === 'url')
    .map((chunk) => ({
      type: 'url' as const,
      value: chunk.value,
      href: chunk.href ?? chunk.value,
      start: chunk.start,
      end: chunk.start + chunk.value.length,
    }));
  if (urls.length === 0) {
    return aliasChunks.map((seg) => (
      seg.type === 'alias' && seg.name
        ? { type: 'alias' as const, value: seg.value, name: seg.name, start: seg.start, end: seg.end }
        : { type: 'text' as const, value: seg.value, start: seg.start, end: seg.end }
    ));
  }

  const out: UrlOrAliasSegment[] = [];
  let cursor = 0;
  let u = 0;
  let a = 0;
  while (u < urls.length || a < aliases.length) {
    while (u < urls.length && urls[u]!.start < cursor) u += 1;
    while (a < aliases.length && aliases[a]!.start < cursor) a += 1;
    const nextUrl = u < urls.length ? urls[u]! : null;
    const nextAlias = a < aliases.length ? aliases[a]! : null;
    if (!nextUrl && !nextAlias) break;

    const pickUrl = nextUrl !== null && (nextAlias === null || nextUrl.start < nextAlias.start);
    const chosen = pickUrl ? nextUrl : nextAlias!;
    if (chosen.start > cursor) {
      out.push({ type: 'text', value: text.slice(cursor, chosen.start), start: cursor, end: chosen.start });
    }
    out.push(chosen);
    cursor = chosen.end;
    if (pickUrl) u += 1;
    else a += 1;
  }
  if (cursor < text.length) {
    out.push({ type: 'text', value: text.slice(cursor), start: cursor, end: text.length });
  }
  return out;
}

export function splitTextWithCloudDocsAndUrls(
  text: string,
  options: {
    onCloudDocClick?: (docId: string) => void;
    onRemoteDesktopClick?: (targetId: string) => void;
    onRemoteDesktopQuote?: (text: string) => void;
    onCollabJump?: (target: CollabJumpTarget) => void;
    remoteDesktopLabels?: ChatRemoteDesktopActionLabels;
    skillLabels?: ChatSkillActionLabels;
    disableSkillChips?: boolean;
    onUrlClick?: (url: string) => void;
    onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
    omitEmptyFallback?: boolean;
    renderPlainText: (chunkText: string, baseOffset: number) => h.JSX.Element[];
  },
): h.JSX.Element[] {
  const parts: h.JSX.Element[] = [];
  const actionLabels = options.skillLabels ?? options.remoteDesktopLabels;
  for (const quoteSeg of splitTextByCloudDocQuoteTags(text)) {
    if (quoteSeg.type === 'cloud_doc' && quoteSeg.docId) {
      parts.push(renderCloudDocAction({
        key: `cdq${quoteSeg.start}`,
        docId: quoteSeg.docId,
        content: quoteSeg.label ?? quoteSeg.value,
        kind: 'quote',
        onCloudDocClick: options.onCloudDocClick,
        onQuote: options.onRemoteDesktopQuote,
        labels: actionLabels,
      }));
      continue;
    }

    for (const rdSeg of splitTextByRemoteDesktopAndMachineReferences(quoteSeg.value)) {
      const rdBase = quoteSeg.start + rdSeg.start;
      if (rdSeg.type === 'remote_desktop' && rdSeg.targetId) {
        parts.push(renderRemoteDesktopAction({
          key: `rd${rdBase}`,
          targetId: rdSeg.targetId,
          content: rdSeg.label ?? rdSeg.targetId,
          onRemoteDesktopClick: options.onRemoteDesktopClick,
          onRemoteDesktopQuote: options.onRemoteDesktopQuote,
          labels: options.remoteDesktopLabels,
        }));
        continue;
      }

      const skillSegments = options.disableSkillChips
        ? [{ type: 'text' as const, value: rdSeg.value, start: 0, end: rdSeg.value.length }]
        : splitTextByAgentSkillReferences(rdSeg.value);

      for (const skillSeg of skillSegments) {
        const skillBase = rdBase + skillSeg.start;
        if (skillSeg.type === 'skill' && skillSeg.name) {
          parts.push(renderAgentSkillAction({
            key: `sk${skillBase}`,
            name: skillSeg.name,
            source: skillSeg.source,
            raw: skillSeg.value,
            onQuote: options.onRemoteDesktopQuote,
            labels: actionLabels,
          }));
          continue;
        }

        for (const serverSeg of splitTextByServerReferences(skillSeg.value)) {
          const serverBase = skillBase + serverSeg.start;
          if (serverSeg.type === 'server_ref' && serverSeg.serverId) {
            parts.push(renderServerRefAction({
              key: `srv${serverBase}`,
              serverId: serverSeg.serverId,
              label: serverSeg.label,
              raw: serverSeg.value,
              onQuote: options.onRemoteDesktopQuote,
              labels: actionLabels,
            }));
            continue;
          }

          for (const qcSeg of splitTextByQuickCollabReferences(serverSeg.value)) {
            const qcBase = serverBase + qcSeg.start;
            if (qcSeg.type === 'quick_collab_ref' && qcSeg.serverId && qcSeg.sessionKey) {
              parts.push(renderQuickCollabRefAction({
                key: `qc${qcBase}`,
                serverId: qcSeg.serverId,
                sessionKey: qcSeg.sessionKey,
                alias: qcSeg.alias,
                raw: qcSeg.value,
                onCollabJump: options.onCollabJump,
                onQuote: options.onRemoteDesktopQuote,
                labels: actionLabels,
              }));
              continue;
            }

            for (const seg of splitTextByUrlsAndAliasReferences(qcSeg.value)) {
              const segBaseOffset = qcBase + seg.start;
              if (seg.type === 'url') {
                parts.push(
                  <ChatLoopbackLink
                    key={`u${segBaseOffset}`}
                    href={seg.href}
                    onOpenLocalWebPreview={options.onOpenLocalWebPreview}
                    onUrlClick={options.onUrlClick}
                  >
                    {seg.value}
                  </ChatLoopbackLink>,
                );
                continue;
              }
              if (seg.type === 'alias') {
                parts.push(renderAliasRefAction({
                  key: `al${segBaseOffset}`,
                  name: seg.name,
                  raw: seg.value,
                  onQuote: options.onRemoteDesktopQuote,
                  labels: actionLabels,
                }));
                continue;
              }

              for (const idSeg of splitPlainTextByCloudDocIds(seg.value)) {
                const segBase = segBaseOffset + idSeg.start;
                if (idSeg.type === 'cloud_doc' && idSeg.docId) {
                  parts.push(renderCloudDocAction({
                    key: `cd${segBase}`,
                    docId: idSeg.docId,
                    content: idSeg.label ?? idSeg.value,
                    kind: idSeg.kind ?? 'id',
                    onCloudDocClick: options.onCloudDocClick,
                    onQuote: options.onRemoteDesktopQuote,
                    labels: actionLabels,
                  }));
                } else {
                  parts.push(...options.renderPlainText(idSeg.value, segBase));
                }
              }
            }
          }
        }
      }
    }
  }
  return parts.length || options.omitEmptyFallback ? parts : [<span>{text}</span>];
}
