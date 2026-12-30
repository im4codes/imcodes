import type { ComponentChildren } from 'preact';
import { useCallback, useContext, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { ChatVisibilityContext } from '../util/chat-visibility-context.js';
import {
  releaseChatImagePreviewUrl,
  retainChatImagePreviewUrl,
  type ChatLocalImagePreviewUpdateEvent,
} from '../chat-image-preview-cache.js';
import { ImageLightbox } from './ImageLightbox.js';
import {
  CHAT_IMAGE_PATH_ATTR,
  collectChatImagePaths,
  resolveGalleryPosition,
  stepGallery,
} from '../chat-image-gallery.js';

export interface ChatLocalImagePreviewResult {
  dataUrl: string;
  alt?: string;
  /** Deterministic `${size}:${floor(mtimeMs)}` version fingerprint from the daemon. */
  fileVersion?: string;
  /**
   * tsk_5rf R2: streamed previews resolve a download-handle URL with a bounded
   * server-side TTL. The promise resolves long before the browser discovers the
   * handle is dead, so the loader supplies this hook and the component calls it
   * from the <img> error path. Without it a cached URL would be reused forever
   * and a retry could never mint a fresh handle.
   */
  onLoadFailed?: () => void;
}

export type ChatLocalImagePreviewPeek = (path: string) => {
  result: ChatLocalImagePreviewResult;
  isMaterialized: boolean;
  loaded: boolean;
  fileVersion?: string;
  lastRevalidatedAt?: number;
} | undefined;

export type ChatLocalImagePreviewMarkLoaded = (path: string) => void;
export type ChatLocalImagePreviewRevalidate = (path: string, options?: { force?: boolean }) => Promise<unknown>;
export type ChatLocalImagePreviewSubscribe = (
  path: string,
  listener: (event: ChatLocalImagePreviewUpdateEvent) => void,
) => () => void;

export type ChatLocalImagePreviewLoader = ((path: string) => Promise<ChatLocalImagePreviewResult | string>) & {
  peek?: ChatLocalImagePreviewPeek;
  markLoaded?: ChatLocalImagePreviewMarkLoaded;
  revalidate?: ChatLocalImagePreviewRevalidate;
  subscribe?: ChatLocalImagePreviewSubscribe;
  scopeKey?: string;
};
export type ChatLocalImagePreviewDownloadHandler = (path: string) => void | Promise<void>;

interface Props {
  path: string;
  loadImagePreview: ChatLocalImagePreviewLoader;
  onDownload?: ChatLocalImagePreviewDownloadHandler;
  caption?: ComponentChildren;
}

// tsk_5rf R2: a streamed preview resolves a URL, not bytes, so a resolved URL
// is NOT success. 'pending' means the URL is known and the browser is still
// fetching it; only the real <img> load event promotes it to 'ok', and an
// error demotes it to 'error' instead of leaving a broken image on screen.
type PreviewState =
  | { status: 'loading' }
  | { status: 'pending'; dataUrl: string; alt: string }
  | { status: 'ok'; dataUrl: string; alt: string }
  | { status: 'error' };

function basename(path: string): string {
  return path.split(/[/\\]/).pop() || path;
}

function resolvePeekPreview(
  loader: ChatLocalImagePreviewLoader,
  path: string,
): { state: Exclude<PreviewState, { status: 'loading' | 'error' }>; onLoadFailed?: () => void } | null {
  const peeked = loader.peek?.(path);
  if (!peeked || !peeked.result.dataUrl) return null;
  const alt = peeked.result.alt || basename(path);
  const ready = peeked.isMaterialized || peeked.loaded;
  return {
    state: ready
      ? { status: 'ok', dataUrl: peeked.result.dataUrl, alt }
      : { status: 'pending', dataUrl: peeked.result.dataUrl, alt },
    onLoadFailed: peeked.result.onLoadFailed,
  };
}

function samePreviewState(a: PreviewState, b: PreviewState): boolean {
  if (a.status !== b.status) return false;
  if ('dataUrl' in a && 'dataUrl' in b) {
    return a.dataUrl === b.dataUrl && a.alt === b.alt;
  }
  return true;
}

export function ChatLocalImagePreview({ path, loadImagePreview, onDownload, caption }: Props) {
  const { t } = useTranslation();
  const chatVisible = useContext(ChatVisibilityContext);
  const loadImagePreviewRef = useRef(loadImagePreview);
  loadImagePreviewRef.current = loadImagePreview;
  const effectScopeOrLoader = loadImagePreview.scopeKey ?? loadImagePreview;
  const initialPeekRef = useRef<ReturnType<typeof resolvePeekPreview> | undefined>(undefined);
  const didInitPeekRef = useRef(false);
  if (!didInitPeekRef.current) {
    didInitPeekRef.current = true;
    initialPeekRef.current = chatVisible ? resolvePeekPreview(loadImagePreview, path) : undefined;
  }
  const [preview, setPreview] = useState<PreviewState>(() => initialPeekRef.current?.state ?? { status: 'loading' });
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const thumbRef = useRef<HTMLImageElement>(null);
  // Gallery snapshot taken when the lightbox opens. Sampling once keeps paging
  // stable: streaming replies can append images while the viewer is open, and a
  // list that grew underneath would shift what "next" means mid-gesture.
  const [gallery, setGallery] = useState<string[]>([]);
  // Which image the viewer is showing. Starts at this thumbnail's own path and
  // moves independently of it as the user pages.
  const [shownPath, setShownPath] = useState(path);
  const [shown, setShown] = useState<PreviewState>({ status: 'loading' });
  const [retryTick, setRetryTick] = useState(0);
  const lastRetryTickRef = useRef(0);
  const onLoadFailedRef = useRef<(() => void) | undefined>(initialPeekRef.current?.onLoadFailed);
  const retainedPreviewUrlRef = useRef<string | undefined>(undefined);
  const retainedShownUrlRef = useRef<string | undefined>(undefined);
  const broadcastSeqRef = useRef(0);
  const shownBroadcastSeqRef = useRef(0);

  const syncRetainedPreviewUrl = useCallback((nextUrl: string | undefined) => {
    if (retainedPreviewUrlRef.current === nextUrl) return;
    const prev = retainedPreviewUrlRef.current;
    retainedPreviewUrlRef.current = nextUrl;
    if (nextUrl) retainChatImagePreviewUrl(nextUrl);
    if (prev) releaseChatImagePreviewUrl(prev);
  }, []);

  const syncRetainedShownUrl = useCallback((nextUrl: string | undefined) => {
    if (retainedShownUrlRef.current === nextUrl) return;
    const prev = retainedShownUrlRef.current;
    retainedShownUrlRef.current = nextUrl;
    if (nextUrl) retainChatImagePreviewUrl(nextUrl);
    if (prev) releaseChatImagePreviewUrl(prev);
  }, []);

  useEffect(() => () => {
    syncRetainedPreviewUrl(undefined);
    syncRetainedShownUrl(undefined);
  }, [syncRetainedPreviewUrl, syncRetainedShownUrl]);

  useEffect(() => {
    if (!chatVisible) return;
    let cancelled = false;
    const isRetry = retryTick !== lastRetryTickRef.current;
    lastRetryTickRef.current = retryTick;
    if (!isRetry) {
      setLightboxOpen(false);
      setShownPath(path);
    }

    const unsubscribe = loadImagePreviewRef.current.subscribe?.(path, (event) => {
      if (cancelled) return;
      broadcastSeqRef.current += 1;
      if (event.kind === 'deleted') {
        onLoadFailedRef.current = undefined;
        syncRetainedPreviewUrl(undefined);
        setPreview({ status: 'error' });
        setLightboxOpen(false);
        return;
      }
      const nextUrl = event.result.dataUrl;
      if (!nextUrl) return;
      const nextAlt = event.result.alt || basename(path);
      syncRetainedPreviewUrl(nextUrl);
      onLoadFailedRef.current = event.result.onLoadFailed;
      const nextState: Exclude<PreviewState, { status: 'loading' | 'error' }> = event.isMaterialized
        ? { status: 'ok', dataUrl: nextUrl, alt: nextAlt }
        : { status: 'pending', dataUrl: nextUrl, alt: nextAlt };
      setPreview((current) => (samePreviewState(current, nextState) ? current : nextState));
    });

    if (!isRetry) {
      const peeked = resolvePeekPreview(loadImagePreviewRef.current, path);
      if (peeked) {
        syncRetainedPreviewUrl(peeked.state.dataUrl);
        onLoadFailedRef.current = peeked.onLoadFailed;
        setPreview((current) => (samePreviewState(current, peeked.state) ? current : peeked.state));
        void loadImagePreviewRef.current.revalidate?.(path);
        return () => {
          cancelled = true;
          unsubscribe?.();
        };
      }
    }

    syncRetainedPreviewUrl(undefined);
    setPreview({ status: 'loading' });
    onLoadFailedRef.current = undefined;
    const loadSeq = broadcastSeqRef.current;

    loadImagePreviewRef.current(path)
      .then((result) => {
        if (cancelled || broadcastSeqRef.current !== loadSeq) return;
        const dataUrl = typeof result === 'string' ? result : result.dataUrl;
        if (!dataUrl) {
          syncRetainedPreviewUrl(undefined);
          setPreview({ status: 'error' });
          return;
        }
        // Retain BEFORE storing in state so LRU eviction during or after load
        // never revokes the URL while this mounted component owns it.
        syncRetainedPreviewUrl(dataUrl);
        onLoadFailedRef.current = typeof result === 'string' ? undefined : result.onLoadFailed;
        setPreview({
          status: 'pending',
          dataUrl,
          alt: typeof result === 'string' ? basename(path) : (result.alt || basename(path)),
        });
        // Also revalidate after an IndexedDB cache restore (fresh network loads
        // are skipped automatically by the cache cooldown window).
        if (!isRetry) {
          void loadImagePreviewRef.current.revalidate?.(path);
        }
      })
      .catch(() => {
        if (!cancelled && broadcastSeqRef.current === loadSeq) {
          syncRetainedPreviewUrl(undefined);
          setPreview({ status: 'error' });
        }
      });

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [chatVisible, path, effectScopeOrLoader, retryTick, syncRetainedPreviewUrl]);

  // Loads whatever the viewer is currently paged to. When that is this
  // thumbnail's own path the already-resolved preview is reused, so opening
  // never re-fetches; other paths go through the same loader, which the chat
  // view memoises, so paging back and forth is cheap.
  useEffect(() => {
    if (!lightboxOpen) {
      syncRetainedShownUrl(undefined);
      return;
    }
    if (shownPath === path) {
      if ('dataUrl' in preview) {
        syncRetainedShownUrl(preview.dataUrl);
      } else {
        syncRetainedShownUrl(undefined);
      }
      setShown(preview);
      return;
    }
    let cancelled = false;
    const unsubscribeShown = loadImagePreviewRef.current.subscribe?.(shownPath, (event) => {
      if (cancelled) return;
      shownBroadcastSeqRef.current += 1;
      if (event.kind === 'deleted') {
        syncRetainedShownUrl(undefined);
        setShown({ status: 'error' });
        return;
      }
      if (!event.result.dataUrl) return;
      syncRetainedShownUrl(event.result.dataUrl);
      setShown({
        status: 'ok',
        dataUrl: event.result.dataUrl,
        alt: event.result.alt || basename(shownPath),
      });
    });
    const peeked = resolvePeekPreview(loadImagePreviewRef.current, shownPath);
    if (peeked) {
      syncRetainedShownUrl(peeked.state.dataUrl);
      setShown({ status: 'ok', dataUrl: peeked.state.dataUrl, alt: peeked.state.alt });
      void loadImagePreviewRef.current.revalidate?.(shownPath);
      return () => {
        cancelled = true;
        unsubscribeShown?.();
      };
    }
    syncRetainedShownUrl(undefined);
    setShown({ status: 'loading' });
    const shownLoadSeq = shownBroadcastSeqRef.current;
    loadImagePreviewRef.current(shownPath)
      .then((result) => {
        if (cancelled || shownBroadcastSeqRef.current !== shownLoadSeq) return;
        const dataUrl = typeof result === 'string' ? result : result.dataUrl;
        if (!dataUrl) {
          syncRetainedShownUrl(undefined);
          setShown({ status: 'error' });
          return;
        }
        syncRetainedShownUrl(dataUrl);
        setShown({
          status: 'ok',
          dataUrl,
          alt: typeof result === 'string' ? basename(shownPath) : (result.alt || basename(shownPath)),
        });
        void loadImagePreviewRef.current.revalidate?.(shownPath);
      })
      .catch(() => {
        if (!cancelled && shownBroadcastSeqRef.current === shownLoadSeq) {
          syncRetainedShownUrl(undefined);
          setShown({ status: 'error' });
        }
      });
    return () => {
      cancelled = true;
      unsubscribeShown?.();
    };
  }, [lightboxOpen, shownPath, path, preview, effectScopeOrLoader, syncRetainedShownUrl]);

  const openLightbox = useCallback(() => {
    setGallery(collectChatImagePaths(thumbRef.current));
    setShownPath(path);
    setShown(preview);
    setLightboxOpen(true);
    void loadImagePreviewRef.current.revalidate?.(path);
  }, [path, preview]);

  const closeLightbox = useCallback(() => {
    setLightboxOpen(false);
    setShownPath(path);
  }, [path]);

  const navigate = useCallback((direction: -1 | 1) => {
    setShownPath((current) => stepGallery(gallery, current, direction) ?? current);
  }, [gallery]);

  if (preview.status === 'error') {
    // tsk_5rf R3: rendering null made a failed preview indistinguishable from a
    // message that never had an image, so a dead handle looked like nothing was
    // ever there. Surface a visible, labelled failure with one-tap retry.
    return (
      <span
        class="chat-local-image-preview chat-local-image-preview-error"
        title={path}
      >
        <span class="chat-local-image-preview-error-row">
          <span class="chat-local-image-preview-error-label">{t('file_browser.preview_error')}</span>
          <button
            type="button"
            class="chat-local-image-preview-retry-btn"
            data-copy-ignore="true"
            onClick={(e) => {
              e.stopPropagation();
              const onLoadFailed = onLoadFailedRef.current;
              onLoadFailedRef.current = undefined;
              onLoadFailed?.();
              setRetryTick((n) => n + 1);
            }}
          >
            {t('appUpdate.retry', 'Retry')}
          </button>
        </span>
        {caption && <span class="chat-local-image-preview-caption">{caption}</span>}
      </span>
    );
  }

  if (preview.status === 'loading') {
    return (
      <span class="chat-local-image-preview chat-local-image-preview-loading" aria-hidden={caption ? undefined : 'true'}>
        {caption && <span class="chat-local-image-preview-caption">{caption}</span>}
      </span>
    );
  }

  const settling = preview.status === 'pending';

  return (
    <>
      {settling && (
        <span class="chat-local-image-preview chat-local-image-preview-loading" aria-hidden="true" />
      )}
      {/* Deliberately NOT display:none while settling. The <img> uses
          loading="lazy", and a hidden image may never enter the viewport, so
          hiding it here would stop it ever loading and freeze the placeholder
          forever. The element stays in flow; an unloaded image paints nothing. */}
      <span class="chat-local-image-preview">
        <img
          ref={thumbRef}
          class="chat-local-image-preview-img"
          src={preview.dataUrl}
          alt={preview.alt}
          title={path}
          loading="lazy"
          decoding="async"
          {...{ [CHAT_IMAGE_PATH_ATTR]: path }}
          onLoad={() => {
            loadImagePreviewRef.current.markLoaded?.(path);
            setPreview((current) => (current.status === 'pending'
              ? { status: 'ok', dataUrl: current.dataUrl, alt: current.alt }
              : current));
          }}
          onError={(e) => {
            // Ignore late errors from an old src after a broadcast already replaced preview.dataUrl.
            const failedSrc = e.currentTarget.getAttribute('src');
            if (failedSrc && failedSrc !== preview.dataUrl) return;
            // A dead or expired handle must fail loudly, drop the element, and
            // evict the cached URL so the next attempt mints a fresh handle.
            const onLoadFailed = onLoadFailedRef.current;
            onLoadFailedRef.current = undefined;
            onLoadFailed?.();
            syncRetainedPreviewUrl(undefined);
            setPreview({ status: 'error' });
            setLightboxOpen(false);
          }}
          onClick={(e) => {
            e.stopPropagation();
            openLightbox();
          }}
        />
        {caption && <span class="chat-local-image-preview-caption">{caption}</span>}
      </span>
      {lightboxOpen && shown.status === 'ok' && (
        <ImageLightbox
          src={shown.dataUrl}
          alt={shown.alt}
          fileName={basename(shown.alt)}
          onDownload={onDownload ? () => onDownload(shownPath) : undefined}
          onClose={closeLightbox}
          onNavigate={gallery.length > 1 ? navigate : undefined}
          canPrev={resolveGalleryPosition(gallery, shownPath).canPrev}
          canNext={resolveGalleryPosition(gallery, shownPath).canNext}
        />
      )}
    </>
  );
}
