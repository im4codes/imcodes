import { useEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import { enterprisePlugin } from '@enterprise';
import { useOrgUnitsSnapshot } from '../../stores/org-units-store.js';
import { getOpcAppBridge } from '../../stores/opc-hub-store.js';
import type {
  OrgQuickLaunchServerOption,
  OrgQuickLaunchWsLike,
} from '../../hooks/useOrgUnitQuickLaunch.js';
import { OpcSetupWizard } from './OpcSetupWizard.js';
import { OpcCompanyDashboard } from './OpcCompanyDashboard.js';

export interface OpcHubModalProps {
  accountUserId?: string | null;
  selectedServerId?: string | null;
  onlineServers?: readonly OrgQuickLaunchServerOption[];
  ws?: OrgQuickLaunchWsLike | null;
  resolveServerWs?: (serverId: string) => OrgQuickLaunchWsLike | null;
  existingProjectNamesByServer?: Readonly<Record<string, readonly string[]>>;
  onSpawnMainSession?: (params: {
    serverId: string;
    project: string;
    dir: string;
    agentType: string;
    requestedModel?: string;
    preflightExisting?: boolean;
  }) => Promise<string>;
  onOpenAdvancedManager: () => void;
  onClose: () => void;
}

/**
 * Standalone "OPC 2.0 · 一人集团" Hub modal.
 * Renders the optional neutral `enterprisePlugin.OrgHubBannerExtension` slot
 * when supplied, switches cleanly between the 30s turnkey wizard and the
 * configured company dashboard, and keeps the developer view one click away.
 */
export function OpcHubModal({
  accountUserId,
  selectedServerId,
  onlineServers = [],
  ws,
  resolveServerWs,
  existingProjectNamesByServer,
  onSpawnMainSession,
  onOpenAdvancedManager,
  onClose,
}: OpcHubModalProps) {
  const { t } = useTranslation();
  const orgState = useOrgUnitsSnapshot({ accountUserId });
  const hasOrgUnits = orgState.units.length > 0;
  const [forceWizard, setForceWizard] = useState(false);
  const [wizardLatched, setWizardLatched] = useState(() => !orgState.loading && !hasOrgUnits);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!orgState.loading && !hasOrgUnits) {
      setWizardLatched(true);
    }
  }, [hasOrgUnits, orgState.loading]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const overlays = document.querySelectorAll('.dialog-overlay');
      if (overlays.length > 0 && overlays[overlays.length - 1] !== overlayRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const showWizard = forceWizard || wizardLatched || (!orgState.loading && !hasOrgUnits);
  const BannerExtension = enterprisePlugin.OrgHubBannerExtension;

  const modal = (
    <div
      ref={overlayRef}
      class="dialog-overlay session-settings-child-overlay opc-hub-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('opcHub.title')}
      data-testid="opc-hub-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div class="opc-hub-dialog">
        <header class="opc-hub-header">
          <div class="opc-hub-title-group">
            <h2 class="opc-hub-title">{t('opcHub.title')}</h2>
            <span class="opc-hub-subtitle">{t('opcHub.subtitle')}</span>
          </div>
          <div class="opc-hub-header-actions">
            <button
              type="button"
              class="opc-btn opc-btn-ghost opc-btn-xs"
              data-testid="opc-hub-advanced-manager-btn"
              onClick={onOpenAdvancedManager}
            >
              {t('opcHub.advancedManagerBtn')}
            </button>
            <button
              type="button"
              class="org-modal-close"
              aria-label={t('common.close', 'Close')}
              onClick={onClose}
            >
              ×
            </button>
          </div>
        </header>

        {BannerExtension ? (
          <div class="opc-hub-banner-slot" data-testid="opc-hub-banner-slot">
            <BannerExtension onOpenConsole={() => getOpcAppBridge().openEnterpriseConsole?.()} />
          </div>
        ) : null}

        <div class="opc-hub-body">
          {showWizard ? (
            <OpcSetupWizard
              accountUserId={accountUserId}
              selectedServerId={selectedServerId}
              onlineServers={onlineServers}
              ws={ws}
              resolveServerWs={resolveServerWs}
              existingProjectNamesByServer={existingProjectNamesByServer}
              onSpawnMainSession={onSpawnMainSession}
              onDone={() => {
                setForceWizard(false);
                setWizardLatched(false);
              }}
              onClose={onClose}
            />
          ) : (
            <OpcCompanyDashboard
              accountUserId={accountUserId}
              selectedServerId={selectedServerId}
              onOpenAdvancedManager={onOpenAdvancedManager}
              onOpenSetupWizard={() => setForceWizard(true)}
              onClose={onClose}
            />
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
