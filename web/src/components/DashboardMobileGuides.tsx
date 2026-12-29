import { useTranslation } from 'react-i18next';
import { resolveClientDownloadUrls } from '../client-downloads.js';
import { DesktopLinkShareActions } from './DesktopLinkShareActions.js';

interface ControlledNodesCardProps {
  onOpenControlledNodes: () => void;
}

export function DashboardControlledNodesCard({ onOpenControlledNodes }: ControlledNodesCardProps) {
  const { t } = useTranslation();

  return (
    <section
      class="dashboard-card dashboard-controlled-nodes-card"
      data-testid="dashboard-empty-controlled-nodes-card"
    >
      <div class="dashboard-card-header" style={{ flexWrap: 'wrap', gap: 12, alignItems: 'center', marginBottom: 0 }}>
        <div style={{ minWidth: 0, flex: '1 1 200px' }}>
          <h2 class="dashboard-card-title">{t('controlled_nodes.empty_dashboard_card.title')}</h2>
          <p class="dashboard-card-subtitle">{t('controlled_nodes.empty_dashboard_card.subtitle')}</p>
        </div>
        <button
          type="button"
          class="btn btn-primary"
          data-testid="dashboard-empty-controlled-nodes-btn"
          style={{ flex: '0 0 auto' }}
          onClick={onOpenControlledNodes}
        >
          {t('controlled_nodes.empty_dashboard_card.cta')}
        </button>
      </div>
    </section>
  );
}

interface MobileDesktopPromptCardProps {
  onOpenDownloads?: () => void;
}

export function DashboardMobileDesktopPromptCard({ onOpenDownloads }: MobileDesktopPromptCardProps) {
  const { t } = useTranslation();
  const urls = resolveClientDownloadUrls();
  const shareTitle = t('client_downloads.share_title');
  const shareText = t('client_downloads.share_text');

  const platforms = [
    {
      id: 'mac',
      label: t('client_downloads.mac_title'),
      url: urls.pcAppMac,
      copyTestId: 'mobile-desktop-copy-mac',
      shareTestId: 'mobile-desktop-share-mac',
    },
    {
      id: 'win',
      label: t('client_downloads.win_title'),
      url: urls.pcAppWin,
      copyTestId: 'mobile-desktop-copy-win',
      shareTestId: 'mobile-desktop-share-win',
    },
  ];

  return (
    <section
      class="dashboard-card dashboard-mobile-desktop-prompt"
      data-testid="dashboard-mobile-desktop-prompt-card"
    >
      <div class="dashboard-card-header" style={{ marginBottom: 12 }}>
        <div style={{ minWidth: 0, flex: '1 1 200px' }}>
          <h2 class="dashboard-card-title">{t('client_downloads.mobile_install_prompt_title')}</h2>
          <p class="dashboard-card-subtitle">{t('client_downloads.mobile_install_prompt_subtitle')}</p>
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {platforms.map((item) => (
          <div
            key={item.id}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              padding: 10,
              borderRadius: 10,
              border: '1px solid var(--light-border-soft, rgba(255, 255, 255, 0.1))',
              background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.03))',
              minWidth: 0,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 600 }}>{item.label}</div>
            <div
              data-testid={`mobile-desktop-url-${item.id}`}
              style={{
                fontSize: 11.5,
                lineHeight: 1.35,
                opacity: 0.78,
                overflowWrap: 'anywhere',
                wordBreak: 'break-all',
              }}
            >
              {item.url}
            </div>
            <DesktopLinkShareActions
              url={item.url}
              shareTitle={shareTitle}
              shareText={shareText}
              copyTestId={item.copyTestId}
              shareTestId={item.shareTestId}
              buttonClass="btn btn-secondary"
            />
          </div>
        ))}
      </div>

      {onOpenDownloads && (
        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            class="btn btn-secondary"
            data-testid="mobile-desktop-open-downloads-btn"
            style={{ width: '100%', fontSize: 12 }}
            onClick={onOpenDownloads}
          >
            {t('client_downloads.open_all_downloads')}
          </button>
        </div>
      )}
    </section>
  );
}
