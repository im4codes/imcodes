import { useTranslation } from 'react-i18next';
import { isNative } from '../native.js';
import { RemoteDesktopGlyphIcon } from './DaemonRemoteDesktopControl.js';

export interface MobileServerMenuToolbarProps {
  onHome: () => void;
  onChangeServer: () => void;
  onOpenControlledNodes: () => void;
  onScanQr?: () => void;
  /** Optional override for testing native vs web gating; defaults to production isNative() */
  isNativeApp?: boolean;
}

export function MobileServerMenuToolbar({
  onHome,
  onChangeServer,
  onOpenControlledNodes,
  onScanQr,
  isNativeApp,
}: MobileServerMenuToolbarProps) {
  const { t } = useTranslation();
  const nativeActive = typeof isNativeApp === 'boolean' ? isNativeApp : isNative();

  return (
    <>
      <div class="mobile-server-menu-top-row">
        <button
          type="button"
          class="mobile-server-menu-item mobile-server-menu-home"
          onClick={onHome}
        >
          {t('mobile_menu.home', { defaultValue: '← Home' })}
        </button>
        {nativeActive && (
          <button
            type="button"
            class="mobile-server-menu-item mobile-server-menu-change"
            onClick={onChangeServer}
            title={t('mobile_menu.change_server', { defaultValue: '⇄ Switch Cloud Server' })}
          >
            {t('mobile_menu.change_server', { defaultValue: '⇄ Switch Cloud Server' })}
          </button>
        )}
      </div>
      <div class="mobile-server-menu-desk-row">
        <button
          type="button"
          class="mobile-server-menu-item mobile-server-menu-controlled-nodes"
          onClick={onOpenControlledNodes}
        >
          <RemoteDesktopGlyphIcon size={15} />
          <span>{t('controlled_nodes.title', { defaultValue: 'AI Desk' })}</span>
        </button>
        {onScanQr && (
          <button
            type="button"
            class="mobile-server-menu-scan"
            data-testid="mobile-menu-scan-qr-btn"
            aria-label={t('qr_auth.scanner.trigger_label', { defaultValue: 'Scan QR' })}
            title={t('qr_auth.scanner.trigger_label', { defaultValue: 'Scan QR' })}
            onClick={onScanQr}
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 8V5a1 1 0 0 1 1-1h3" />
              <path d="M16 4h3a1 1 0 0 1 1 1v3" />
              <path d="M20 16v3a1 1 0 0 1-1 1h-3" />
              <path d="M8 20H5a1 1 0 0 1-1-1v-3" />
              <path d="M4 12h16" />
            </svg>
          </button>
        )}
      </div>
    </>
  );
}
