import { createPortal } from 'preact/compat';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { buildAttachmentDownloadUrl } from '../api.js';
import {
  forgetAttachmentPreview,
  getAttachmentPreview,
  getAttachmentPreviewScopeKey,
  isPreviewableImageName,
  type AttachmentPreviewScope,
} from '../attachment-preview-cache.js';
import { ATTACHMENT_PREVIEW_CHROME, ATTACHMENT_PREVIEW_MARGIN_PX, attachmentPreviewLeft, attachmentPreviewSize } from '../attachment-preview-size.js';
import { isHoverPreviewSuppressed, onHoverPreviewSuppressed } from '../hover-preview-gate.js';
import { ImageLightbox } from './ImageLightbox.js';
import { sanitizeUploadFilename } from '@shared/upload-filename.js';

/** Pause before the hover preview opens, so sweeping across chips does not flash them. */
const HOVER_PREVIEW_DELAY_MS = 140;
const POPOVER_GAP_PX = 8;
/**
 * Class of every overlay the chip opens (hover popover, lightbox, "loading" cover). They are rendered into <body> and take their
 * z-index from `--layer-attachment-preview` (styles.css): the chip sits in the composer, whose `.attachment-badges` is
 * `position: relative; z-index: 1`, so an overlay left inside it would rank as z-index 1 against the app bars and the
 * composer itself, however large its own number, and the phone's bars would cover the picture.
 */
export const ATTACHMENT_PREVIEW_LAYER_CLASS = 'attachment-preview-layer';
const toBody = (node: preact.ComponentChild) => createPortal(node, document.body);

export interface ComposerAttachmentBadgeProps {
  seq: number;
  name: string;
  path: string;
  /** Present for uploaded attachments; needed to load a preview after a reload. */
  attachmentId?: string;
  serverId?: string;
  sessionName?: string;
  /** Session name used for local attachment preview cache scoping (independent of download share scoping). */
  previewSessionName?: string | null;
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  /** True when the target account cannot be verified yet (e.g. mismatched WS with no prior match). */
  previewDisabled?: boolean;
  removing: boolean;
  onRemove(): void;
}

/**
 * One attachment chip in the composer. Image attachments preview on hover
 * (mouse) and on tap (touch, and click on desktop) so a pile of `#1 image.png`
 * chips can be told apart.
 */
export function ComposerAttachmentBadge({
  seq, name, path, attachmentId, serverId, sessionName, previewSessionName, externalRelayOrigin, accountUserId, previewDisabled = false, removing, onRemove,
}: ComposerAttachmentBadgeProps) {
  const { t } = useTranslation();
  const previewScope: AttachmentPreviewScope = {
    ...(externalRelayOrigin !== undefined ? { externalRelayOrigin } : {}),
    ...(accountUserId !== undefined ? { accountUserId } : {}),
    serverId: serverId ?? null,
    sessionName: (previewSessionName ?? sessionName) ?? null,
  };
  const targetIdentityKey = `${previewDisabled ? '__unresolved__\0' : ''}${getAttachmentPreviewScopeKey(path, previewScope)}`;
  // Keep the user-facing name untouched, but use the shared cross-platform
  // basename when deciding whether a restored upload is previewable.
  const storageName = sanitizeUploadFilename(name);
  const isImage = !previewDisabled && (isPreviewableImageName(name) || isPreviewableImageName(storageName) || isPreviewableImageName(path));
  const badgeRef = useRef<HTMLSpanElement | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const lastTargetKeyRef = useRef(targetIdentityKey);
  const [src, setSrc] = useState<string | null>(() => (isImage ? getAttachmentPreview(path, previewScope) ?? null : null));
  const [failed, setFailed] = useState(false);
  // The local copy is tried first; when the page cannot show it (a policy that blocks blob: images, a codec the webview lacks)
  // the uploaded file's authenticated download URL is tried once before giving up.
  const remoteTriedRef = useRef(false);
  // `viewport` is the window size when the bubble opened: the bubble is sized from it and from the picture's own pixels (see attachment-preview-size.ts).
  const [hover, setHover] = useState<{ left: number; bottom: number; viewport: { width: number; height: number } } | null>(null);
  // The picture's pixel size, known once the browser has decoded it (tied to the source it was read from).
  const [natural, setNatural] = useState<{ src: string; width: number; height: number } | null>(null);
  const [lightbox, setLightbox] = useState(false);

  // Reset per-target preview state immediately when relay/account/server/session/path changes
  // even if the parent reuses the same component instance.
  const targetChanged = lastTargetKeyRef.current !== targetIdentityKey;
  if (targetChanged) {
    lastTargetKeyRef.current = targetIdentityKey;
    requestEpochRef.current += 1;
    remoteTriedRef.current = false;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestEpochRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    remoteTriedRef.current = false;
    setSrc(isImage ? getAttachmentPreview(path, previewScope) ?? null : null);
    setFailed(false);
    setHover(null);
    setNatural(null);
    setLightbox(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetIdentityKey, isImage]);

  const effectiveSrc = targetChanged ? (isImage ? getAttachmentPreview(path, previewScope) ?? null : null) : src;
  const effectiveFailed = targetChanged ? false : failed;

  // Resolve a source lazily: the local object URL if we still have one, else
  // the authenticated download URL of the uploaded file.
  const ensureSource = () => {
    if (!isImage || effectiveSrc || effectiveFailed) return;
    const local = getAttachmentPreview(path, previewScope);
    if (local) { setSrc(local); return; }
    loadRemoteSource();
  };

  function loadRemoteSource() {
    if (!attachmentId || !serverId || remoteTriedRef.current) { setSrc(null); setFailed(true); return; }
    remoteTriedRef.current = true;
    const reqEpoch = requestEpochRef.current;
    const reqKey = targetIdentityKey;
    const request = externalRelayOrigin
      ? buildAttachmentDownloadUrl(serverId, attachmentId, sessionName, { externalRelayOrigin })
      : buildAttachmentDownloadUrl(serverId, attachmentId, sessionName);
    void request
      .then((nextUrl) => {
        if (!mountedRef.current || requestEpochRef.current !== reqEpoch || lastTargetKeyRef.current !== reqKey) return;
        setSrc(nextUrl);
      })
      .catch(() => {
        if (!mountedRef.current || requestEpochRef.current !== reqEpoch || lastTargetKeyRef.current !== reqKey) return;
        setSrc(null);
        setFailed(true);
      });
  }

  // The <img> reported an error for the current source.
  const onImageError = () => {
    if (effectiveSrc && effectiveSrc.startsWith('blob:')) {
      forgetAttachmentPreview(path, effectiveSrc, previewScope);
      setSrc(null);
      loadRemoteSource();
      return;
    }
    setSrc(null);
    setFailed(true);
  };

  const cancelHover = () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = null;
    setHover(null);
  };

  useEffect(() => {
    const unsubscribe = onHoverPreviewSuppressed(cancelHover);
    return () => {
      unsubscribe();
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
  }, []);

  const onPointerEnter = (event: PointerEvent) => {
    if (isHoverPreviewSuppressed()) return;
    // Touch has no hover; a tap opens the full preview instead.
    if (!isImage || event.pointerType !== 'mouse') return;
    ensureSource();
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null;
      const rect = badgeRef.current?.getBoundingClientRect();
      if (!rect) return;
      setHover({ left: rect.left, bottom: window.innerHeight - rect.top + POPOVER_GAP_PX, viewport: { width: window.innerWidth, height: window.innerHeight } });
    }, HOVER_PREVIEW_DELAY_MS);
  };

  const openFull = () => {
    if (!isImage) return;
    cancelHover();
    ensureSource();
    setLightbox(true);
  };

  return (
    <>
      <span
        ref={badgeRef}
        class={`attachment-badge${isImage ? ' is-previewable' : ''}`}
        title={`#${seq} ${path}`}
        data-attachment-seq={seq}
        onPointerEnter={onPointerEnter}
        onPointerMove={(event: PointerEvent) => { if (!hover && !hoverTimerRef.current) onPointerEnter(event); }}
        onPointerLeave={cancelHover}
      >
        {/*
          * R3 v2 PR-ρ — Surface the per-composer sequence number
          * as a `#N` prefix so the user can reference the file in
          * chat text via the same short tag (`#1`, `#2`, ...). The
          * counter resets on send (the attachments array is wiped
          * by `clearComposer`).
          */}
        {isImage ? (
          <button
            type="button"
            class="attachment-badge-main"
            onClick={openFull}
            aria-label={t('upload.preview_attachment', { seq, name })}
          >
            <span class="attachment-badge-icon" data-testid={`attachment-tag-${seq}`}>#{seq}</span>
            <span class="attachment-badge-name">{name}</span>
          </button>
        ) : (
          <>
            <span class="attachment-badge-icon" data-testid={`attachment-tag-${seq}`}>#{seq}</span>
            <span class="attachment-badge-name">{name}</span>
          </>
        )}
        <button
          class="attachment-badge-remove"
          disabled={removing}
          onClick={onRemove}
          title={removing ? t('upload.deleting') : t('common.delete')}
        >×</button>
      </span>
      {hover && isImage && !targetChanged && toBody((() => {
        const known = effectiveSrc && natural && natural.src === effectiveSrc ? natural : null;
        const box = known
          ? attachmentPreviewSize({
            viewport: hover.viewport,
            natural: known,
            availableHeight: hover.viewport.height - hover.bottom - ATTACHMENT_PREVIEW_MARGIN_PX,
          })
          : null;
        const left = box
          ? attachmentPreviewLeft({ anchorLeft: hover.left, outerWidth: box.width + ATTACHMENT_PREVIEW_CHROME.width, viewportWidth: hover.viewport.width })
          : Math.max(ATTACHMENT_PREVIEW_MARGIN_PX, hover.left);
        return (
          <div
            class={`attachment-hover-preview ${ATTACHMENT_PREVIEW_LAYER_CLASS}`}
            role="img"
            aria-label={name}
            style={{ left: `${left}px`, bottom: `${hover.bottom}px` }}
          >
            {effectiveSrc && (
              // The original picture (never a pre-shrunk copy), decoded off the main thread, shown at the size computed from its own pixels.
              <img
                src={effectiveSrc}
                alt={name}
                decoding="async"
                class={box ? undefined : 'is-measuring'}
                style={box ? { width: `${box.width}px`, height: `${box.height}px` } : undefined}
                onLoad={(event) => {
                  const img = event.currentTarget as HTMLImageElement;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) setNatural({ src: effectiveSrc, width: img.naturalWidth, height: img.naturalHeight });
                }}
                onError={onImageError}
              />
            )}
            {!box && (
              <span class="attachment-hover-preview-state">
                {effectiveFailed ? t('upload.preview_unavailable') : t('upload.preview_loading')}
              </span>
            )}
            <span class="attachment-hover-preview-caption">#{seq} {name}</span>
          </div>
        );
      })())}
      {lightbox && !targetChanged && effectiveSrc && (
        <ImageLightbox
          src={effectiveSrc}
          alt={name}
          fileName={name}
          onClose={() => setLightbox(false)}
          onImageError={onImageError}
          overlayClass={ATTACHMENT_PREVIEW_LAYER_CLASS}
        />
      )}
      {lightbox && !src && toBody(
        <div class={`attachment-lightbox-pending ${ATTACHMENT_PREVIEW_LAYER_CLASS}`} onClick={() => setLightbox(false)} role="presentation">
          <span>{failed ? t('upload.preview_unavailable') : t('upload.preview_loading')}</span>
        </div>,
      )}
    </>
  );
}
