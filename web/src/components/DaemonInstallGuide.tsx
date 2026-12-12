import type { ComponentChildren } from 'preact';
import { useTranslation } from 'react-i18next';
import { NPM_TENCENT_MIRROR_REGISTRY, type DaemonBindCommands } from '@shared/api-key-bind.js';
import {
  detectCurrentDesktopPlatform,
  handleClientDownloadClick,
  resolveClientDownloadUrls,
  type DesktopDownloadPlatform,
} from '../client-downloads.js';

export interface DaemonInstallGuideCopyTargets {
  unix: string;
  win: string;
  bind: string;
  npm: string;
}

export interface DaemonInstallGuideProps {
  commands: DaemonBindCommands;
  hasRealBindKey?: boolean;
  downloadBaseUrl?: string | null;
  canCopy?: boolean;
  copiedTarget: string | null;
  onCopy?: (targetId: string, text: string) => void;
  copyTargets?: DaemonInstallGuideCopyTargets;
  unixCopyLabelKey?: string;
  compactButtons?: boolean;
  extraRows?: ComponentChildren;
  pendingHint?: string | null;
}

const DEFAULT_COPY_TARGETS: DaemonInstallGuideCopyTargets = {
  unix: 'unix',
  win: 'win',
  bind: 'bind',
  npm: 'npm',
};

interface DesktopInstallerOption {
  id: string;
  platform: DesktopDownloadPlatform;
  label: string;
  url: string;
}

/**
 * Shared setup guide rendering CLI one-line install+bind (Linux/macOS & Windows),
 * direct desktop app downloads, existing-daemon bind, and explicit npm fallback.
 */
export function DaemonInstallGuide({
  commands,
  hasRealBindKey = true,
  downloadBaseUrl,
  canCopy = true,
  copiedTarget,
  onCopy,
  copyTargets = DEFAULT_COPY_TARGETS,
  unixCopyLabelKey = 'api_key.copy_install_bind_unix',
  compactButtons = false,
  extraRows,
  pendingHint = null,
}: DaemonInstallGuideProps) {
  const { t } = useTranslation();
  const downloadUrls = resolveClientDownloadUrls(downloadBaseUrl);
  const currentPlatform = detectCurrentDesktopPlatform();
  const btnStyle = compactButtons
    ? { fontSize: 11, whiteSpace: 'nowrap' as const }
    : { whiteSpace: 'nowrap' as const };

  const unixCmd = hasRealBindKey ? commands.unixInstallBind : commands.unixInstallOnly;
  const winCmd = hasRealBindKey ? commands.windowsInstallBind : commands.windowsInstallOnly;
  const npmCmd = hasRealBindKey ? commands.npmInstallBind : commands.npmFallback;
  const unixLabelKey = hasRealBindKey ? unixCopyLabelKey : 'api_key.copy_install_unix';
  const winLabelKey = hasRealBindKey ? 'api_key.copy_install_bind_win' : 'api_key.copy_install_win';
  const npmLabelKey = hasRealBindKey ? 'api_key.copy_npm_install_bind' : 'api_key.copy_npm_install';

  const desktopOptions: DesktopInstallerOption[] = [
    {
      id: 'mac-arm64',
      platform: 'macos',
      label: `${t('client_downloads.mac_title')} · ${t('client_downloads.mac_arm64')}`,
      url: downloadUrls.macArm64,
    },
    {
      id: 'mac-intel',
      platform: 'macos',
      label: `${t('client_downloads.mac_title')} · ${t('client_downloads.mac_intel')}`,
      url: downloadUrls.macIntel,
    },
    {
      id: 'windows',
      platform: 'windows',
      label: `${t('client_downloads.win_title')} · ${t('client_downloads.win_installer')}`,
      url: downloadUrls.windows,
    },
    {
      id: 'linux-deb',
      platform: 'linux',
      label: `${t('client_downloads.linux_title')} · ${t('client_downloads.linux_deb')}`,
      url: downloadUrls.linuxDeb,
    },
    {
      id: 'linux-sh',
      platform: 'linux',
      label: `${t('client_downloads.linux_title')} · ${t('client_downloads.linux_sh')}`,
      url: downloadUrls.linuxSh,
    },
  ];

  return (
    <div class="api-key-banner-grid daemon-install-guide">
      {pendingHint && (
        <div class="api-key-banner-hint daemon-guide-pending-hint">{pendingHint}</div>
      )}

      {/* Option 1: One-line CLI install (+ bind when key is available) */}
      <div class="daemon-guide-section">
        <div class="daemon-guide-section-title">{t('api_key.cli_install_section_title')}</div>
        <div class="daemon-guide-stack">
          <div>
            <div class="api-key-banner-label">{t('api_key.unix_install_bind_command')}</div>
            <div class="api-key-banner-row">
              <code class="api-key-banner-code">{unixCmd}</code>
              {canCopy && onCopy && (
                <button
                  type="button"
                  class="btn btn-primary"
                  style={btnStyle}
                  onClick={() => onCopy(copyTargets.unix, unixCmd)}
                >
                  {copiedTarget === copyTargets.unix ? t('api_key.copied') : t(unixLabelKey)}
                </button>
              )}
            </div>
          </div>

          <div>
            <div class="api-key-banner-label">{t('api_key.win_install_bind_command')}</div>
            <div class="api-key-banner-row">
              <code class="api-key-banner-code">{winCmd}</code>
              {canCopy && onCopy && (
                <button
                  type="button"
                  class="btn btn-secondary"
                  style={btnStyle}
                  onClick={() => onCopy(copyTargets.win, winCmd)}
                >
                  {copiedTarget === copyTargets.win ? t('api_key.copied') : t(winLabelKey)}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Option 2: Direct Desktop App download (zero setup) */}
      <div class="daemon-guide-section daemon-guide-desktop-card">
        <div class="daemon-guide-section-title">{t('api_key.desktop_install_title')}</div>
        <div class="daemon-guide-desktop-links">
          {desktopOptions.map((opt) => {
            const isCurrent = currentPlatform === opt.platform;
            return (
              <a
                key={opt.id}
                href={opt.url}
                target="_blank"
                rel="noopener noreferrer"
                class={`btn btn-secondary daemon-guide-download-link${isCurrent ? ' is-current-os' : ''}`}
                data-desktop-platform={opt.platform}
                data-download-id={opt.id}
                onClick={(e) => handleClientDownloadClick(e, opt.url)}
              >
                <span>{opt.label}</span>
                {isCurrent && (
                  <span class="daemon-guide-os-badge">{t('api_key.desktop_recommended_badge')}</span>
                )}
              </a>
            );
          })}
        </div>
        <div class="api-key-banner-hint" style={{ marginTop: 8, marginBottom: 0 }}>
          {t('api_key.desktop_install_hint')}
        </div>
      </div>

      {/* Option 3: Existing daemon bind */}
      <div class="daemon-guide-section">
        <div class="api-key-banner-label">{t('api_key.bind_existing_title')}</div>
        <div class="api-key-banner-row">
          <code class="api-key-banner-code">{commands.bindOnly}</code>
          {canCopy && onCopy && (
            <button
              type="button"
              class="btn btn-secondary"
              style={btnStyle}
              onClick={() => onCopy(copyTargets.bind, commands.bindOnly)}
            >
              {copiedTarget === copyTargets.bind ? t('api_key.copied') : t('api_key.copy_bind_command')}
            </button>
          )}
        </div>
        {!hasRealBindKey && (
          <div class="api-key-banner-hint" style={{ marginTop: 6, marginBottom: 0 }}>
            {t('api_key.bind_template_replace_hint')}
          </div>
        )}
      </div>

      {extraRows}

      {/* Fallback: explicit manual npm install (+ bind when key is available) */}
      <div class="daemon-guide-section daemon-guide-fallback">
        <div class="api-key-banner-label">{t('api_key.npm_fallback_title')}</div>
        <div class="api-key-banner-row">
          <code class="api-key-banner-code">{npmCmd}</code>
          {canCopy && onCopy && (
            <button
              type="button"
              class="btn btn-secondary"
              style={btnStyle}
              onClick={() => onCopy(copyTargets.npm, npmCmd)}
            >
              {copiedTarget === copyTargets.npm ? t('api_key.copied') : t(npmLabelKey)}
            </button>
          )}
        </div>
        <div class="api-key-banner-hint" style={{ marginTop: 6, marginBottom: 0 }}>
          {t('api_key.npm_fallback_mirror_hint')}{' '}
          <code class="daemon-guide-inline-code">{`--registry=${NPM_TENCENT_MIRROR_REGISTRY}`}</code>
        </div>
      </div>
    </div>
  );
}
