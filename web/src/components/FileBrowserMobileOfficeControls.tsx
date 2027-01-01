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
}

export function FileBrowserMobileOfficeControls({
  state,
  controlsHandleRef,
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

  return (
    <>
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
