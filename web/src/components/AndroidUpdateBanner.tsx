import { useEffect, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  cancelAndroidApkDownload,
  checkForAndroidApkUpdates,
  getAndroidApkUpdateStatus,
  installDownloadedAndroidApk,
  isCapacitorAndroid,
  startAndroidApkUpdateMonitoring,
  subscribeAndroidApkUpdateStatus,
  type AndroidApkUpdateStatus,
} from '../android-apk-updater.js';

interface Props {
  onOpenDownloads: () => void;
}

export function AndroidUpdateBanner({ onOpenDownloads }: Props) {
  const { t } = useTranslation();
  const isAndroid = isCapacitorAndroid();

  const [status, setStatus] = useState<AndroidApkUpdateStatus>(() => getAndroidApkUpdateStatus());
  const [deferredVersion, setDeferredVersion] = useState<string | null>(null);
  const [dismissedDownloadVersion, setDismissedDownloadVersion] = useState<string | null>(null);
  const [dismissedErrorText, setDismissedErrorText] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    if (!isAndroid) return;
    setStatus(getAndroidApkUpdateStatus());
    const unsubscribeStatus = subscribeAndroidApkUpdateStatus((next) => {
      setStatus(next);
      if (next.state !== 'downloaded' && next.state !== 'permission_required') {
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
              void installDownloadedAndroidApk().finally(() => {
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
            onClick={() => setDeferredVersion(version)}
          >
            {t('android_app_update.later')}
          </button>
        </div>
      </aside>
    );
  }

  if (status.state === 'downloaded' && status.downloadedFilePath) {
    const version = status.availableVersion ?? 'latest';
    if (deferredVersion === version) return null;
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
          <div class="pc-app-update-body">
            {t('android_app_update.downloaded_body', { version })}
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
              void installDownloadedAndroidApk().finally(() => {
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
            onClick={() => setDeferredVersion(version)}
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
              setDismissedDownloadVersion(version);
              void cancelAndroidApkDownload();
            }}
          >
            {t('android_app_update.cancel')}
          </button>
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
              setDismissedErrorText(null);
              void checkForAndroidApkUpdates({ force: true });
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
