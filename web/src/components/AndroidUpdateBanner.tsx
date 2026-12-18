import { useEffect, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  cancelAndroidApkDownload,
  checkForAndroidApkUpdates,
  confirmPendingAndroidApkInstall,
  getAndroidApkUpdateStatus,
  installDownloadedAndroidApk,
  isCapacitorAndroid,
  setAndroidAutoUpdateEnabled,
  startAndroidApkDownload,
  startAndroidApkUpdateMonitoring,
  subscribeAndroidApkUpdateStatus,
  type AndroidApkUpdateStatus,
} from '../android-apk-updater.js';

const LATER_DISMISSED_STORAGE_KEY = 'imcodes_android_app_update_later_version';

interface Props {
  onOpenDownloads: () => void;
}

function readDeferredVersion(): string | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    return sessionStorage.getItem(LATER_DISMISSED_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeDeferredVersion(version: string): void {
  try {
    sessionStorage?.setItem(LATER_DISMISSED_STORAGE_KEY, version);
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

function clearDeferredVersion(): void {
  try {
    sessionStorage?.removeItem(LATER_DISMISSED_STORAGE_KEY);
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

export function AndroidUpdateBanner({ onOpenDownloads }: Props) {
  const { t } = useTranslation();
  const isAndroid = isCapacitorAndroid();

  const [status, setStatus] = useState<AndroidApkUpdateStatus>(() => getAndroidApkUpdateStatus());
  const [deferredVersion, setDeferredVersion] = useState<string | null>(() => readDeferredVersion());
  const [dismissedDownloadVersion, setDismissedDownloadVersion] = useState<string | null>(null);
  const [dismissedErrorText, setDismissedErrorText] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);

  const deferVersion = (version: string) => {
    writeDeferredVersion(version);
    setDeferredVersion(version);
  };

  useEffect(() => {
    if (!isAndroid) return;
    setStatus(getAndroidApkUpdateStatus());
    const unsubscribeStatus = subscribeAndroidApkUpdateStatus((next) => {
      setStatus(next);
      if (
        next.state !== 'downloaded' &&
        next.state !== 'permission_required' &&
        next.state !== 'pending_user_action' &&
        next.state !== 'installing'
      ) {
        setInstalling(false);
      }
    });
    const stopMonitoring = startAndroidApkUpdateMonitoring();
    return () => {
      unsubscribeStatus();
      stopMonitoring();
    };
  }, [isAndroid]);

  if (!isAndroid) return null;

  const renderAutoUpdateToggle = () => (
    <button
      type="button"
      class="btn pc-app-update-secondary"
      data-testid="android-app-update-auto-toggle"
      aria-pressed={status.autoUpdateEnabled}
      onClick={() => {
        setAndroidAutoUpdateEnabled(!status.autoUpdateEnabled);
      }}
    >
      {status.autoUpdateEnabled ? t('android_app_update.auto_update_on') : t('android_app_update.auto_update_off')}
    </button>
  );

  if (status.state === 'available') {
    const version = status.availableVersion ?? 'latest';
    if (deferredVersion === version) return null;
    return (
      <aside
        class="pc-app-update-banner android-app-update-banner is-available"
        role="status"
        aria-live="polite"
        data-testid="android-app-update-banner"
        data-update-state="available"
      >
        <div class="pc-app-update-copy">
          <div class="pc-app-update-title">
            {t('android_app_update.available_title', { version })}
          </div>
          <div class="pc-app-update-body">
            {status.isMeteredConnection
              ? t('android_app_update.available_metered_body', { version })
              : t('android_app_update.available_body', { version })}
          </div>
        </div>
        <div class="pc-app-update-actions">
          <button
            type="button"
            class="btn btn-primary pc-app-update-primary"
            data-testid="android-app-update-start"
            onClick={() => {
              clearDeferredVersion();
              setDeferredVersion(null);
              setDismissedDownloadVersion(null);
              void startAndroidApkDownload();
            }}
          >
            {t('android_app_update.update_now')}
          </button>
          {renderAutoUpdateToggle()}
          <button
            type="button"
            class="btn pc-app-update-secondary"
            data-testid="android-app-update-later"
            onClick={() => deferVersion(version)}
          >
            {t('android_app_update.later')}
          </button>
        </div>
      </aside>
    );
  }

  if (status.state === 'permission_required') {
    const version = status.availableVersion ?? 'latest';
    if (deferredVersion === version) return null;
    return (
      <aside
        class="pc-app-update-banner android-app-update-banner is-permission"
        role="status"
        aria-live="polite"
        data-testid="android-app-update-banner"
        data-update-state="permission_required"
      >
        <div class="pc-app-update-copy">
          <div class="pc-app-update-title">{t('android_app_update.permission_title')}</div>
          <div class="pc-app-update-body">{t('android_app_update.permission_body', { version })}</div>
        </div>
        <div class="pc-app-update-actions">
          <button
            type="button"
            class="btn btn-primary pc-app-update-primary"
            data-testid="android-app-update-install"
            disabled={installing}
            onClick={() => {
              if (installing) return;
              setInstalling(true);
              void installDownloadedAndroidApk({ openSettingsOnMissing: true }).finally(() => {
                setInstalling(false);
              });
            }}
          >
            {installing ? t('android_app_update.installing') : t('android_app_update.install_now')}
          </button>
          <button
            type="button"
            class="btn pc-app-update-secondary"
            data-testid="android-app-update-later"
            onClick={() => deferVersion(version)}
          >
            {t('android_app_update.later')}
          </button>
        </div>
      </aside>
    );
  }

  if (status.state === 'pending_user_action') {
    const version = status.availableVersion ?? 'latest';
    if (deferredVersion === version) return null;
    return (
      <aside
        class="pc-app-update-banner android-app-update-banner is-downloaded"
        role="status"
        aria-live="polite"
        data-testid="android-app-update-banner"
        data-update-state="pending_user_action"
      >
        <div class="pc-app-update-copy">
          <div class="pc-app-update-title">
            {t('android_app_update.pending_confirm_title', { version })}
          </div>
          <div class="pc-app-update-body">
            {t('android_app_update.pending_confirm_body', { version })}
          </div>
        </div>
        <div class="pc-app-update-actions">
          <button
            type="button"
            class="btn btn-primary pc-app-update-primary"
            data-testid="android-app-update-install"
            disabled={installing}
            onClick={() => {
              if (installing) return;
              setInstalling(true);
              void confirmPendingAndroidApkInstall().finally(() => {
                setInstalling(false);
              });
            }}
          >
            {installing ? t('android_app_update.installing') : t('android_app_update.confirm_install')}
          </button>
          <button
            type="button"
            class="btn pc-app-update-secondary"
            data-testid="android-app-update-later"
            onClick={() => deferVersion(version)}
          >
            {t('android_app_update.later')}
          </button>
        </div>
      </aside>
    );
  }

  if (status.state === 'installing') {
    const version = status.availableVersion ?? 'latest';
    return (
      <aside
        class="pc-app-update-banner android-app-update-banner is-downloading"
        role="status"
        aria-live="polite"
        data-testid="android-app-update-banner"
        data-update-state="installing"
      >
        <div class="pc-app-update-copy">
          <div class="pc-app-update-title">
            {t('android_app_update.installing_title', { version })}
          </div>
          <div class="pc-app-update-body">
            {t('android_app_update.installing_body', { version })}
          </div>
        </div>
      </aside>
    );
  }

  if (status.state === 'downloaded' && status.downloadedFilePath) {
    const version = status.availableVersion ?? 'latest';
    if (deferredVersion === version) return null;
    const bodyText = status.autoInstallDeferredReason === 'busy'
      ? t('android_app_update.downloaded_deferred_body', { version })
      : (status.installMethod === 'action_view' || status.requiresUserConfirmation)
        ? t('android_app_update.downloaded_action_view_body', { version })
        : t('android_app_update.downloaded_body', { version });
    return (
      <aside
        class="pc-app-update-banner android-app-update-banner is-downloaded"
        role="status"
        aria-live="polite"
        data-testid="android-app-update-banner"
        data-update-state="downloaded"
      >
        <div class="pc-app-update-copy">
          <div class="pc-app-update-title">
            {t('android_app_update.downloaded_title', { version })}
          </div>
          <div class="pc-app-update-body">{bodyText}</div>
        </div>
        <div class="pc-app-update-actions">
          <button
            type="button"
            class="btn btn-primary pc-app-update-primary"
            data-testid="android-app-update-install"
            disabled={installing}
            onClick={() => {
              if (installing) return;
              setInstalling(true);
              void installDownloadedAndroidApk({ openSettingsOnMissing: true }).finally(() => {
                setInstalling(false);
              });
            }}
          >
            {installing ? t('android_app_update.installing') : t('android_app_update.install_now')}
          </button>
          {renderAutoUpdateToggle()}
          <button
            type="button"
            class="btn pc-app-update-secondary"
            data-testid="android-app-update-later"
            onClick={() => deferVersion(version)}
          >
            {t('android_app_update.later')}
          </button>
        </div>
      </aside>
    );
  }

  if (status.state === 'downloading') {
    const version = status.availableVersion ?? 'latest';
    if (dismissedDownloadVersion === version) return null;
    const percent = Math.max(0, Math.min(100, Math.round(status.progress?.percent ?? 0)));
    return (
      <aside
        class="pc-app-update-banner android-app-update-banner is-downloading"
        role="status"
        aria-live="polite"
        data-testid="android-app-update-banner"
        data-update-state="downloading"
      >
        <div class="pc-app-update-copy">
          <div class="pc-app-update-title">
            {t('android_app_update.downloading_title', { version })}
          </div>
          <div class="pc-app-update-body">
            {t('android_app_update.downloading_body', { version, percent })}
          </div>
          <div
            class="pc-app-update-progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <div class="pc-app-update-progress-fill" style={{ width: `${percent}%` }} />
          </div>
        </div>
        <div class="pc-app-update-actions">
          <button
            type="button"
            class="btn pc-app-update-secondary"
            data-testid="android-app-update-cancel"
            onClick={() => {
              setDismissedDownloadVersion(null);
              void cancelAndroidApkDownload();
            }}
          >
            {t('android_app_update.cancel')}
          </button>
          {renderAutoUpdateToggle()}
          <button
            type="button"
            class="btn pc-app-update-secondary"
            data-testid="android-app-update-dismiss"
            onClick={() => setDismissedDownloadVersion(version)}
          >
            {t('android_app_update.dismiss')}
          </button>
        </div>
      </aside>
    );
  }

  if (status.state === 'error') {
    const errorText = status.error?.trim() || 'unknown';
    if (dismissedErrorText === errorText) return null;
    return (
      <aside
        class="pc-app-update-banner android-app-update-banner is-error"
        role="alert"
        data-testid="android-app-update-banner"
        data-update-state="error"
      >
        <div class="pc-app-update-copy">
          <div class="pc-app-update-title">{t('android_app_update.error_title')}</div>
          <div class="pc-app-update-body">{t('android_app_update.error_body', { error: errorText })}</div>
        </div>
        <div class="pc-app-update-actions">
          <button
            type="button"
            class="btn btn-primary pc-app-update-primary"
            data-testid="android-app-update-retry"
            onClick={() => {
              clearDeferredVersion();
              setDeferredVersion(null);
              setDismissedErrorText(null);
              if (status.downloadedFilePath) {
                void installDownloadedAndroidApk({ openSettingsOnMissing: true });
              } else {
                void checkForAndroidApkUpdates({ force: true });
              }
            }}
          >
            {t('android_app_update.retry')}
          </button>
          <button
            type="button"
            class="btn pc-app-update-secondary"
            data-testid="android-app-update-reinstall"
            onClick={onOpenDownloads}
          >
            {t('android_app_update.download_apk')}
          </button>
          <button
            type="button"
            class="btn pc-app-update-secondary"
            data-testid="android-app-update-dismiss"
            onClick={() => setDismissedErrorText(errorText)}
          >
            {t('android_app_update.dismiss')}
          </button>
        </div>
      </aside>
    );
  }

  return null;
}
