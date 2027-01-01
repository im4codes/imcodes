import { useEffect, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { isMobileOnlyOfficeViewport, subscribeOnlyOfficeViewportChange } from '../onlyoffice-viewport.js';
import type {
  OfficePreviewControlsHandle,
  OfficePreviewEmbeddedControlsState,
} from './OfficePreview.js';

export interface FileBrowserMobileOfficeControlsProps {
  state: OfficePreviewEmbeddedControlsState | null;
  controlsHandleRef: { current: OfficePreviewControlsHandle | null };
  /** True when FileBrowser already renders its own transfer-backed Download button (`serverId && preview.downloadId`). */
  hasNativeDownload?: boolean;
}

export function FileBrowserMobileOfficeControls({
  state,
  controlsHandleRef,
  hasNativeDownload = false,
}: FileBrowserMobileOfficeControlsProps) {
  const { t } = useTranslation();
  const [isMobile, setIsMobile] = useState<boolean>(isMobileOnlyOfficeViewport);

  useEffect(() => subscribeOnlyOfficeViewportChange(() => {
    setIsMobile(isMobileOnlyOfficeViewport());
  }), []);

  if (!isMobile || !state) return null;

  const fullscreenLabel = state.isFullscreen
    ? t('office_preview.exit_fullscreen', 'Exit Fullscreen')
    : t('office_preview.fullscreen', 'Fullscreen');
  const downloadLabel = t('office_preview.download', 'Download');
  const showOfficeDownload =
    !hasNativeDownload
    && Boolean(state.allowDownload)
    && Boolean(state.hasDownloadAction || state.downloadUrl);

  return (
    <>
      {state.canEdit && (
        <div class="cloud-docs-mobile-mode-toggle" role="group" aria-label={t('office_preview.mode_edit', 'Collaborate / Edit')}>
          <button
            type="button"
            class={`fb-diff-toggle${state.mode === 'view' ? ' active' : ''}`}
            data-testid="fb-preview-mode-view"
            aria-pressed={state.mode === 'view'}
            onClick={() => controlsHandleRef.current?.setMode?.('view')}
          >
            {t('office_preview.mode_view', 'Preview')}
          </button>
          <button
            type="button"
            class={`fb-diff-toggle${state.mode === 'edit' ? ' active' : ''}`}
            data-testid="fb-preview-mode-edit"
            aria-pressed={state.mode === 'edit'}
            onClick={() => controlsHandleRef.current?.setMode?.('edit')}
          >
            {t('office_preview.mode_edit', 'Co-Edit')}
          </button>
        </div>
      )}
      <button
        type="button"
        class="fb-diff-toggle"
        data-testid="fb-preview-fullscreen"
        aria-label={fullscreenLabel}
        title={fullscreenLabel}
        aria-pressed={state.isFullscreen}
        onClick={() => controlsHandleRef.current?.toggleFullscreen()}
      >
        {fullscreenLabel}
      </button>
      {showOfficeDownload && (
        state.hasDownloadAction ? (
          <button
            type="button"
            class="fb-diff-toggle"
            data-testid="fb-preview-office-download"
            aria-label={downloadLabel}
            title={downloadLabel}
            onClick={() => controlsHandleRef.current?.triggerDownload?.()}
          >
            {downloadLabel}
          </button>
        ) : state.downloadUrl ? (
          <a
            class="fb-diff-toggle"
            data-testid="fb-preview-office-download"
            href={state.downloadUrl}
            download={state.downloadFileName || true}
            aria-label={downloadLabel}
            title={downloadLabel}
          >
            {downloadLabel}
          </a>
        ) : null
      )}
      {state.canFallbackLocal && (
        <button
          type="button"
          class="fb-diff-toggle"
          data-testid="fb-preview-local-fallback"
          onClick={() => controlsHandleRef.current?.fallbackLocal()}
        >
          {t('office_preview.local_preview', 'Local Preview')}
        </button>
      )}
      {state.canOpenInOnlyOffice && (
        <button
          type="button"
          class="fb-diff-toggle"
          data-testid="fb-preview-open-onlyoffice"
          onClick={() => controlsHandleRef.current?.openInOnlyOffice?.()}
        >
          {t('office_preview.open_with_onlyoffice', 'Open in ONLYOFFICE')}
        </button>
      )}
    </>
  );
}
