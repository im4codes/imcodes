import { HTML_PREVIEW_SANDBOX } from '@shared/html-preview.js';
import { useEffect, useMemo, useRef } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { createSafeHtmlPreviewDocument } from '../util/html-safe-preview.js';
import { teardownIframeElement } from '../util/iframe-teardown.js';
import { useFloatingPanelMinimized } from './floating-panel-context.js';

interface HtmlSafePreviewProps {
  path: string;
  content?: string | null;
  offloaded?: boolean;
}

function contentIdentity(path: string, content: string): string {
  let hash = 2166136261;
  const value = `${path}\0${content}`;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${path.length}:${content.length}:${(hash >>> 0).toString(36)}`;
}

export function HtmlSafePreview({ path, content, offloaded }: HtmlSafePreviewProps) {
  const { t } = useTranslation();
  const panelMinimized = useFloatingPanelMinimized();
  const isOffloaded = Boolean(offloaded || panelMinimized);
  const result = useMemo(() => createSafeHtmlPreviewDocument(content), [content]);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const identity = typeof content === 'string' ? contentIdentity(path, content) : null;

  useEffect(() => {
    if (isOffloaded || result.status !== 'ok' || !identity) return;
    const frame = iframeRef.current;
    return () => {
      teardownIframeElement(frame);
    };
  }, [isOffloaded, result.status, identity]);

  if (result.status === 'too-large') {
    return (
      <div class="fb-preview-msg fb-preview-error" role="status">
        {t('chat.html_preview_too_large', { maxBytes: result.maxBytes })}
      </div>
    );
  }
  if (result.status === 'unavailable' || typeof content !== 'string' || !identity) {
    return (
      <div class="fb-preview-msg fb-preview-error" role="status">
        {t('chat.html_preview_unavailable')}
      </div>
    );
  }

  if (isOffloaded) {
    return (
      <div
        class="html-safe-preview-offloaded"
        data-testid="html-safe-preview-offloaded"
        aria-hidden="true"
        style={{ width: '100%', height: '100%' }}
      />
    );
  }

  return (
    <iframe
      key={identity}
      ref={iframeRef}
      class="html-safe-preview-frame"
      title={t('chat.html_preview_frame', { path })}
      sandbox={HTML_PREVIEW_SANDBOX}
      referrerPolicy="no-referrer"
      srcDoc={result.srcDoc}
      data-preview-identity={identity}
    />
  );
}
