/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { PcAppUpdateBanner } from '../../src/components/PcAppUpdateBanner.js';
import type { PcAppAutoUpdateStatus, PcAppBridge } from '../../src/native-platform.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key;
      const parts = Object.entries(opts)
        .filter(([k]) => k !== 'defaultValue')
        .map(([k, v]) => `${k}=${String(v)}`);
      return parts.length ? `${key}(${parts.join(',')})` : key;
    },
  }),
}));

const win = window as unknown as {
  __IMCODES_PC_APP__?: PcAppBridge;
  Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string };
};

const origUserAgent = navigator.userAgent;

function setUserAgent(ua: string) {
  Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
}

beforeEach(() => {
  delete win.__IMCODES_PC_APP__;
  delete win.Capacitor;
  sessionStorage.clear();
  setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36');
});

afterEach(() => {
  cleanup();
  delete win.__IMCODES_PC_APP__;
  delete win.Capacitor;
  sessionStorage.clear();
  setUserAgent(origUserAgent);
});

describe('PcAppUpdateBanner', () => {
  it('renders nothing in normal browsers, Capacitor mobile apps, and unpackaged dev Electron', async () => {
    const onOpenDownloads = vi.fn();
    const web = render(<PcAppUpdateBanner onOpenDownloads={onOpenDownloads} />);
    expect(web.container.querySelector('[data-testid="pc-app-update-banner"]')).toBeNull();
    cleanup();

    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
    const mobile = render(<PcAppUpdateBanner onOpenDownloads={onOpenDownloads} />);
    expect(mobile.container.querySelector('[data-testid="pc-app-update-banner"]')).toBeNull();
    cleanup();

    delete win.Capacitor;
    win.__IMCODES_PC_APP__ = {
      isElectron: true,
      platform: 'darwin',
      downloads: { revealFile: async () => true },
      updater: {
        getStatus: async () => ({
          enabled: false,
          currentVersion: '0.1.4',
          state: 'unavailable',
          availableVersion: null,
          downloadedVersion: null,
          progress: null,
          error: null,
        }),
        quitAndInstall: async () => false,
        subscribe: () => () => {},
      },
    };
    const devElectron = render(<PcAppUpdateBanner onOpenDownloads={onOpenDownloads} />);
    await waitFor(() => {
      expect(devElectron.container.querySelector('[data-testid="pc-app-update-banner"]')).toBeNull();
    });
  });

  it('shows auto-download progress, re-surfaces downloaded prompt after dismiss, deduplicates Restart & Update, and offers Retry + Reinstall on error', async () => {
    let listener: ((status: PcAppAutoUpdateStatus) => void) | null = null;
    const quitAndInstall = vi.fn(async () => true);
    const checkForUpdates = vi.fn(async () => ({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'checking' as const,
      availableVersion: null,
      downloadedVersion: null,
      progress: null,
      error: null,
    }));
    const onOpenDownloads = vi.fn();

    win.__IMCODES_PC_APP__ = {
      isElectron: true,
      platform: 'win32',
      downloads: { revealFile: async () => true },
      updater: {
        getStatus: async () => ({
          enabled: true,
          currentVersion: '0.1.4',
          state: 'downloading',
          availableVersion: '0.1.5',
          downloadedVersion: null,
          progress: { percent: 42.4, bytesPerSecond: 1024, transferred: 424, total: 1000 },
          error: null,
        }),
        checkForUpdates,
        quitAndInstall,
        subscribe: (cb) => {
          listener = cb;
          return () => {
            listener = null;
          };
        },
      },
    };

    const { container, getByTestId } = render(<PcAppUpdateBanner onOpenDownloads={onOpenDownloads} />);
    await waitFor(() => {
      expect(getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('downloading');
    });
    expect(container.textContent).toContain('percent=42');

    // Dismiss downloading banner -> hidden cleanly
    fireEvent.click(getByTestId('pc-app-update-dismiss'));
    expect(container.querySelector('[data-testid="pc-app-update-banner"]')).toBeNull();

    // Once update finishes downloading, actionable Restart & Update banner re-appears automatically
    listener!({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'downloaded',
      availableVersion: '0.1.5',
      downloadedVersion: '0.1.5',
      progress: null,
      error: null,
    });
    await waitFor(() => {
      expect(getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('downloaded');
    });

    const restartBtn = getByTestId('pc-app-update-restart') as HTMLButtonElement;
    fireEvent.click(restartBtn);
    fireEvent.click(restartBtn);
    expect(quitAndInstall).toHaveBeenCalledTimes(1);
    expect(restartBtn.disabled).toBe(true);

    // Async install failure clears restarting and offers Retry + Reinstall; Retry re-checks & restores actionable install
    listener!({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'error',
      availableVersion: null,
      downloadedVersion: null,
      progress: null,
      error: 'HTTP 502',
    });
    await waitFor(() => {
      expect(getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('error');
    });
    fireEvent.click(getByTestId('pc-app-update-retry'));
    expect(checkForUpdates).toHaveBeenCalledTimes(1);
    fireEvent.click(getByTestId('pc-app-update-reinstall'));
    expect(onOpenDownloads).toHaveBeenCalledTimes(1);

    listener!({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'downloaded',
      availableVersion: '0.1.5',
      downloadedVersion: '0.1.5',
      progress: null,
      error: null,
    });
    await waitFor(() => {
      expect(getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('downloaded');
    });
    const recoveredRestartBtn = getByTestId('pc-app-update-restart') as HTMLButtonElement;
    expect(recoveredRestartBtn.disabled).toBe(false);
    fireEvent.click(recoveredRestartBtn);
    fireEvent.click(recoveredRestartBtn);
    expect(quitAndInstall).toHaveBeenCalledTimes(2);
  });

  it('shows outdated shell fallback when updater is enabled but downloads.revealFile or updater.quitAndInstall is missing', async () => {
    const onOpenDownloads = vi.fn();

    // Case 1: updater enabled & up_to_date, but downloads.revealFile is missing -> outdated prompt appears
    win.__IMCODES_PC_APP__ = {
      isElectron: true,
      platform: 'darwin',
      downloads: {},
      updater: {
        getStatus: async () => ({
          enabled: true,
          currentVersion: '0.1.3',
          state: 'up_to_date',
          availableVersion: null,
          downloadedVersion: null,
          progress: null,
          error: null,
        }),
        quitAndInstall: async () => true,
        subscribe: () => () => {},
      },
    };
    const missingReveal = render(<PcAppUpdateBanner onOpenDownloads={onOpenDownloads} />);
    await waitFor(() => {
      expect(missingReveal.getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('outdated');
    });
    fireEvent.click(missingReveal.getByTestId('pc-app-update-download-latest'));
    expect(onOpenDownloads).toHaveBeenCalledTimes(1);
    cleanup();

    // Case 2: updater exists (even state='downloaded') without quitAndInstall -> never shows broken Restart & Update, falls back to outdated
    win.__IMCODES_PC_APP__ = {
      isElectron: true,
      platform: 'win32',
      downloads: { revealFile: async () => true },
      updater: {
        getStatus: async () => ({
          enabled: true,
          currentVersion: '0.1.3',
          state: 'downloaded',
          availableVersion: '0.1.5',
          downloadedVersion: '0.1.5',
          progress: null,
          error: null,
        }),
        subscribe: () => () => {},
      },
    };
    const missingRestart = render(<PcAppUpdateBanner onOpenDownloads={onOpenDownloads} />);
    await waitFor(() => {
      expect(missingRestart.getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('outdated');
    });
    expect(missingRestart.container.querySelector('[data-testid="pc-app-update-restart"]')).toBeNull();
    fireEvent.click(missingRestart.getByTestId('pc-app-update-download-latest'));
    expect(onOpenDownloads).toHaveBeenCalledTimes(2);
    fireEvent.click(missingRestart.getByTestId('pc-app-update-later'));
    expect(sessionStorage.getItem('imcodes_pc_app_outdated_dismissed')).toBe('1');
    expect(missingRestart.container.querySelector('[data-testid="pc-app-update-banner"]')).toBeNull();
  });

  it('prompts outdated Electron PC App shells to download latest and remembers dismissal per session', () => {
    setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/45.3.3 Chrome/131.0.0.0 Safari/537.36');
    win.__IMCODES_PC_APP__ = {
      isElectron: true,
      platform: 'win32',
      downloads: {},
    };
    const onOpenDownloads = vi.fn();

    const first = render(<PcAppUpdateBanner onOpenDownloads={onOpenDownloads} />);
    const banner = first.getByTestId('pc-app-update-banner');
    expect(banner.getAttribute('data-update-state')).toBe('outdated');
    fireEvent.click(first.getByTestId('pc-app-update-download-latest'));
    expect(onOpenDownloads).toHaveBeenCalledTimes(1);

    fireEvent.click(first.getByTestId('pc-app-update-later'));
    expect(first.container.querySelector('[data-testid="pc-app-update-banner"]')).toBeNull();
    expect(sessionStorage.getItem('imcodes_pc_app_outdated_dismissed')).toBe('1');
    cleanup();

    // Stays dismissed within same session on remount
    const second = render(<PcAppUpdateBanner onOpenDownloads={onOpenDownloads} />);
    expect(second.container.querySelector('[data-testid="pc-app-update-banner"]')).toBeNull();
  });

  it('renders installing state without dismiss actions, recovers from rejected/false quitAndInstall, and handles indeterminate download + manualRequestSeq re-surface + unknown states', async () => {
    let listener: ((status: PcAppAutoUpdateStatus) => void) | null = null;
    let shouldRejectInstall = false;
    let installResult = false;
    const quitAndInstall = vi.fn(async () => {
      if (shouldRejectInstall) throw new Error('IPC error');
      return installResult;
    });

    win.__IMCODES_PC_APP__ = {
      isElectron: true,
      platform: 'win32',
      downloads: { revealFile: async () => true },
      updater: {
        getStatus: async () => ({
          enabled: true,
          currentVersion: '0.1.4',
          state: 'available',
          availableVersion: '0.1.5',
          downloadedVersion: null,
          progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 },
          error: null,
          manualRequestSeq: 0,
        }),
        checkForUpdates: async () => ({
          enabled: true,
          currentVersion: '0.1.4',
          state: 'checking',
          availableVersion: null,
          downloadedVersion: null,
          progress: null,
          error: null,
          manualRequestSeq: 1,
        }),
        quitAndInstall,
        subscribe: (cb) => {
          listener = cb;
          return () => {
            listener = null;
          };
        },
      },
    };

    const { container, getByTestId } = render(<PcAppUpdateBanner onOpenDownloads={vi.fn()} />);
    await waitFor(() => {
      expect(getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('available');
    });
    expect(container.textContent).toContain('pc_app_update.downloading_indeterminate');
    const indBar = container.querySelector('[role="progressbar"]');
    expect(indBar?.getAttribute('aria-busy')).toBe('true');
    expect(container.querySelector('.pc-app-update-progress-fill.is-indeterminate')).not.toBeNull();

    // Dismiss download banner, then manual check increments manualRequestSeq -> re-surfaces
    fireEvent.click(getByTestId('pc-app-update-dismiss'));
    expect(container.querySelector('[data-testid="pc-app-update-banner"]')).toBeNull();
    listener!({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'downloading',
      availableVersion: '0.1.5',
      downloadedVersion: null,
      progress: { percent: 25, bytesPerSecond: 1000, transferred: 250, total: 1000 },
      error: null,
      manualRequestSeq: 1,
    });
    await waitFor(() => {
      expect(getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('downloading');
    });
    expect(container.textContent).toContain('percent=25');

    // Downloaded -> deferred via Later -> re-surfaced by manualRequestSeq: 2
    listener!({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'downloaded',
      availableVersion: '0.1.5',
      downloadedVersion: '0.1.5',
      progress: null,
      error: null,
      manualRequestSeq: 1,
    });
    await waitFor(() => {
      expect(getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('downloaded');
    });
    fireEvent.click(getByTestId('pc-app-update-later'));
    expect(container.querySelector('[data-testid="pc-app-update-banner"]')).toBeNull();
    listener!({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'downloaded',
      availableVersion: '0.1.5',
      downloadedVersion: '0.1.5',
      progress: null,
      error: null,
      manualRequestSeq: 2,
    });
    await waitFor(() => {
      expect(getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('downloaded');
    });

    // Error dismissed -> re-surfaced by manualRequestSeq: 3
    listener!({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'error',
      availableVersion: null,
      downloadedVersion: null,
      progress: null,
      error: 'Timeout',
      manualRequestSeq: 2,
    });
    await waitFor(() => {
      expect(getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('error');
    });
    fireEvent.click(getByTestId('pc-app-update-dismiss'));
    expect(container.querySelector('[data-testid="pc-app-update-banner"]')).toBeNull();
    listener!({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'error',
      availableVersion: null,
      downloadedVersion: null,
      progress: null,
      error: 'Timeout',
      manualRequestSeq: 3,
    });
    await waitFor(() => {
      expect(getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('error');
    });

    // Downloaded: returning false or rejecting recovers button enabled state cleanly
    listener!({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'downloaded',
      availableVersion: '0.1.5',
      downloadedVersion: '0.1.5',
      progress: null,
      error: null,
      manualRequestSeq: 3,
    });
    await waitFor(() => {
      expect(getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('downloaded');
    });

    installResult = false;
    fireEvent.click(getByTestId('pc-app-update-restart'));
    await waitFor(() => {
      expect((getByTestId('pc-app-update-restart') as HTMLButtonElement).disabled).toBe(false);
    });

    shouldRejectInstall = true;
    fireEvent.click(getByTestId('pc-app-update-restart'));
    await waitFor(() => {
      expect((getByTestId('pc-app-update-restart') as HTMLButtonElement).disabled).toBe(false);
    });

    // Succeeding install transitions into 'installing' banner with indeterminate progressbar & no dismiss/later controls
    shouldRejectInstall = false;
    installResult = true;
    fireEvent.click(getByTestId('pc-app-update-restart'));
    listener!({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'installing',
      availableVersion: '0.1.5',
      downloadedVersion: '0.1.5',
      progress: null,
      error: null,
      manualRequestSeq: 3,
    });
    await waitFor(() => {
      expect(getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('installing');
    });
    expect(container.textContent).toContain('pc_app_update.installing_title(version=0.1.5)');
    expect(container.textContent).toContain('pc_app_update.installing_body');
    expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-busy')).toBe('true');
    expect(container.querySelector('.pc-app-update-progress-fill.is-indeterminate')).not.toBeNull();
    expect(container.querySelector('[data-testid="pc-app-update-dismiss"]')).toBeNull();
    expect(container.querySelector('[data-testid="pc-app-update-later"]')).toBeNull();
    expect(container.querySelector('[data-testid="pc-app-update-restart"]')).toBeNull();

    // Unknown future state degrades cleanly to null
    listener!({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'unknown_future_state' as unknown as PcAppAutoUpdateStatus['state'],
      availableVersion: null,
      downloadedVersion: null,
      progress: null,
      error: null,
      manualRequestSeq: 3,
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="pc-app-update-banner"]')).toBeNull();
    });
  });

  it('offers Restart & Update retry on error when downloadedVersion is preserved, and keeps Retry check when absent', async () => {
    let listener: ((status: PcAppAutoUpdateStatus) => void) | null = null;
    const quitAndInstall = vi.fn(async () => true);
    const checkForUpdates = vi.fn(async () => ({
      enabled: true,
      currentVersion: '0.1.79',
      state: 'checking' as const,
      availableVersion: null,
      downloadedVersion: null,
      progress: null,
      error: null,
    }));
    const onOpenDownloads = vi.fn();

    win.__IMCODES_PC_APP__ = {
      isElectron: true,
      platform: 'darwin',
      downloads: { revealFile: async () => true },
      updater: {
        getStatus: async () => ({
          enabled: true,
          currentVersion: '0.1.79',
          state: 'error',
          availableVersion: '0.1.85',
          downloadedVersion: '0.1.85',
          progress: null,
          error: 'Timed out waiting for the app to quit and install after 90s.',
        }),
        checkForUpdates,
        quitAndInstall,
        subscribe: (cb) => {
          listener = cb;
          return () => {
            listener = null;
          };
        },
      },
    };

    const { container, getByTestId } = render(<PcAppUpdateBanner onOpenDownloads={onOpenDownloads} />);
    await waitFor(() => {
      expect(getByTestId('pc-app-update-banner').getAttribute('data-update-state')).toBe('error');
    });

    // Preserved downloadedVersion shows Restart & Update primary action instead of check Retry
    const restartBtn = getByTestId('pc-app-update-restart') as HTMLButtonElement;
    expect(restartBtn.textContent).toBe('pc_app_update.restart_and_update');
    expect(container.querySelector('[data-testid="pc-app-update-retry"]')).toBeNull();
    expect(getByTestId('pc-app-update-reinstall')).not.toBeNull();
    expect(getByTestId('pc-app-update-dismiss')).not.toBeNull();

    fireEvent.click(restartBtn);
    await waitFor(() => {
      expect(quitAndInstall).toHaveBeenCalledTimes(1);
    });
    expect(checkForUpdates).not.toHaveBeenCalled();

    // Returning error without downloadedVersion falls back to checkForUpdates Retry button
    listener!({
      enabled: true,
      currentVersion: '0.1.79',
      state: 'error',
      availableVersion: null,
      downloadedVersion: null,
      progress: null,
      error: 'Network error',
    });
    await waitFor(() => {
      expect(getByTestId('pc-app-update-retry')).not.toBeNull();
    });
    expect(container.querySelector('[data-testid="pc-app-update-restart"]')).toBeNull();
    fireEvent.click(getByTestId('pc-app-update-retry'));
    expect(checkForUpdates).toHaveBeenCalledTimes(1);
  });
});
