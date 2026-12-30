/**
 * Unified inline reference capsule primitives for chat messages.
 *
 * Extracted from `chat-path-actions.tsx` to keep that module compact while
 * giving local files/directories, Cloud Docs, Remote Desktop hosts, skills,
 * servers, aliases, and quick-collab `@` mentions one consistent capsule and
 * trailing action-button system.
 */
import { createContext, type ComponentChildren, type h } from 'preact';
import { useContext, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  DELIVERABLE_ITEM_KINDS,
  deliverableItemIdentityKey,
} from '@shared/deliverables.js';
import {
  chatPathHasFileExtension,
  isLocalChatPath,
} from '@shared/chat-local-path.js';
import { isHtmlPreviewPath } from '@shared/html-preview.js';
import { copyToClipboard } from '../util/clipboard.js';
import { formatCopyReference } from '../util/dom-to-text.js';
import { FileTypeIcon, resolveFileIconSpec } from './FileTypeIcon.js';
import {
  ChatLocalImagePreview,
  type ChatLocalImagePreviewLoader,
} from './ChatLocalImagePreview.js';

export type ChatPathDownloadHandler = (path: string) => void | string | Promise<void | string>;

export interface ChatDeliverableBookmarkTarget {
  kind: typeof DELIVERABLE_ITEM_KINDS.LOCAL_FILE | typeof DELIVERABLE_ITEM_KINDS.LOCAL_DIR | typeof DELIVERABLE_ITEM_KINDS.CLOUD_DOC | 'local_auto';
  name: string;
  targetPath?: string;
  cloudDocId?: string;
}

export interface ChatDeliverableBookmarkContextValue {
  serverId?: string | null;
  savedItemKeys?: ReadonlySet<string>;
  savedLocalPaths?: ReadonlySet<string>;
  resolvePath?: (path: string) => string;
  saveLabel: string;
  savedLabel: string;
  removeLabel?: string;
  onSaveDeliverable: (target: ChatDeliverableBookmarkTarget) => void | Promise<unknown>;
}

export const ChatDeliverableBookmarkContext = createContext<ChatDeliverableBookmarkContextValue | null>(null);

export interface ChatInlineRefActionLabels {
  copy?: string;
  copied?: string;
  quote?: string;
}

export interface ChatPathActionLabels {
  download: string;
  htmlPreview: string;
}

export interface ChatPathActionHandlers {
  onPathClick?: (path: string) => void;
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
}

export interface ChatPathActionOptions {
  key?: string | number;
  path: string;
  children?: ComponentChildren;
  content?: ComponentChildren;
  copyLabel?: string;
  asCode?: boolean;
  code?: boolean;
  pathClass?: string;
  compactPathBadge?: boolean;
  badgePrefix?: string;
  hideInlineImagePreview?: boolean;
  labels?: ChatPathActionLabels;
  actionLabels?: ChatInlineRefActionLabels;
  handlers?: ChatPathActionHandlers;
  onPathClick?: (path: string) => void;
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
  onQuote?: (text: string) => void;
  downloadLabel?: string;
  htmlPreviewLabel?: string;
}

export function chatPathBasename(path: string): string {
  return path.split(/[/\\]/).filter(Boolean).pop() || path;
}

const IMAGE_PREVIEW_EXTENSIONS = new Set([
  'apng',
  'avif',
  'bmp',
  'gif',
  'ico',
  'jpg',
  'jpeg',
  'png',
  'svg',
  'webp',
]);

export function isImagePreviewPath(path: string): boolean {
  const basename = path.split(/[/\\]/).pop() ?? '';
  const match = /\.([a-z0-9]{1,10})(?:[?#].*)?$/i.exec(basename);
  return !!match && IMAGE_PREVIEW_EXTENSIONS.has(match[1].toLowerCase());
}

export function canRenderHtmlPreviewAction(
  path: string,
  handlers: ChatPathActionHandlers,
): boolean {
  return !!handlers.onPathClick && !!handlers.onHtmlPreview && isLocalChatPath(path) && isHtmlPreviewPath(path);
}

export function useCopiedFlag(timeoutMs = 2000): [boolean, (text: string, e: Event) => void] {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);
  const handleCopy = (text: string, e: Event) => {
    e.stopPropagation();
    copyToClipboard(text, () => {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, timeoutMs);
    });
  };
  return [copied, handleCopy];
}

export function DeliverableSaveButton({
  target,
  saved,
  saveLabel,
  savedLabel,
  removeLabel,
  onSave,
}: {
  target: ChatDeliverableBookmarkTarget;
  saved: boolean;
  saveLabel: string;
  savedLabel: string;
  removeLabel?: string;
  onSave: (target: ChatDeliverableBookmarkTarget) => void | Promise<unknown>;
}): h.JSX.Element {
  const [busy, setBusy] = useState(false);
  const title = saved ? (removeLabel ?? savedLabel) : saveLabel;
  return (
    <button
      type="button"
      class={`chat-dl-btn chat-deliverable-save-btn chat-ref-action-btn is-star${saved ? ' is-saved' : ''}${busy ? ' is-busy' : ''}`}
      data-testid="chat-save-deliverable-btn"
      data-copy-ignore="true"
      title={title}
      aria-label={title}
      aria-pressed={saved}
      disabled={busy}
      onClick={(e: Event) => {
        e.stopPropagation();
        if (busy) return;
        setBusy(true);
        void Promise.resolve(onSave(target)).finally(() => setBusy(false));
      }}
    >
      {busy ? '…' : saved ? '★' : '☆'}
    </button>
  );
}

export function CloudDocSaveBookmarkButton({ docId, name }: { docId: string; name: string }): h.JSX.Element | null {
  const ctx = useContext(ChatDeliverableBookmarkContext);
  if (!ctx) return null;
  const key = deliverableItemIdentityKey({
    kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC,
    cloudDocId: docId,
  });
  const saved = Boolean(ctx.savedItemKeys?.has(key));
  return (
    <DeliverableSaveButton
      target={{
        kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC,
        cloudDocId: docId,
        name,
      }}
      saved={saved}
      saveLabel={ctx.saveLabel}
      savedLabel={ctx.savedLabel}
      removeLabel={ctx.removeLabel}
      onSave={ctx.onSaveDeliverable}
    />
  );
}

/** Pure-geometry SVG icon (zero `<text>` nodes) colored via `resolveFileIconSpec`. */
function FileCapsuleGlyph({ name, isDir }: { name: string; isDir: boolean }): h.JSX.Element {
  const spec = resolveFileIconSpec(name, isDir, false);
  const color = spec.color;

  if (spec.shape === 'folder-closed' || spec.shape === 'folder-open') {
    return (
      <svg data-file-icon={spec.kind} width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M1.75 3.25C1.75 2.7 2.2 2.25 2.75 2.25H6.15L7.45 3.65H13.25C13.8 3.65 14.25 4.1 14.25 4.65V12.25C14.25 12.8 13.8 13.25 13.25 13.25H2.75C2.2 13.25 1.75 12.8 1.75 12.25V3.25Z"
          fill={color}
          fill-opacity="0.22"
          stroke={color}
          stroke-width="1.35"
          stroke-linejoin="round"
        />
      </svg>
    );
  }
  if (spec.shape === 'image') {
    return (
      <svg data-file-icon={spec.kind} width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2" y="2.5" width="12" height="11" rx="2" stroke={color} stroke-width="1.3" fill={color} fill-opacity="0.14" />
        <circle cx="5.5" cy="6" r="1.15" fill={color} />
        <path d="M3.2 11.7L6.5 8.5L9.2 10.9L11.2 9.1L13 11.7" stroke={color} stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }
  if (spec.shape === 'code-html') {
    return (
      <svg data-file-icon={spec.kind} width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M5.5 4.5L2.5 8L5.5 11.5M10.5 4.5L13.5 8L10.5 11.5M9 3.5L7 12.5" stroke={color} stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }
  if (spec.shape === 'badge' || spec.shape === 'braces' || spec.shape === 'terminal') {
    return (
      <svg data-file-icon={spec.kind} width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3.5 2h6l3 3v9a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z" fill={color} fill-opacity="0.14" stroke={color} stroke-width="1.25" stroke-linejoin="round" />
        <path d="M6.2 7.5L4.8 9L6.2 10.5M9.8 7.5L11.2 9L9.8 10.5" stroke={color} stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }
  return (
    <svg data-file-icon={spec.kind} width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3.5 2h6l3 3v9a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z" fill={color} fill-opacity="0.12" stroke={color} stroke-width="1.25" stroke-linejoin="round" />
      <path d="M9.5 2v3h3M5.2 8.2h5.6M5.2 10.8h4" stroke={color} stroke-width="1.15" stroke-linecap="round" />
    </svg>
  );
}

function CopyCheckIcon({ copied }: { copied: boolean }): h.JSX.Element {
  return copied ? (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="20 6 9 17 4 12" />
    </svg>
  ) : (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="9" y="9" width="11" height="11" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function QuoteGlyphIcon(): h.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z" />
      <path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z" />
    </svg>
  );
}

function DownloadGlyphIcon(): h.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}

function PreviewEyeIcon(): h.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

export interface ChatInlineRefTrailingActionsProps {
  copyText: string;
  onQuote?: (text: string) => void;
  labels?: ChatInlineRefActionLabels;
  copyTestId: string;
  quoteTestId: string;
  leadingAction?: ComponentChildren;
  copied?: boolean;
  onCopy?: (e: Event) => void;
}

export function ChatInlineRefTrailingActions({
  copyText,
  onQuote,
  labels,
  copyTestId,
  quoteTestId,
  leadingAction,
  copied: externalCopied,
  onCopy: externalOnCopy,
}: ChatInlineRefTrailingActionsProps): h.JSX.Element {
  const { t } = useTranslation();
  const [localCopied, triggerLocalCopy] = useCopiedFlag();
  const copied = externalCopied ?? localCopied;
  const copyLabel = labels?.copy ?? t('common.copy');
  const copiedLabel = labels?.copied ?? t('common.copied');
  const quoteLabel = labels?.quote ?? t('common.quote');

  const handleCopy = (e: Event) => {
    if (externalOnCopy) {
      externalOnCopy(e);
      return;
    }
    triggerLocalCopy(copyText, e);
  };

  const handleQuote = (e: Event) => {
    if (!onQuote) return;
    e.stopPropagation();
    onQuote(copyText);
  };

  return (
    <span class="chat-remote-desktop-actions" data-copy-ignore="true">
      {leadingAction}
      <button
        type="button"
        class={`chat-remote-desktop-action-btn chat-ref-action-btn is-copy${copied ? ' is-copied' : ''}`}
        data-testid={copyTestId}
        data-copy-ignore="true"
        title={copied ? copiedLabel : copyLabel}
        aria-label={copied ? copiedLabel : copyLabel}
        onClick={handleCopy}
      >
        <CopyCheckIcon copied={copied} />
      </button>
      {onQuote && (
        <button
          type="button"
          class="chat-remote-desktop-action-btn chat-ref-action-btn is-quote"
          data-testid={quoteTestId}
          data-copy-ignore="true"
          title={quoteLabel}
          aria-label={quoteLabel}
          onClick={handleQuote}
        >
          <QuoteGlyphIcon />
        </button>
      )}
    </span>
  );
}

/** Local file / directory reference capsule with download, HTML preview, bookmark, copy-full-path, and quote buttons. */
export function ChatFileCapsule({
  path,
  children,
  content,
  copyLabel,
  asCode = false,
  code,
  pathClass,
  compactPathBadge = false,
  badgePrefix,
  hideInlineImagePreview = false,
  labels,
  actionLabels,
  handlers,
  onPathClick,
  onDownload,
  onHtmlPreview,
  onImagePreview,
  onQuote,
  downloadLabel,
  htmlPreviewLabel,
}: ChatPathActionOptions): h.JSX.Element {
  const { t } = useTranslation();
  const [downloadState, setDownloadState] = useState<'idle' | 'busy' | 'error'>('idle');
  const [downloadError, setDownloadError] = useState('');
  const [downloadResult, setDownloadResult] = useState('');
  const [copied, triggerCopy] = useCopiedFlag();
  const deliverableCtx = useContext(ChatDeliverableBookmarkContext);
  const resolvedHandlers = handlers ?? { onPathClick, onDownload, onHtmlPreview, onImagePreview };
  const resolvedLabels = labels ?? {
    download: downloadLabel ?? '',
    htmlPreview: htmlPreviewLabel ?? '',
  };
  const copyTitle = copied ? (actionLabels?.copied ?? t('common.copied')) : (actionLabels?.copy ?? t('common.copy'));
  const quoteTitle = actionLabels?.quote ?? t('common.quote');
  const nodeContent = children ?? content ?? (compactPathBadge ? chatPathBasename(path) : path);
  const label = copyLabel ?? (typeof nodeContent === 'string' && !compactPathBadge ? nodeContent : undefined);
  const copyText = badgePrefix ? `${badgePrefix}:(${path})` : formatCopyReference(path, label);
  const shouldRenderCode = asCode || code;
  const basePathClass = compactPathBadge
    ? (pathClass ?? (shouldRenderCode ? 'chat-inline-code chat-path-link' : 'chat-path-link'))
    : (pathClass
        ? `${pathClass} chat-file-chip`
        : (shouldRenderCode ? 'chat-inline-code chat-path-link chat-file-chip' : 'chat-path-link chat-file-chip'));
  const useBadgeContentGroup = Boolean(compactPathBadge && badgePrefix);
  const pathCopyProps = useBadgeContentGroup ? {} : { 'data-copy-text': copyText };
  const baseName = chatPathBasename(path);
  const hasKnownSpecialSpec = resolveFileIconSpec(baseName, false, false).kind !== 'file';
  const isDir = /[\\/]$/.test(path) || (!chatPathHasFileExtension(path) && !hasKnownSpecialSpec);
  const innerContent = compactPathBadge
    ? nodeContent
    : (
      <>
        <span class="chat-file-chip-icon" data-copy-ignore="true" aria-hidden="true">
          <FileCapsuleGlyph name={chatPathBasename(path)} isDir={isDir} />
        </span>
        <span class="chat-file-chip-label">{nodeContent}</span>
      </>
    );
  const pathLabel = resolvedHandlers.onPathClick
    ? shouldRenderCode
      ? <code class={basePathClass} {...pathCopyProps} onClick={() => resolvedHandlers.onPathClick?.(path)} title={path}>{innerContent}</code>
      : <span class={basePathClass} {...pathCopyProps} onClick={() => resolvedHandlers.onPathClick?.(path)} title={path}>{innerContent}</span>
    : shouldRenderCode
      ? <code class={basePathClass} {...pathCopyProps} title={path}>{innerContent}</code>
      : <span class={basePathClass} {...pathCopyProps} title={path}>{innerContent}</span>;
  const showDownload = !!resolvedHandlers.onDownload && chatPathHasFileExtension(path);
  const showHtmlPreview = canRenderHtmlPreviewAction(path, resolvedHandlers);
  const showImagePreview = !hideInlineImagePreview && !!resolvedHandlers.onImagePreview && isLocalChatPath(path) && isImagePreviewPath(path);
  const downloadTitle = downloadState === 'error' && downloadError
    ? downloadError
    : downloadResult || resolvedLabels.download;
  const actionsClass = compactPathBadge
    ? 'chat-path-actions chat-path-actions-badge'
    : 'chat-path-actions chat-ref-capsule-wrap is-file';
  const showCompactCopy = compactPathBadge && !hideInlineImagePreview;

  return (
    <>
      <span class={actionsClass}>
        {useBadgeContentGroup ? (
          <span class="chat-path-badge-content" data-copy-text={copyText}>
            {!hideInlineImagePreview && (
              <span class="chat-path-badge-icon" data-copy-ignore="true" aria-hidden="true">
                <FileTypeIcon name={chatPathBasename(path)} isDir={false} />
              </span>
            )}
            <span class="chat-path-badge-index">{badgePrefix}</span>
            {pathLabel}
          </span>
        ) : pathLabel}
        {showDownload && (
          <button
            type="button"
            class={`chat-dl-btn chat-ref-action-btn is-download${downloadState === 'busy' ? ' is-busy' : ''}${downloadState === 'error' ? ' is-error' : ''}`}
            data-copy-ignore="true"
            title={downloadTitle}
            aria-label={downloadTitle}
            aria-busy={downloadState === 'busy'}
            disabled={downloadState === 'busy'}
            onClick={async (e: Event) => {
              e.stopPropagation();
              if (!resolvedHandlers.onDownload) return;
              setDownloadState('busy');
              setDownloadError('');
              setDownloadResult('');
              try {
                const result = await resolvedHandlers.onDownload(path);
                if (typeof result === 'string') setDownloadResult(result);
                setDownloadState('idle');
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                setDownloadError(message || resolvedLabels.download);
                setDownloadState('error');
              }
            }}
          >
            {downloadState === 'busy' ? '…' : downloadState === 'error' ? '!' : <DownloadGlyphIcon />}
          </button>
        )}
        {showHtmlPreview && (
          <button
            type="button"
            class="chat-dl-btn chat-html-preview-btn chat-ref-action-btn is-preview"
            data-copy-ignore="true"
            title={resolvedLabels.htmlPreview}
            aria-label={resolvedLabels.htmlPreview}
            onClick={(e: Event) => {
              e.stopPropagation();
              resolvedHandlers.onHtmlPreview?.(path);
            }}
          >
            <PreviewEyeIcon />
          </button>
        )}
        {deliverableCtx && isLocalChatPath(path) && (() => {
          const resolvedPath = (deliverableCtx.resolvePath ? deliverableCtx.resolvePath(path) : path).trim();
          const localPathKey = `${deliverableCtx.serverId ?? ''}\0${resolvedPath}`;
          const saved = deliverableCtx.savedLocalPaths
            ? deliverableCtx.savedLocalPaths.has(localPathKey)
            : Boolean(
              deliverableCtx.savedItemKeys?.has(deliverableItemIdentityKey({
                kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
                serverId: deliverableCtx.serverId ?? undefined,
                targetPath: resolvedPath,
              }))
              || deliverableCtx.savedItemKeys?.has(deliverableItemIdentityKey({
                kind: DELIVERABLE_ITEM_KINDS.LOCAL_DIR,
                serverId: deliverableCtx.serverId ?? undefined,
                targetPath: resolvedPath,
              })),
            );
          return (
            <DeliverableSaveButton
              target={{
                kind: 'local_auto',
                name: chatPathBasename(path),
                targetPath: path,
              }}
              saved={saved}
              saveLabel={deliverableCtx.saveLabel}
              savedLabel={deliverableCtx.savedLabel}
              removeLabel={deliverableCtx.removeLabel}
              onSave={deliverableCtx.onSaveDeliverable}
            />
          );
        })()}
        {(!compactPathBadge || showCompactCopy) && (
          <button
            type="button"
            class={`chat-remote-desktop-action-btn chat-ref-action-btn is-copy${copied ? ' is-copied' : ''}`}
            data-testid="chat-file-copy-btn"
            data-copy-ignore="true"
            title={copyTitle}
            aria-label={copyTitle}
            onClick={(e: Event) => triggerCopy(path, e)}
          >
            <CopyCheckIcon copied={copied} />
          </button>
        )}
        {!compactPathBadge && onQuote && (
          <button
            type="button"
            class="chat-remote-desktop-action-btn chat-ref-action-btn is-quote"
            data-testid="chat-file-quote-btn"
            data-copy-ignore="true"
            title={quoteTitle}
            aria-label={quoteTitle}
            onClick={(e: Event) => {
              e.stopPropagation();
              onQuote(copyText);
            }}
          >
            <QuoteGlyphIcon />
          </button>
        )}
      </span>
      {showImagePreview && resolvedHandlers.onImagePreview && (
        <ChatLocalImagePreview
          path={path}
          loadImagePreview={resolvedHandlers.onImagePreview}
          onDownload={resolvedHandlers.onDownload
            ? async (downloadPath) => { await resolvedHandlers.onDownload?.(downloadPath); }
            : undefined}
        />
      )}
    </>
  );
}
