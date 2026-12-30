/**
 * ChatMarkdown — renders markdown text as JSX using marked's lexer (token-based).
 * No dangerouslySetInnerHTML — tokens are mapped directly to Preact components.
 *
 * Preserves:
 * - Local path detection (splitPathsAndUrls → chat-path-link → FileBrowser)
 * - External URL detection (chat-external-link → confirm dialog)
 * - Code block language labels (chat-code-lang)
 * - All existing chat CSS classes
 */
import { h } from 'preact';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Marked, Tokenizer, type Token, type Tokens } from 'marked';
import katex from 'katex';
import { useTranslation } from 'react-i18next';
import {
  findChatFileReferencesInText,
  hasExplicitLocalPathPrefix,
  isBareWebDomain,
  markdownLocalPath,
  normalizeLocalMarkdownDestinations,
  resolveDelimitedChatFileReference,
} from '@shared/chat-local-path.js';
import { isHttpUrl, sanitizePublicImageSrc, sanitizePublicLinkHref, splitTextByHttpUrls, trimDetectedUrl } from '../link-detection.js';
import { copyToClipboard } from '../util/clipboard.js';
import { isConstrainedMobileRuntime } from '../native-platform.js';
import { shouldSkipRichTextEnhancement } from '../chat-render-limits.js';
import { repairStreamingMarkdown, STREAMING_MARKDOWN_REFRESH_MS } from '../streaming-markdown.js';
import {
  renderAgentSkillAction,
  renderAliasRefAction,
  renderChatPathActions,
  renderCloudDocAction,
  renderQuickCollabRefAction,
  renderRemoteDesktopAction,
  renderServerRefAction,
  isImagePreviewPath,
  splitTextWithCloudDocsAndUrls,
  type ChatPathDownloadHandler,
} from '../chat-path-actions.js';
import {
  AGENT_SKILL_REFERENCE_MARKER,
  scanAgentSkillReferenceAt,
  splitTextByAgentSkillReferences,
} from '@shared/agent-skill-references.js';
import {
  SERVER_MARKER_PREFIX,
  parseServerReferenceTag,
  scanServerReferenceAt,
  splitTextByServerReferences,
} from '@shared/server-reference.js';
import {
  ALIAS_MARKER_PREFIX,
  parseAliasReferenceTag,
  scanAliasReferenceAt,
  splitTextByAliasReferences,
} from '@shared/alias-types.js';
import {
  QUICK_COLLAB_MARKER_PREFIX,
  scanQuickCollabReferenceAt,
  splitTextByQuickCollabReferences,
} from '@shared/quick-collab-agents.js';
import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import { CLOUD_DOC_CITATION_PREFIX } from '@shared/cloud-docs.js';
import {
  extractCloudDocIdToken,
  findPairedCloudDocIdInTrailingText,
  parseCloudDocQuoteTag,
  scanCloudDocQuoteTagAt,
  splitTextByCloudDocQuoteTags,
} from '../cloud-docs-reference.js';
import {
  REMOTE_DESKTOP_CITATION_PREFIX,
  matchRemoteDesktopCitationAt,
  parseRemoteDesktopCitationTag,
} from '@shared/remote-desktop-reference.js';
import {
  MACHINE_MARKER_PREFIX,
  parseMachineReferenceTag,
  scanMachineReferenceAt,
  splitTextByRemoteDesktopAndMachineReferences,
} from '@shared/machine-reference.js';
import type { ChatLocalImagePreviewLoader } from './ChatLocalImagePreview.js';
import {
  ChatLoopbackLink,
  type ChatLocalWebPreviewOpenHandler,
} from './ChatLoopbackLink.js';

interface Props {
  text: string;
  /** Stable event id used with the content revision to cache parsed tokens. */
  cacheKey?: string;
  /** Streaming blocks re-parse at most 10Hz (always rendered as Markdown); finalized blocks update immediately. */
  streaming?: boolean;
  onPathClick?: (path: string) => void;
  onCloudDocClick?: (docId: string) => void;
  onRemoteDesktopClick?: (targetId: string) => void;
  onRemoteDesktopQuote?: (text: string) => void;
  onCollabJump?: (target: CollabJumpTarget) => void;
  onUrlClick?: (url: string) => void;
  /** Called to download a file path. Only shown for paths with extensions. */
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
}

interface RenderContext {
  onPathClick?: (path: string) => void;
  onCloudDocClick?: (docId: string) => void;
  onRemoteDesktopClick?: (targetId: string) => void;
  onRemoteDesktopQuote?: (text: string) => void;
  onCollabJump?: (target: CollabJumpTarget) => void;
  onUrlClick?: (url: string) => void;
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
  downloadLabel: string;
  htmlPreviewLabel: string;
  remoteDesktopLabels: { copy: string; copied: string; quote: string };
  trailingCloudDocId?: string | null;
}

// ── Code block with copy button ────────────────────────────────────────────

function CodeBlock({
  lang,
  text,
  onPathClick,
  onCloudDocClick,
  onRemoteDesktopClick,
  onRemoteDesktopQuote,
  onUrlClick,
  onDownload,
  onHtmlPreview,
  onImagePreview,
  onOpenLocalWebPreview,
  downloadLabel,
  htmlPreviewLabel,
  remoteDesktopLabels,
}: {
  lang?: string;
  text: string;
  onPathClick?: (path: string) => void;
  onCloudDocClick?: (docId: string) => void;
  onRemoteDesktopClick?: (targetId: string) => void;
  onRemoteDesktopQuote?: (text: string) => void;
  onUrlClick?: (url: string) => void;
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
  downloadLabel: string;
  htmlPreviewLabel: string;
  remoteDesktopLabels: { copy: string; copied: string; quote: string };
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = (e: Event) => {
    e.stopPropagation();
    copyToClipboard(text, () => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const renderContext: RenderContext = {
    onPathClick,
    onCloudDocClick,
    onRemoteDesktopClick,
    onRemoteDesktopQuote,
    onUrlClick,
    onDownload,
    onHtmlPreview,
    onImagePreview,
    onOpenLocalWebPreview,
    downloadLabel,
    htmlPreviewLabel,
    remoteDesktopLabels,
  };

  return (
    <div class="chat-code-block">
      <div class="chat-code-header">
        <div class="chat-code-titlebar">
          <span class="chat-code-lang">{lang || 'text'}</span>
          <button
            type="button"
            class={`chat-code-copy-btn${copied ? ' is-copied' : ''}`}
            data-copy-ignore="true"
            onClick={handleCopy}
            title={copied ? t('common.copied') : t('common.copy')}
            aria-label={copied ? t('common.copied') : t('common.copy')}
          >
            {copied ? (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="9" y="9" width="11" height="11" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
            )}
          </button>
        </div>
      </div>
      <pre><code>{splitPathsAndUrlsInternal(text, renderContext)}</code></pre>
    </div>
  );
}

// ── Token rendering ─────────────────────────────────────────────────────────

const INLINE_CLOUD_DOC_PAIRABLE_TYPES = new Set(['codespan', 'text', 'strong', 'em', 'del']);

function trailingRawTextAfterToken(tokens: Token[], index: number): string {
  let raw = '';
  for (let i = index + 1; i < tokens.length && raw.length < 140; i += 1) {
    raw += String((tokens[i] as { raw?: string }).raw ?? '');
  }
  return raw;
}

function renderTokens(
  tokens: Token[],
  ctx: RenderContext,
  inLink = false,
  propagateTrailingDoc = false,
): h.JSX.Element[] {
  const baseCtx = ctx.trailingCloudDocId ? { ...ctx, trailingCloudDocId: undefined } : ctx;
  return tokens.map((token, i) => {
    const inheritedTrailing = propagateTrailingDoc && i === tokens.length - 1
      ? (ctx.trailingCloudDocId ?? null)
      : null;
    const lookaheadDocId = !inLink && INLINE_CLOUD_DOC_PAIRABLE_TYPES.has(token.type)
      ? findPairedCloudDocIdInTrailingText(trailingRawTextAfterToken(tokens, i))
      : null;
    const trailingCloudDocId = lookaheadDocId ?? inheritedTrailing;
    const tokenCtx = trailingCloudDocId ? { ...baseCtx, trailingCloudDocId } : baseCtx;
    return renderToken(token, i, tokenCtx, inLink);
  });
}

function renderInlineTokens(
  tokens: Token[] | undefined,
  ctx: RenderContext,
  inLink = false,
  propagateTrailingDoc = false,
): h.JSX.Element[] {
  if (!tokens || tokens.length === 0) return [];
  return renderTokens(tokens, ctx, inLink, propagateTrailingDoc);
}

function renderToken(
  token: Token,
  key: number,
  ctx: RenderContext,
  inLink = false,
): h.JSX.Element {
  switch (token.type) {
    case 'heading': {
      const t = token as Tokens.Heading;
      const Tag = `h${t.depth}` as keyof h.JSX.IntrinsicElements;
      return <Tag key={key} class="chat-heading">{renderInlineTokens(t.tokens, ctx, inLink)}</Tag>;
    }

    case 'paragraph': {
      const t = token as Tokens.Paragraph;
      const plainEscapedParagraph = !inLink && Array.isArray(t.tokens) && t.tokens.every((child) => child.type === 'text' || child.type === 'escape');
      if (plainEscapedParagraph) {
        return <p key={key}>{splitPathsAndUrlsInternal(t.raw, ctx)}</p>;
      }
      return <p key={key}>{renderInlineTokens(t.tokens, ctx, inLink)}</p>;
    }

    case 'text': {
      const t = token as Tokens.Text;
      // Text tokens may have sub-tokens (e.g. from inline parsing)
      if ('tokens' in t && t.tokens && t.tokens.length > 0) {
        return <span key={key}>{renderInlineTokens(t.tokens, ctx, inLink, !!ctx.trailingCloudDocId)}</span>;
      }
      // Plain text — apply path/URL detection IF NOT already inside a link
      if (inLink) return <span key={key}>{t.raw}</span>;
      return <span key={key}>{splitPathsAndUrlsInternal(t.raw, ctx)}</span>;
    }

    case 'remoteDesktopRef': {
      const t = token as unknown as { raw: string; targetId: string; label?: string };
      if (inLink) return <span key={key}>{t.raw}</span>;
      return renderRemoteDesktopAction({
        key,
        targetId: t.targetId,
        content: t.label ?? t.targetId,
        onRemoteDesktopClick: ctx.onRemoteDesktopClick,
        onRemoteDesktopQuote: ctx.onRemoteDesktopQuote,
        labels: ctx.remoteDesktopLabels,
      });
    }

    case 'agentSkillRef': {
      const t = token as unknown as { raw: string; name: string; source?: string };
      if (inLink) return <span key={key}>{t.raw}</span>;
      return renderAgentSkillAction({
        key,
        name: t.name,
        source: t.source,
        raw: t.raw,
        onQuote: ctx.onRemoteDesktopQuote,
        labels: ctx.remoteDesktopLabels,
      });
    }

    case 'serverRef': {
      const t = token as unknown as { raw: string; serverId: string; label?: string };
      if (inLink) return <span key={key}>{t.raw}</span>;
      return renderServerRefAction({
        key,
        serverId: t.serverId,
        label: t.label,
        raw: t.raw,
        onQuote: ctx.onRemoteDesktopQuote,
        labels: ctx.remoteDesktopLabels,
      });
    }

    case 'quickCollabRef': {
      const t = token as unknown as { raw: string; serverId: string; sessionKey: string; alias?: string };
      if (inLink) return <span key={key}>{t.raw}</span>;
      return renderQuickCollabRefAction({
        key,
        serverId: t.serverId,
        sessionKey: t.sessionKey,
        alias: t.alias,
        raw: t.raw,
        onCollabJump: ctx.onCollabJump,
        onQuote: ctx.onRemoteDesktopQuote,
        labels: ctx.remoteDesktopLabels,
      });
    }

    case 'cloudDocQuoteRef': {
      const t = token as unknown as { raw: string; docId: string; label: string };
      if (inLink) return <span key={key}>{t.raw}</span>;
      return renderCloudDocAction({
        key,
        docId: t.docId,
        content: t.label,
        kind: 'quote',
        onCloudDocClick: ctx.onCloudDocClick,
        onQuote: ctx.onRemoteDesktopQuote,
        labels: ctx.remoteDesktopLabels,
      });
    }

    case 'aliasRef': {
      const t = token as unknown as { raw: string; name: string };
      if (inLink) return <span key={key}>{t.raw}</span>;
      return renderAliasRefAction({
        key,
        name: t.name,
        raw: t.raw,
        onQuote: ctx.onRemoteDesktopQuote,
        labels: ctx.remoteDesktopLabels,
      });
    }

    case 'strong': {
      const t = token as Tokens.Strong;
      return <strong key={key}>{renderInlineTokens(t.tokens, ctx, inLink, !!ctx.trailingCloudDocId)}</strong>;
    }

    case 'em': {
      const t = token as Tokens.Em;
      return <em key={key}>{renderInlineTokens(t.tokens, ctx, inLink, !!ctx.trailingCloudDocId)}</em>;
    }

    case 'del': {
      const t = token as Tokens.Del;
      return <del key={key}>{renderInlineTokens(t.tokens, ctx, inLink, !!ctx.trailingCloudDocId)}</del>;
    }

    case 'codespan': {
      const t = token as Tokens.Codespan;
      if (!inLink) {
        const quoteTag = parseCloudDocQuoteTag(t.text);
        if (quoteTag) {
          return renderCloudDocAction({
            key,
            docId: quoteTag.docId,
            content: quoteTag.name,
            kind: 'quote',
            onCloudDocClick: ctx.onCloudDocClick,
            onQuote: ctx.onRemoteDesktopQuote,
            labels: ctx.remoteDesktopLabels,
          });
        }
        const rdTag = parseRemoteDesktopCitationTag(t.text) ?? parseMachineReferenceTag(t.text);
        if (rdTag) {
          return renderRemoteDesktopAction({
            key,
            targetId: rdTag.targetId,
            content: rdTag.name ?? rdTag.targetId,
            onRemoteDesktopClick: ctx.onRemoteDesktopClick,
            onRemoteDesktopQuote: ctx.onRemoteDesktopQuote,
            labels: ctx.remoteDesktopLabels,
          });
        }
        const serverTag = parseServerReferenceTag(t.text);
        if (serverTag) {
          return renderServerRefAction({
            key,
            serverId: serverTag.serverId,
            label: serverTag.label,
            raw: t.text.trim(),
            onQuote: ctx.onRemoteDesktopQuote,
            labels: ctx.remoteDesktopLabels,
          });
        }
        const aliasTag = parseAliasReferenceTag(t.text);
        if (aliasTag) {
          return renderAliasRefAction({
            key,
            name: aliasTag.name,
            raw: aliasTag.raw,
            onQuote: ctx.onRemoteDesktopQuote,
            labels: ctx.remoteDesktopLabels,
          });
        }
        const cloudDocIdToken = extractCloudDocIdToken(t.text);
        if (cloudDocIdToken) {
          return renderCloudDocAction({
            key,
            docId: cloudDocIdToken.docId,
            content: t.text,
            kind: 'id',
            code: true,
            onCloudDocClick: ctx.onCloudDocClick,
            onQuote: ctx.onRemoteDesktopQuote,
            labels: ctx.remoteDesktopLabels,
          });
        }
      }
      const trimmedCode = t.text.trim();
      const codePath = resolveDelimitedChatFileReference(t.text, { allowSpaces: true });
      const isExplicitCodeFile = hasExplicitLocalPathPrefix(trimmedCode) && !!codePath;
      if (!isExplicitCodeFile && !inLink && splitTextByHttpUrls(t.text).some((chunk) => chunk.type === 'url')) {
        return <code key={key} class="chat-inline-code">{splitPathsAndUrlsInternal(t.text, { ...ctx, trailingCloudDocId: undefined })}</code>;
      }
      // Detect complete file references inside backtick code spans — agents
      // commonly use this old output format, including source `path:line` or spaced bare names.
      if (codePath) {
        if (!inLink && ctx.trailingCloudDocId) {
          return renderCloudDocAction({
            key,
            docId: ctx.trailingCloudDocId,
            content: t.text,
            kind: 'paired_file',
            code: true,
            onCloudDocClick: ctx.onCloudDocClick,
            onQuote: ctx.onRemoteDesktopQuote,
            labels: ctx.remoteDesktopLabels,
          });
        }
        if (ctx.onPathClick || ctx.onImagePreview) {
          return renderChatPathActions({
            key,
            path: codePath,
            content: t.text,
            code: true,
            onPathClick: ctx.onPathClick,
            onDownload: ctx.onDownload,
            onHtmlPreview: ctx.onHtmlPreview,
            onImagePreview: ctx.onImagePreview,
            onQuote: ctx.onRemoteDesktopQuote,
            downloadLabel: ctx.downloadLabel,
            htmlPreviewLabel: ctx.htmlPreviewLabel,
            actionLabels: ctx.remoteDesktopLabels,
          });
        }
      }
      return <code key={key} class="chat-inline-code">{t.text}</code>;
    }

    case 'code': {
      const t = token as Tokens.Code;
      return (
        <CodeBlock
          key={key}
          lang={t.lang}
          text={t.text}
          onPathClick={ctx.onPathClick}
          onCloudDocClick={ctx.onCloudDocClick}
          onRemoteDesktopClick={ctx.onRemoteDesktopClick}
          onRemoteDesktopQuote={ctx.onRemoteDesktopQuote}
          onUrlClick={ctx.onUrlClick}
          onDownload={ctx.onDownload}
          onHtmlPreview={ctx.onHtmlPreview}
          onImagePreview={ctx.onImagePreview}
          onOpenLocalWebPreview={ctx.onOpenLocalWebPreview}
          downloadLabel={ctx.downloadLabel}
          htmlPreviewLabel={ctx.htmlPreviewLabel}
          remoteDesktopLabels={ctx.remoteDesktopLabels}
        />
      );
    }

    case 'link': {
      const t = token as Tokens.Link;
      const cloudHref = !inLink ? extractCloudDocIdToken(t.href) : null;
      if (cloudHref) {
        return renderCloudDocAction({
          key,
          docId: cloudHref.docId,
          content: renderInlineTokens(t.tokens, ctx, true),
          copyLabel: t.text,
          kind: 'id',
          onCloudDocClick: ctx.onCloudDocClick,
          onQuote: ctx.onRemoteDesktopQuote,
          labels: ctx.remoteDesktopLabels,
        });
      }
      const path = markdownLocalPath(t.raw, t.href);
      if (path !== null) {
        return renderChatPathActions({
          key,
          path,
          content: renderInlineTokens(t.tokens, ctx, true),
          copyLabel: t.text,
          onPathClick: ctx.onPathClick,
          onDownload: ctx.onDownload,
          onHtmlPreview: ctx.onHtmlPreview,
          onImagePreview: ctx.onImagePreview,
          onQuote: ctx.onRemoteDesktopQuote,
          downloadLabel: ctx.downloadLabel,
          htmlPreviewLabel: ctx.htmlPreviewLabel,
          actionLabels: ctx.remoteDesktopLabels,
        });
      }
      const sanitizedHref = trimDetectedUrl(t.href);
      const resolvedHref = !isHttpUrl(sanitizedHref) && isBareWebDomain(sanitizedHref)
        ? `https://${sanitizedHref}`
        : sanitizedHref;
      const inlineText = typeof (t as { text?: unknown }).text === 'string' ? String((t as { text?: unknown }).text) : '';
      const isAutoLinkLike = !inlineText || inlineText === t.href;
      const trailingText = isAutoLinkLike && inlineText.startsWith(sanitizedHref)
        ? inlineText.slice(sanitizedHref.length)
        : '';
      const linkText = isAutoLinkLike ? sanitizedHref : renderInlineTokens(t.tokens, ctx, true);
      const safeHref = sanitizePublicLinkHref(resolvedHref);
      if (!safeHref) {
        return (
          <span key={key} class="chat-unsafe-link">
            {linkText}
            {trailingText ? <span>{trailingText}</span> : null}
          </span>
        );
      }
      const link = (
        <ChatLoopbackLink
          href={safeHref}
          copyLabel={isAutoLinkLike ? undefined : inlineText}
          onOpenLocalWebPreview={ctx.onOpenLocalWebPreview}
          onUrlClick={ctx.onUrlClick}
        >
          {linkText}
        </ChatLoopbackLink>
      );
      if (trailingText) {
        return <span key={key}>{link}<span>{trailingText}</span></span>;
      }
      return (
        <ChatLoopbackLink
          key={key}
          href={safeHref}
          copyLabel={isAutoLinkLike ? undefined : inlineText}
          onOpenLocalWebPreview={ctx.onOpenLocalWebPreview}
          onUrlClick={ctx.onUrlClick}
        >
          {linkText}
        </ChatLoopbackLink>
      );
    }

    case 'image': {
      const t = token as Tokens.Image;
      const path = markdownLocalPath(t.raw, t.href);
      if (path !== null && isImagePreviewPath(path)) {
        return renderChatPathActions({
          key,
          path,
          content: t.text || path,
          onPathClick: ctx.onPathClick,
          onDownload: ctx.onDownload,
          onHtmlPreview: ctx.onHtmlPreview,
          onImagePreview: ctx.onImagePreview,
          onQuote: ctx.onRemoteDesktopQuote,
          downloadLabel: ctx.downloadLabel,
          htmlPreviewLabel: ctx.htmlPreviewLabel,
          actionLabels: ctx.remoteDesktopLabels,
        });
      }
      const safeSrc = sanitizePublicImageSrc(t.href);
      if (!safeSrc) {
        return <span key={key} class="chat-unsafe-link">{t.text || (/^data:/i.test(t.href.trim()) ? '' : t.href)}</span>;
      }
      return <img key={key} src={safeSrc} alt={t.text} title={t.title ?? undefined} style={{ maxWidth: '100%' }} />;
    }

    case 'table': {
      const t = token as Tokens.Table;
      return (
        <table key={key} class="chat-table">
          <thead>
            <tr>
              {t.header.map((cell, ci) => (
                <th key={ci} style={cell.align ? { textAlign: cell.align } : undefined}>
                  {renderInlineTokens(cell.tokens, ctx, false)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {t.rows.map((row, ri) => (
              <tr key={ri}>
                {row.map((cell, ci) => (
                  <td key={ci} style={cell.align ? { textAlign: cell.align } : undefined}>
                    {renderInlineTokens(cell.tokens, ctx, false)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      );
    }

    case 'list': {
      const t = token as Tokens.List;
      const Tag = t.ordered ? 'ol' : 'ul';
      return (
        <Tag key={key} class="chat-list">
          {t.items.map((item, li) => (
            <li key={li}>
              {item.task && <input type="checkbox" checked={item.checked} disabled style={{ marginRight: 4 }} />}
              {renderTokens(item.tokens, ctx, false)}
            </li>
          ))}
        </Tag>
      );
    }

    case 'blockquote': {
      const t = token as Tokens.Blockquote;
      return <blockquote key={key} class="chat-blockquote">{renderTokens(t.tokens, ctx, false)}</blockquote>;
    }

    case 'hr':
      return <hr key={key} class="chat-hr" />;

    case 'br':
      return <br key={key} />;

    case 'space':
      return <span key={key} />;

    case 'html': {
      // Allow bare <br> tags (common in GFM table cells); strip all other raw HTML to plain text
      const t = token as Tokens.HTML;
      if (/^<br\s*\/?>$/i.test(t.raw.trim())) {
        return <br key={key} />;
      }
      return <span key={key}>{t.raw}</span>;
    }

    case 'escape': {
      const t = token as Tokens.Escape;
      return <span key={key}>{t.text}</span>;
    }

    case 'mathBlock': {
      const t = token as unknown as { text: string };
      return (
        <div
          key={key}
          class="chat-math-block"
          dangerouslySetInnerHTML={{ __html: renderLatexToHtml(t.text, true) }}
        />
      );
    }

    case 'mathInline': {
      const t = token as unknown as { text: string; displayMode?: boolean };
      const isDisplay = Boolean(t.displayMode);
      return (
        <span
          key={key}
          class={isDisplay ? 'chat-math-inline chat-math-inline-display' : 'chat-math-inline'}
          dangerouslySetInnerHTML={{ __html: renderLatexToHtml(t.text, isDisplay) }}
        />
      );
    }

    default:
      // Fallback: render raw text
      return <span key={key}>{(token as any).raw ?? ''}</span>;
  }
}

// ── URL/Path detection (inline within text tokens) ──────────────────────────

function splitPathsAndUrlsInternal(
  text: string,
  ctx: RenderContext,
): h.JSX.Element[] {
  const hasCloudDocText = text.includes('cdoc_') || text.includes(CLOUD_DOC_CITATION_PREFIX);
  const hasRemoteDesktopText = text.includes(REMOTE_DESKTOP_CITATION_PREFIX) || text.includes(MACHINE_MARKER_PREFIX);
  const hasServerRefText = text.includes(SERVER_MARKER_PREFIX);
  const hasQuickCollabText = text.includes(QUICK_COLLAB_MARKER_PREFIX);
  const hasAliasRefText = text.includes(ALIAS_MARKER_PREFIX);
  const hasAnyHandler = Boolean(
    ctx.onPathClick
    || ctx.onUrlClick
    || ctx.onImagePreview
    || ctx.onOpenLocalWebPreview
    || ctx.onCloudDocClick
    || ctx.onRemoteDesktopClick
    || ctx.onCollabJump
    || ctx.trailingCloudDocId
    || hasCloudDocText
    || hasRemoteDesktopText
    || hasServerRefText
    || hasQuickCollabText
    || hasAliasRefText,
  );
  if (!hasAnyHandler && (!text.includes('.') || !splitTextByHttpUrls(text).some((chunk) => chunk.type === 'url'))) {
    return [<span>{text}</span>];
  }

  // A complete path occupying the text/code line has an unambiguous boundary,
  // so preserve spaces and Unicode instead of letting the inline regex stop at
  // the first space. Prose containing a path still follows the conservative
  // token scanner below.
  if (!hasCloudDocText && !hasRemoteDesktopText && !hasServerRefText && !hasQuickCollabText && !hasAliasRefText) {
    const standaloneRaw = text.trim();
    const standaloneMatches = findChatFileReferencesInText(standaloneRaw);
    const standaloneMatch = standaloneMatches.length === 1
      && standaloneMatches[0].start === 0
      && standaloneMatches[0].end === standaloneRaw.length
      ? standaloneMatches[0]
      : null;
    const standalonePath = standaloneMatch?.path ?? null;
    if (standalonePath) {
      const leadingLength = text.indexOf(standaloneRaw);
      const trailingStart = leadingLength + standaloneRaw.length;
      const actionEl = ctx.trailingCloudDocId
        ? renderCloudDocAction({
            key: 'standalone-cloud-doc',
            docId: ctx.trailingCloudDocId,
            content: standaloneRaw,
            kind: 'paired_file',
            onCloudDocClick: ctx.onCloudDocClick,
            onQuote: ctx.onRemoteDesktopQuote,
            labels: ctx.remoteDesktopLabels,
          })
        : renderChatPathActions({
            key: 'standalone-path',
            path: standalonePath,
            content: standaloneRaw,
            onPathClick: ctx.onPathClick,
            onDownload: ctx.onDownload,
            onHtmlPreview: ctx.onHtmlPreview,
            onImagePreview: ctx.onImagePreview,
            onQuote: ctx.onRemoteDesktopQuote,
            downloadLabel: ctx.downloadLabel,
            htmlPreviewLabel: ctx.htmlPreviewLabel,
            actionLabels: ctx.remoteDesktopLabels,
          });
      return [
        ...(leadingLength > 0 ? [<span key="standalone-leading">{text.slice(0, leadingLength)}</span>] : []),
        actionEl,
        ...(trailingStart < text.length ? [<span key="standalone-trailing">{text.slice(trailingStart)}</span>] : []),
      ];
    }
  }

  return splitTextWithCloudDocsAndUrls(text, {
    onCloudDocClick: ctx.onCloudDocClick,
    onRemoteDesktopClick: ctx.onRemoteDesktopClick,
    onRemoteDesktopQuote: ctx.onRemoteDesktopQuote,
    onCollabJump: ctx.onCollabJump,
    remoteDesktopLabels: ctx.remoteDesktopLabels,
    disableSkillChips: true,
    onUrlClick: ctx.onUrlClick,
    onOpenLocalWebPreview: ctx.onOpenLocalWebPreview,
    renderPlainText: (chunkText, baseOffset) => {
      const canPairTrailingFile = Boolean(ctx.trailingCloudDocId) && baseOffset + chunkText.length === text.length;
      if (!ctx.onPathClick && !ctx.onImagePreview && !canPairTrailingFile) {
        return [<span key={`t${baseOffset}`}>{chunkText}</span>];
      }
      const parts: h.JSX.Element[] = [];
      let pathLast = 0;
      const trimmedChunkLen = chunkText.trimEnd().length;
      for (const match of findChatFileReferencesInText(chunkText)) {
        const { path } = match;
        if (match.start > pathLast) {
          parts.push(<span key={`t${baseOffset + pathLast}`}>{chunkText.slice(pathLast, match.start)}</span>);
        }
        if (canPairTrailingFile && ctx.trailingCloudDocId && match.end === trimmedChunkLen) {
          parts.push(
            renderCloudDocAction({
              key: `cd${baseOffset + match.start}`,
              docId: ctx.trailingCloudDocId,
              content: match.raw,
              kind: 'paired_file',
              onCloudDocClick: ctx.onCloudDocClick,
              onQuote: ctx.onRemoteDesktopQuote,
              labels: ctx.remoteDesktopLabels,
            }),
          );
        } else if (ctx.onPathClick || ctx.onImagePreview) {
          parts.push(
            renderChatPathActions({
              key: `p${baseOffset + match.start}`,
              path,
              content: match.raw,
              onPathClick: ctx.onPathClick,
              onDownload: ctx.onDownload,
              onHtmlPreview: ctx.onHtmlPreview,
              onImagePreview: ctx.onImagePreview,
              onQuote: ctx.onRemoteDesktopQuote,
              downloadLabel: ctx.downloadLabel,
              htmlPreviewLabel: ctx.htmlPreviewLabel,
              actionLabels: ctx.remoteDesktopLabels,
            }),
          );
        } else {
          parts.push(<span key={`t${baseOffset + match.start}`}>{match.raw}</span>);
        }
        pathLast = match.end;
      }
      if (pathLast < chunkText.length) {
        parts.push(<span key={`t${baseOffset + pathLast}`}>{chunkText.slice(pathLast)}</span>);
      }
      return parts.length ? parts : [<span key={`t${baseOffset}`}>{chunkText}</span>];
    },
  });
}

// ── Public component ────────────────────────────────────────────────────────

interface CachedTokens {
  text: string;
  tokens: Token[];
}

const markdownTokenCache = new Map<string, CachedTokens>();
const MARKDOWN_CACHE_LIMIT = 512;
const MARKDOWN_MOBILE_CACHE_LIMIT = 96;

function getMarkdownCacheLimit(): number {
  return isConstrainedMobileRuntime() ? MARKDOWN_MOBILE_CACHE_LIMIT : MARKDOWN_CACHE_LIMIT;
}

export function trimMarkdownTokenCache(maxEntries: number): void {
  const limit = Math.max(0, Math.floor(maxEntries));
  while (markdownTokenCache.size > limit) {
    const oldest = markdownTokenCache.keys().next().value;
    if (oldest === undefined) break;
    markdownTokenCache.delete(oldest);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('imcodes:background-trim', () => {
    trimMarkdownTokenCache(isConstrainedMobileRuntime() ? 48 : 256);
  });
  window.addEventListener('imcodes:memory-warning', () => {
    trimMarkdownTokenCache(isConstrainedMobileRuntime() ? 0 : 64);
  });
}
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && isConstrainedMobileRuntime()) {
      trimMarkdownTokenCache(48);
    }
  });
}

function markdownRevision(text: string): string {
  // Fast deterministic content revision; event ids remain the primary key.
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${text.length}:${hash >>> 0}`;
}

export function __resetChatMarkdownCacheForTests(): void {
  markdownTokenCache.clear();
}

export function __getChatMarkdownCacheSizeForTests(): number {
  return markdownTokenCache.size;
}

// Bound quadratic inline emphasis/strikethrough backtracking in marked when a
// message contains thousands of unclosed `*`, `_`, or `~` delimiters (e.g. globs
// or raw logs under the 20k markdown limit). Once the failed-scan budget for a
// single parse pass is exhausted, remaining unclosed delimiters degrade cleanly to
// plain text instead of wedging the main thread.
const MAX_FAILED_INLINE_SCAN_CHARS = 250_000;
let activeFailedInlineScanBudget = { remaining: MAX_FAILED_INLINE_SCAN_CHARS };
let activeRemoteDesktopScanFlags = { cloudDocQuoteRef: false, rdCitation: false, machineRef: false, agentSkillRef: false, serverRef: false, quickCollabRef: false, aliasRef: false };

/**
 * Mirrors marked's opening-delimiter guard so O(1) rejections (closing delimiters,
 * intraword underscores like `foo_bar`, trailing globs like `eth*`) do not
 * drain the failed-scan budget; only unclosed opening candidates that scanned
 * `src` are charged by `src.length`.
 */
function didEnterInlineDelimiterScan(
  lDelimMatch: RegExpExecArray | null,
  leadingPrefix: string | undefined,
  prevChar: string,
  punctuation: RegExp,
): boolean {
  if (!lDelimMatch) return false;
  return !leadingPrefix || !prevChar || Boolean(punctuation.exec(prevChar));
}
function escapeUnescapedPipes(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '|') {
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && value[j] === '\\'; j -= 1) {
        backslashes += 1;
      }
      if (backslashes % 2 === 0) {
        out += '\\|';
        continue;
      }
    }
    out += value[i];
  }
  return out;
}

function isSingleLineSinglePipeToken(value: string): boolean {
  if (!value || value.includes('\n') || value.includes('\r')) return false;
  const firstPipe = value.indexOf('|');
  return firstPipe !== -1 && value.indexOf('|', firstPipe + 1) === -1;
}

function isSingleLinePipeToken(value: string): boolean {
  return Boolean(value) && !value.includes('\n') && !value.includes('\r') && value.includes('|');
}

function protectCitationPipesInTableLine(line: string): string {
  if (
    !line.includes(CLOUD_DOC_CITATION_PREFIX)
    && !line.includes(REMOTE_DESKTOP_CITATION_PREFIX)
    && !line.includes(MACHINE_MARKER_PREFIX)
    && !line.includes(AGENT_SKILL_REFERENCE_MARKER)
    && !line.includes(SERVER_MARKER_PREFIX)
    && !line.includes(QUICK_COLLAB_MARKER_PREFIX)
    && !line.includes(ALIAS_MARKER_PREFIX)
  ) {
    return line;
  }
  let out = '';
  for (const quoteSeg of splitTextByCloudDocQuoteTags(line)) {
    if (quoteSeg.type === 'cloud_doc') {
      out += isSingleLineSinglePipeToken(quoteSeg.value)
        ? escapeUnescapedPipes(quoteSeg.value)
        : quoteSeg.value;
      continue;
    }
    for (const rdSeg of splitTextByRemoteDesktopAndMachineReferences(quoteSeg.value)) {
      if (rdSeg.type === 'remote_desktop') {
        out += isSingleLineSinglePipeToken(rdSeg.value)
          ? escapeUnescapedPipes(rdSeg.value)
          : rdSeg.value;
        continue;
      }
      for (const skillSeg of splitTextByAgentSkillReferences(rdSeg.value)) {
        if (skillSeg.type === 'skill') {
          out += isSingleLineSinglePipeToken(skillSeg.value)
            ? escapeUnescapedPipes(skillSeg.value)
            : skillSeg.value;
          continue;
        }
        for (const serverSeg of splitTextByServerReferences(skillSeg.value)) {
          if (serverSeg.type === 'server_ref') {
            out += isSingleLinePipeToken(serverSeg.value)
              ? escapeUnescapedPipes(serverSeg.value)
              : serverSeg.value;
            continue;
          }
          for (const qcSeg of splitTextByQuickCollabReferences(serverSeg.value)) {
            if (qcSeg.type === "quick_collab_ref") {
              out += isSingleLineSinglePipeToken(qcSeg.value)
                ? escapeUnescapedPipes(qcSeg.value)
                : qcSeg.value;
              continue;
            }
            for (const aliasSeg of splitTextByAliasReferences(qcSeg.value)) {
              out += aliasSeg.type === "alias" && isSingleLineSinglePipeToken(aliasSeg.value)
                ? escapeUnescapedPipes(aliasSeg.value)
                : aliasSeg.value;
            }
          }
        }
      }
    }
  }
  return out;
}

function protectCitationPipesInTableText(text: string): string {
  if (
    !text.includes(CLOUD_DOC_CITATION_PREFIX)
    && !text.includes(REMOTE_DESKTOP_CITATION_PREFIX)
    && !text.includes(MACHINE_MARKER_PREFIX)
    && !text.includes(AGENT_SKILL_REFERENCE_MARKER)
    && !text.includes(SERVER_MARKER_PREFIX)
    && !text.includes(QUICK_COLLAB_MARKER_PREFIX)
    && !text.includes(ALIAS_MARKER_PREFIX)
  ) {
    return text;
  }
  return text.includes('\n')
    ? text.split('\n').map(protectCitationPipesInTableLine).join('\n')
    : protectCitationPipesInTableLine(text);
}

function renderLatexToHtml(expr: string, displayMode: boolean): string {
  return katex.renderToString(expr, {
    displayMode,
    throwOnError: false,
    strict: false,
    trust: false,
  });
}

const MATH_BLOCK_OPEN_RE = /^ {0,3}(\$\$|\\\[)/;
const MATH_BLOCK_START_LINE_RE = /^ {0,3}(?:\$\$|\\\[)/m;
const MATH_INLINE_START_RE = /\\[\(\[]|\$/;
const FENCE_OPEN_LINE_RE = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_LINE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

function lineBreaksMath(line: string): boolean {
  return /^[ \t]*$/.test(line) || FENCE_OPEN_LINE_RE.test(line);
}

function nextLineSlice(src: string, lineStart: number): string {
  const nl = src.indexOf('\n', lineStart);
  return nl === -1 ? src.slice(lineStart) : src.slice(lineStart, nl);
}

/**
 * Returns the end index of a matching CommonMark backtick codespan starting at
 * `tickStart` within the current paragraph/block, or -1 if unmatched.
 * Prevents unclosed math/currency openers from swallowing subsequent codespans.
 */
function hasMatchingBacktickCodespan(src: string, tickStart: number): number {
  let len = 0;
  while (tickStart + len < src.length && src[tickStart + len] === '`') {
    len += 1;
  }
  let j = tickStart + len;
  while (j < src.length) {
    const ch = src[j]!;
    if (ch === '\n') {
      if (lineBreaksMath(nextLineSlice(src, j + 1))) return -1;
      j += 1;
      continue;
    }
    if (ch === '`') {
      let closeLen = 0;
      while (j + closeLen < src.length && src[j + closeLen] === '`') {
        closeLen += 1;
      }
      if (closeLen === len) return j + closeLen;
      j += closeLen;
      continue;
    }
    j += 1;
  }
  return -1;
}

function countRemainingDoubleDollarsBeforeSkillOrBreak(src: string, from: number, maxEnd: number): number {
  let count = 0;
  let i = from;
  const limit = Math.min(src.length, maxEnd);
  while (i < limit) {
    const ch = src[i]!;
    if (ch === '\\') {
      if (i + 1 < limit && src[i + 1] !== '\n') {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '\n') {
      if (lineBreaksMath(nextLineSlice(src, i + 1))) break;
      i += 1;
      continue;
    }
    if (ch === '`') {
      const codeEnd = hasMatchingBacktickCodespan(src, i);
      if (codeEnd !== -1) break;
      while (i < limit && src[i] === '`') i += 1;
      continue;
    }
    if (ch === '$' && src[i + 1] === '$') {
      if (src.startsWith(AGENT_SKILL_REFERENCE_MARKER, i) && scanAgentSkillReferenceAt(src, i).matched) {
        break;
      }
      count += 1;
      i += 2;
      continue;
    }
    i += 1;
  }
  return count;
}

function hasMathSuffixBetweenSkillAndCloser(between: string): boolean {
  const trimmed = between.trim();
  if (!trimmed || /[^\x00-\x7f]/.test(trimmed)) return false;
  return /[\\^_+=*/<>|]/.test(trimmed) || /(?:^|[\s\da-zA-Z)\]}])-(?=[\s\da-zA-Z([{])/.test(trimmed);
}

function isSubsequentInlineMathOpener(src: string, index: number, skillPrefixEnd: number): boolean {
  if (index <= 0 || index + 2 >= src.length) return false;
  const sub = findInlineMathClose(src.slice(index), 2, '$$', true, 0, false);
  if (sub === null) return false;
  const remaining = countRemainingDoubleDollarsBeforeSkillOrBreak(
    src,
    index + 2,
    Math.max(index + 2 + 2048, index + sub.raw.length),
  );
  if (remaining % 2 !== 1) return false;
  // For ambiguous unclosed-tail inputs like `$$(x)^2$$ and $$unclosed`, preserve the
  // preceding formula only when it has an explicit math suffix and a right-flanking closer.
  const rightFlankingCloser = !/\s/.test(src[index - 1]!) && /\s/.test(src[index + 2]!);
  if (rightFlankingCloser && hasMathSuffixBetweenSkillAndCloser(src.slice(skillPrefixEnd, index))) {
    return false;
  }
  return true;
}

function matchMathBlock(src: string, allowSkillOpenerLookahead = true): { raw: string; expr: string } | null {
  const openMatch = MATH_BLOCK_OPEN_RE.exec(src);
  if (!openMatch) return null;
  const closeDelim = openMatch[1] === '$$' ? '$$' : '\\]';
  let hasSkillPrefix = false;
  if (closeDelim === '$$' && allowSkillOpenerLookahead) {
    const openDollarStart = openMatch[0].length - 2;
    if (src.startsWith(AGENT_SKILL_REFERENCE_MARKER, openDollarStart)) {
      const skillMatch = scanAgentSkillReferenceAt(src, openDollarStart);
      if (skillMatch.matched) {
        if (src.indexOf('$$', skillMatch.end) === -1) return null;
        hasSkillPrefix = true;
      }
    }
  }
  const contentStart = openMatch[0].length;
  let i = contentStart;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '\\') {
      if (closeDelim === '\\]' && src[i + 1] === ']') {
        const lineEnd = src.indexOf('\n', i + 2);
        const after = lineEnd === -1 ? src.slice(i + 2) : src.slice(i + 2, lineEnd);
        if (!/^[ \t]*$/.test(after)) return null;
        const expr = src.slice(contentStart, i).trim();
        if (!expr) return null;
        let rawEnd = lineEnd === -1 ? src.length : lineEnd;
        while (rawEnd < src.length && src[rawEnd] === '\n') rawEnd += 1;
        return { raw: src.slice(0, rawEnd), expr };
      }
      if (i + 1 < src.length && src[i + 1] !== '\n') {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '\n') {
      if (lineBreaksMath(nextLineSlice(src, i + 1))) return null;
      i += 1;
      continue;
    }
    if (ch === '`') {
      if (hasMatchingBacktickCodespan(src, i) !== -1) return null;
      while (i < src.length && src[i] === '`') i += 1;
      continue;
    }
    if (closeDelim === '$$' && src[i] === '$' && src[i + 1] === '$') {
      if (src.startsWith(AGENT_SKILL_REFERENCE_MARKER, i) && scanAgentSkillReferenceAt(src, i).matched) {
        return null;
      }
      const lineEnd = src.indexOf('\n', i + 2);
      const after = lineEnd === -1 ? src.slice(i + 2) : src.slice(i + 2, lineEnd);
      if (!/^[ \t]*$/.test(after)) return null;
      if (hasSkillPrefix) {
        const lineStart = src.lastIndexOf('\n', i - 1) + 1;
        if (/^[ \t]*$/.test(src.slice(lineStart, i)) && matchMathBlock(src.slice(lineStart), false) !== null) {
          return null;
        }
      }
      const expr = src.slice(contentStart, i).trim();
      if (!expr) return null;
      let rawEnd = lineEnd === -1 ? src.length : lineEnd;
      while (rawEnd < src.length && src[rawEnd] === '\n') rawEnd += 1;
      return { raw: src.slice(0, rawEnd), expr };
    }
    i += 1;
  }
  return null;
}

function findMathBlockStartIndex(src: string): number {
  if (!MATH_BLOCK_START_LINE_RE.test(src)) return -1;
  let pos = 0;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  while (pos < src.length) {
    const nl = src.indexOf('\n', pos);
    const line = nl === -1 ? src.slice(pos) : src.slice(pos, nl);
    if (fenceChar === null) {
      const fMatch = FENCE_OPEN_LINE_RE.exec(line);
      if (fMatch) {
        const marker = fMatch[1]!;
        if (marker[0] === '~' || !line.slice(fMatch[0].length).includes('`')) {
          fenceChar = marker[0] as '`' | '~';
          fenceLen = marker.length;
          if (nl === -1) break;
          pos = nl + 1;
          continue;
        }
      }
      if (MATH_BLOCK_OPEN_RE.test(line) && matchMathBlock(src.slice(pos))) {
        return pos;
      }
    } else {
      const cMatch = FENCE_CLOSE_LINE_RE.exec(line);
      if (cMatch && cMatch[1]![0] === fenceChar && cMatch[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return -1;
}

function findInlineMathClose(
  src: string,
  contentStart: number,
  closer: '$$' | '\\]' | '\\)' | '$',
  allowNewlines: boolean,
  skillPrefixEnd = 0,
  checkNestedMathOpener = true,
): { raw: string; expr: string; displayMode: boolean } | null {
  let i = contentStart;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '\\') {
      if ((closer === '\\)' || closer === '\\]') && src[i + 1] === closer[1]) {
        const expr = src.slice(contentStart, i).trim();
        if (!expr) return null;
        return { raw: src.slice(0, i + 2), expr, displayMode: closer === '\\]' };
      }
      if (i + 1 < src.length && src[i + 1] !== '\n') {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '\n') {
      if (!allowNewlines) return null;
      if (lineBreaksMath(nextLineSlice(src, i + 1))) return null;
      i += 1;
      continue;
    }
    if (ch === '`') {
      if (hasMatchingBacktickCodespan(src, i) !== -1) return null;
      while (i < src.length && src[i] === '`') i += 1;
      continue;
    }
    if (closer === '$$' && ch === '$' && src[i + 1] === '$') {
      if (src.startsWith(AGENT_SKILL_REFERENCE_MARKER, i) && scanAgentSkillReferenceAt(src, i).matched) {
        return null;
      }
      if (skillPrefixEnd > 0 && checkNestedMathOpener && isSubsequentInlineMathOpener(src, i, skillPrefixEnd)) {
        return null;
      }
      const expr = src.slice(contentStart, i).trim();
      if (!expr) return null;
      return { raw: src.slice(0, i + 2), expr, displayMode: true };
    }
    if (closer === '$' && ch === '$') {
      // Pandoc-style single-$ inline guard: no whitespace before closing $,
      // closing $ not followed by digit/$, and never skip past an unescaped $.
      const trailingSpace = /\s/.test(src[i - 1] ?? '');
      const nextChar = src[i + 1] ?? '';
      if (trailingSpace || (nextChar !== '' && /[\d$]/.test(nextChar))) {
        return null;
      }
      const expr = src.slice(contentStart, i).trim();
      if (!expr) return null;
      return { raw: src.slice(0, i + 1), expr, displayMode: false };
    }
    i += 1;
  }
  return null;
}

function matchMathInline(src: string): { raw: string; expr: string; displayMode: boolean } | null {
  if (src.startsWith('$$')) {
    let skillPrefixEnd = 0;
    if (src.startsWith(AGENT_SKILL_REFERENCE_MARKER)) {
      const skillMatch = scanAgentSkillReferenceAt(src, 0);
      if (skillMatch.matched) {
        if (src.indexOf('$$', skillMatch.end) === -1) return null;
        skillPrefixEnd = skillMatch.end;
      }
    }
    return findInlineMathClose(src, 2, '$$', true, skillPrefixEnd);
  }
  if (src.startsWith('\\[')) {
    return findInlineMathClose(src, 2, '\\]', true);
  }
  if (src.startsWith('\\(')) {
    return findInlineMathClose(src, 2, '\\)', true);
  }
  if (src[0] === '$') {
    if (src.length < 3 || /\s/.test(src[1]!)) return null;
    return findInlineMathClose(src, 1, '$', false);
  }
  return null;
}

function normalizeMarkdownLinkRefKey(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Check whether `src` begins with a complete Markdown inline or reference link
 * so bracketed citation extensions (`[CloudDoc: ...]`, `[RemoteDesktop: ...]`)
 * let Marked's built-in link rule claim explicit links like `[CloudDoc: a | id=1](url)`.
 */
function isMarkdownLinkAtStart(lexer: unknown, src: string): boolean {
  const ctx = lexer as {
    state?: { inLink?: boolean };
    tokenizer?: {
      rules?: {
        inline?: {
          link?: RegExp;
          reflink?: RegExp;
          nolink?: RegExp;
        };
      };
    };
    tokens?: {
      links?: Record<string, unknown>;
    };
  };
  if (ctx.state?.inLink) return false;
  const rules = ctx.tokenizer?.rules?.inline;
  if (!rules) return false;
  if (rules.link?.exec(src)) return true;
  const links = ctx.tokens?.links;
  if (!links) return false;
  const refCap = rules.reflink?.exec(src);
  if (refCap) {
    const refKey = normalizeMarkdownLinkRefKey(refCap[2] || refCap[1] || '');
    if (refKey && Object.prototype.hasOwnProperty.call(links, refKey)) return true;
  }
  const noLinkCap = rules.nolink?.exec(src);
  if (noLinkCap) {
    const refKey = normalizeMarkdownLinkRefKey(noLinkCap[2] || noLinkCap[1] || '');
    if (refKey && Object.prototype.hasOwnProperty.call(links, refKey)) return true;
  }
  return false;
}

const chatMarkdownLexer = new Marked({
  breaks: true,
  gfm: true,
  tokenizer: {
    table(src) {
      const cap = this.rules.block.table.exec(src);
      if (!cap || !this.rules.other.tableDelimiter.test(cap[2])) return undefined;
      const header = cap[1]!;
      const delimiter = cap[2]!;
      const body = cap[3] ?? '';
      const protectedHeader = protectCitationPipesInTableText(header);
      const protectedBody = body ? protectCitationPipesInTableText(body) : '';
      if (protectedHeader === header && protectedBody === body) {
        return Tokenizer.prototype.table.call(this, src);
      }
      const headerStart = cap[0].indexOf(header);
      const headerEnd = headerStart + header.length;
      const delimStart = cap[0].indexOf(delimiter, headerEnd + 1);
      const delimEnd = delimStart + delimiter.length;
      let protectedTableSrc: string;
      if (cap[3]) {
        const bodyStart = delimEnd + 1;
        const bodyEnd = bodyStart + cap[3].length;
        protectedTableSrc =
          cap[0].slice(0, headerStart)
          + protectedHeader
          + cap[0].slice(headerEnd, bodyStart)
          + protectedBody
          + cap[0].slice(bodyEnd);
      } else {
        protectedTableSrc =
          cap[0].slice(0, headerStart)
          + protectedHeader
          + cap[0].slice(headerEnd);
      }
      const token = Tokenizer.prototype.table.call(this, protectedTableSrc);
      if (token) token.raw = cap[0];
      return token;
    },
    inlineText(src) {
      // Prevent marked's `^([`~]+|[^`~])` inline.text rule from swallowing adjacent
      // `~` + `` ` `` together (e.g. `~`3175M``) and inverting later backticks.
      const boundary = /^(?:~+(?=`)|`+(?=~))/.exec(src);
      if (boundary) {
        return {
          type: 'text',
          raw: boundary[0],
          text: boundary[0],
          escaped: this.lexer.state.inRawBlock,
        };
      }
      return Tokenizer.prototype.inlineText.call(this, src);
    },
    emStrong(src, maskedSrc, prevChar) {
      if (src[0] !== '*' && src[0] !== '_') return undefined;
      if (activeFailedInlineScanBudget.remaining <= 0) return undefined;
      const token = Tokenizer.prototype.emStrong.call(this, src, maskedSrc, prevChar);
      if (!token) {
        const prev = prevChar ?? '';
        const lDelim = this.rules.inline.emStrongLDelim.exec(src);
        const intrawordUnderscore = Boolean(
          lDelim?.[3] && prev.match(this.rules.other.unicodeAlphaNumeric),
        );
        if (
          !intrawordUnderscore &&
          didEnterInlineDelimiterScan(
            lDelim,
            lDelim?.[1] || lDelim?.[2],
            prev,
            this.rules.inline.punctuation,
          )
        ) {
          activeFailedInlineScanBudget.remaining -= src.length;
        }
      }
      return token;
    },
    del(src, maskedSrc, prevChar) {
      if (!src.startsWith('~~')) return undefined;
      if (activeFailedInlineScanBudget.remaining <= 0) return undefined;
      const token = Tokenizer.prototype.del.call(this, src, maskedSrc, prevChar);
      if (!token) {
        const prev = prevChar ?? '';
        const lDelim = this.rules.inline.delLDelim.exec(src);
        if (
          didEnterInlineDelimiterScan(
            lDelim,
            lDelim?.[1],
            prev,
            this.rules.inline.punctuation,
          )
        ) {
          activeFailedInlineScanBudget.remaining -= src.length;
        }
      }
      return token;
    },
  },
  extensions: [
    {
      name: 'mathBlock',
      level: 'block',
      start(src) {
        return findMathBlockStartIndex(src);
      },
      tokenizer(src) {
        const matched = matchMathBlock(src);
        if (!matched) return undefined;
        return {
          type: 'mathBlock',
          raw: matched.raw,
          text: matched.expr,
        };
      },
    },
    {
      name: 'cloudDocQuoteRef',
      level: 'inline',
      start(src) {
        if (!activeRemoteDesktopScanFlags.cloudDocQuoteRef) return undefined;
        const idx = src.indexOf(CLOUD_DOC_CITATION_PREFIX);
        return idx === -1 ? undefined : idx;
      },
      tokenizer(src) {
        if (!activeRemoteDesktopScanFlags.cloudDocQuoteRef || !src.startsWith(CLOUD_DOC_CITATION_PREFIX)) {
          return undefined;
        }
        if (isMarkdownLinkAtStart(this.lexer, src)) return undefined;
        const match = scanCloudDocQuoteTagAt(src, 0);
        if (!match.matched) return undefined;
        return {
          type: 'cloudDocQuoteRef',
          raw: src.slice(0, match.end),
          docId: match.docId,
          label: match.name,
        };
      },
    },
    {
      name: 'agentSkillRef',
      level: 'inline',
      start(src) {
        if (!activeRemoteDesktopScanFlags.agentSkillRef) return undefined;
        const idx = src.indexOf(AGENT_SKILL_REFERENCE_MARKER);
        return idx === -1 ? undefined : idx;
      },
      tokenizer(src) {
        if (!activeRemoteDesktopScanFlags.agentSkillRef || !src.startsWith(AGENT_SKILL_REFERENCE_MARKER)) {
          return undefined;
        }
        const match = scanAgentSkillReferenceAt(src, 0);
        if (!match.matched || matchMathInline(src) !== null) return undefined;
        return {
          type: 'agentSkillRef',
          raw: src.slice(0, match.end),
          name: match.name,
          ...(match.source ? { source: match.source } : {}),
        };
      },
    },
    {
      name: 'mathInline',
      level: 'inline',
      start(src) {
        return src.search(MATH_INLINE_START_RE);
      },
      tokenizer(src) {
        const matched = matchMathInline(src);
        if (!matched) return undefined;
        return {
          type: 'mathInline',
          raw: matched.raw,
          text: matched.expr,
          displayMode: matched.displayMode,
        };
      },
    },
    {
      name: 'serverRef',
      level: 'inline',
      start(src) {
        if (!activeRemoteDesktopScanFlags.serverRef) return undefined;
        const idx = src.indexOf(SERVER_MARKER_PREFIX);
        return idx === -1 ? undefined : idx;
      },
      tokenizer(src) {
        if (!activeRemoteDesktopScanFlags.serverRef || !src.startsWith(SERVER_MARKER_PREFIX)) {
          return undefined;
        }
        const match = scanServerReferenceAt(src, 0);
        if (!match.matched) return undefined;
        return {
          type: 'serverRef',
          raw: src.slice(0, match.end),
          serverId: match.serverId,
          ...(match.label ? { label: match.label } : {}),
        };
      },
    },
    {
      name: 'quickCollabRef',
      level: 'inline',
      start(src) {
        if (!activeRemoteDesktopScanFlags.quickCollabRef) return undefined;
        const idx = src.indexOf(QUICK_COLLAB_MARKER_PREFIX);
        return idx === -1 ? undefined : idx;
      },
      tokenizer(src) {
        if (!activeRemoteDesktopScanFlags.quickCollabRef || !src.startsWith(QUICK_COLLAB_MARKER_PREFIX)) {
          return undefined;
        }
        const match = scanQuickCollabReferenceAt(src, 0);
        if (!match.matched) return undefined;
        return {
          type: 'quickCollabRef',
          raw: src.slice(0, match.end),
          serverId: match.serverId,
          sessionKey: match.sessionKey,
          ...(match.alias ? { alias: match.alias } : {}),
        };
      },
    },
    {
      name: 'aliasRef',
      level: 'inline',
      start(src) {
        if (!activeRemoteDesktopScanFlags.aliasRef) return undefined;
        const idx = src.indexOf(ALIAS_MARKER_PREFIX);
        return idx === -1 ? undefined : idx;
      },
      tokenizer(src) {
        if (!activeRemoteDesktopScanFlags.aliasRef || !src.startsWith(ALIAS_MARKER_PREFIX)) {
          return undefined;
        }
        const match = scanAliasReferenceAt(src, 0);
        if (!match.matched) return undefined;
        return {
          type: 'aliasRef',
          raw: src.slice(0, match.end),
          name: match.name,
        };
      },
    },
    {
      name: 'remoteDesktopRef',
      level: 'inline',
      start(src) {
        if (!activeRemoteDesktopScanFlags.rdCitation && !activeRemoteDesktopScanFlags.machineRef) {
          return undefined;
        }
        const idxRd = activeRemoteDesktopScanFlags.rdCitation
          ? src.indexOf(REMOTE_DESKTOP_CITATION_PREFIX)
          : -1;
        const idxMachine = activeRemoteDesktopScanFlags.machineRef
          ? src.indexOf(MACHINE_MARKER_PREFIX)
          : -1;
        if (idxRd === -1) return idxMachine;
        if (idxMachine === -1) return idxRd;
        return Math.min(idxRd, idxMachine);
      },
      tokenizer(src) {
        if (activeRemoteDesktopScanFlags.rdCitation && src.startsWith(REMOTE_DESKTOP_CITATION_PREFIX)) {
          if (isMarkdownLinkAtStart(this.lexer, src)) return undefined;
          const match = matchRemoteDesktopCitationAt(src, 0, MACHINE_MARKER_PREFIX);
          if (!match.matched) return undefined;
          return {
            type: 'remoteDesktopRef',
            raw: src.slice(0, match.end),
            targetId: match.targetId,
            label: match.name,
          };
        }
        if (activeRemoteDesktopScanFlags.machineRef && src.startsWith(MACHINE_MARKER_PREFIX)) {
          const match = scanMachineReferenceAt(src, 0, REMOTE_DESKTOP_CITATION_PREFIX);
          if (!match.matched) return undefined;
          return {
            type: 'remoteDesktopRef',
            raw: src.slice(0, match.end),
            targetId: match.targetId,
            ...(match.name ? { label: match.name } : {}),
          };
        }
        return undefined;
      },
    },
  ],
});

function parseMarkdownTokens(text: string, cacheKey?: string): Token[] {
  const normalized = normalizeLocalMarkdownDestinations(text);
  const key = cacheKey ? `${cacheKey}:${markdownRevision(normalized)}` : `text:${markdownRevision(normalized)}`;
  const hit = markdownTokenCache.get(key);
  if (hit && hit.text === normalized) {
    markdownTokenCache.delete(key);
    markdownTokenCache.set(key, hit);
    return hit.tokens;
  }
  const previousBudget = activeFailedInlineScanBudget;
  const previousScanFlags = activeRemoteDesktopScanFlags;
  activeFailedInlineScanBudget = { remaining: MAX_FAILED_INLINE_SCAN_CHARS };
  activeRemoteDesktopScanFlags = {
    cloudDocQuoteRef: normalized.includes(CLOUD_DOC_CITATION_PREFIX),
    rdCitation: normalized.includes(REMOTE_DESKTOP_CITATION_PREFIX),
    machineRef: normalized.includes(MACHINE_MARKER_PREFIX),
    agentSkillRef: normalized.includes(AGENT_SKILL_REFERENCE_MARKER),
    serverRef: normalized.includes(SERVER_MARKER_PREFIX),
    quickCollabRef: normalized.includes(QUICK_COLLAB_MARKER_PREFIX),
    aliasRef: normalized.includes(ALIAS_MARKER_PREFIX),
  };
  let tokens: Token[];
  try {
    tokens = chatMarkdownLexer.lexer(normalized);
  } finally {
    activeFailedInlineScanBudget = previousBudget;
    activeRemoteDesktopScanFlags = previousScanFlags;
  }
  markdownTokenCache.set(key, { text: normalized, tokens });
  trimMarkdownTokenCache(getMarkdownCacheLimit());
  return tokens;
}

export function ChatMarkdown({ text, cacheKey, streaming = false, onPathClick, onCloudDocClick, onRemoteDesktopClick, onRemoteDesktopQuote, onCollabJump, onUrlClick, onDownload, onHtmlPreview, onImagePreview, onOpenLocalWebPreview }: Props) {
  const { t } = useTranslation();
  // A streaming block re-parses at most every STREAMING_MARKDOWN_REFRESH_MS
  // (a THROTTLE with a trailing update: a steady stream can never starve it, and
  // the newest text always lands within one interval). The block is always
  // rendered as Markdown from the latest snapshot: showing the un-parsed text
  // while the snapshot lags flipped the bubble between raw text and Markdown
  // (different heights) on every burst. Finalized text bypasses the timer.
  const [parsedText, setParsedText] = useState(text);
  const latestTextRef = useRef(text);
  latestTextRef.current = text;
  const timerRef = useRef<number | null>(null);
  const lastAppliedAtRef = useRef(0);
  const cancelPending = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  useLayoutEffect(() => {
    if (!streaming) {
      cancelPending();
      setParsedText(text);
      return;
    }
    if (parsedText === text || timerRef.current !== null) return;
    const now = Date.now();
    const wait = lastAppliedAtRef.current + STREAMING_MARKDOWN_REFRESH_MS - now;
    if (wait <= 0) {
      // Throttle window already elapsed: commit synchronously instead of deferring through timers.
      lastAppliedAtRef.current = now;
      setParsedText(text);
      return;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      lastAppliedAtRef.current = Date.now();
      setParsedText(latestTextRef.current);
    }, wait);
  }, [text, streaming, parsedText]);
  useLayoutEffect(() => cancelPending, []);
  const skipRichTextEnhancement = shouldSkipRichTextEnhancement(text);
  // Final/non-streaming updates must be visible in the same render.
  const effectiveParsedText = streaming ? repairStreamingMarkdown(parsedText) : text;
  const tokens = useMemo(() => (
    skipRichTextEnhancement ? [] : parseMarkdownTokens(effectiveParsedText, cacheKey)
  ), [skipRichTextEnhancement, effectiveParsedText, cacheKey]);
  const renderContext = useMemo<RenderContext>(() => ({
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
    downloadLabel: t('upload.download_file'),
    htmlPreviewLabel: t('chat.html_preview', 'Render HTML'),
    remoteDesktopLabels: {
      copy: t('common.copy'),
      copied: t('common.copied'),
      quote: t('common.quote'),
    },
  }), [onPathClick, onCloudDocClick, onRemoteDesktopClick, onRemoteDesktopQuote, onCollabJump, onUrlClick, onDownload, onHtmlPreview, onImagePreview, onOpenLocalWebPreview, t]);

  if (skipRichTextEnhancement) {
    return (
      <div class="chat-rich-text">
        <span>{text}</span>
      </div>
    );
  }

  return (
    <div class="chat-rich-text">
      {renderTokens(tokens, renderContext, false)}
    </div>
  );
}
