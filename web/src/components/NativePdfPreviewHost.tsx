import { useEffect, useRef } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { PdfLocalPreview } from './PdfLocalPreview.js';
import type {
  OfficePreviewControlsHandle,
  OfficePreviewEmbeddedControlsState,
} from './OfficePreview.js';

export interface NativePdfPreviewHostProps {
  data: ArrayBuffer;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  hasRemoteTarget: boolean;
  canOpenInOnlyOffice: boolean;
  onOpenInOnlyOffice?: () => void;
  downloadUrl?: string;
  downloadFileName?: string;
  onDownload?: () => void;
  onEmbeddedControlsStateChange?: (state: OfficePreviewEmbeddedControlsState | null) => void;
  controlsHandleRef?: { current: OfficePreviewControlsHandle | null };
  onNativePreviewOpened?: (info: { mode: 'view'; fileType: 'pdf' }) => void;
}

function ExitFullscreenIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M8 3v3a2 2 0 0 1-2 2H3" />
      <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
      <path d="M3 16h3a2 2 0 0 1 2 2v3" />
      <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
    </svg>
  );
}

export function NativePdfPreviewHost({
  data,
  isFullscreen,
  onToggleFullscreen,
  hasRemoteTarget,
  canOpenInOnlyOffice,
  onOpenInOnlyOffice,
  downloadUrl,
  downloadFileName,
  onDownload,
  onEmbeddedControlsStateChange,
  controlsHandleRef,
  onNativePreviewOpened,
}: NativePdfPreviewHostProps) {
  const { t } = useTranslation();
  const onToggleFullscreenRef = useRef(onToggleFullscreen);
  onToggleFullscreenRef.current = onToggleFullscreen;
  const onOpenInOnlyOfficeRef = useRef(onOpenInOnlyOffice);
  onOpenInOnlyOfficeRef.current = onOpenInOnlyOffice;
  const onDownloadRef = useRef(onDownload);
  onDownloadRef.current = onDownload;
  const onControlsChangeRef = useRef(onEmbeddedControlsStateChange);
  onControlsChangeRef.current = onEmbeddedControlsStateChange;
  const onNativePreviewOpenedRef = useRef(onNativePreviewOpened);
  onNativePreviewOpenedRef.current = onNativePreviewOpened;
  const openedNotifiedRef = useRef(false);

  const hasDownloadAction = Boolean(onDownload);

  useEffect(() => {
    if (!controlsHandleRef) return;
    const handle: OfficePreviewControlsHandle = {
      toggleFullscreen: () => onToggleFullscreenRef.current(),
      fallbackLocal: () => {},
      ...(canOpenInOnlyOffice && onOpenInOnlyOfficeRef.current
        ? { openInOnlyOffice: () => onOpenInOnlyOfficeRef.current?.() }
        : {}),
      ...(onDownloadRef.current ? { triggerDownload: () => onDownloadRef.current?.() } : {}),
    };
    controlsHandleRef.current = handle;
    return () => {
      if (controlsHandleRef.current === handle) {
        controlsHandleRef.current = null;
      }
    };
  }, [controlsHandleRef, canOpenInOnlyOffice, hasDownloadAction]);

  useEffect(() => {
    onControlsChangeRef.current?.({
      canEdit: false,
      mode: 'view',
      canFallbackLocal: false,
      canOpenInOnlyOffice: hasRemoteTarget && canOpenInOnlyOffice,
      isFullscreen,
      allowDownload: true,
      downloadUrl: downloadUrl || undefined,
      downloadFileName: downloadFileName || undefined,
      hasDownloadAction,
    });
    return () => {
      onControlsChangeRef.current?.(null);
    };
  }, [
    hasRemoteTarget,
    canOpenInOnlyOffice,
    isFullscreen,
    downloadUrl,
    downloadFileName,
    hasDownloadAction,
  ]);

  const handleLoaded = () => {
    if (openedNotifiedRef.current) return;
    openedNotifiedRef.current = true;
    onNativePreviewOpenedRef.current?.({ mode: 'view', fileType: 'pdf' });
  };

  const exitLabel = t('office_preview.exit_fullscreen', 'Exit Fullscreen');

  return (
    <div
      className={`pdf-local-preview-host${isFullscreen ? ' is-fullscreen' : ''}`}
      data-testid="pdf-local-preview-host"
    >
      {isFullscreen && (
        <button
          type="button"
          className="pdf-local-preview-exit-fullscreen"
          data-testid="pdf-local-preview-exit-fullscreen"
          aria-label={exitLabel}
          title={exitLabel}
          onClick={onToggleFullscreen}
        >
          <ExitFullscreenIcon />
        </button>
      )}
      <div className="pdf-local-preview-viewport">
        <PdfLocalPreview data={data} onLoaded={handleLoaded} />
      </div>
    </div>
  );
}
