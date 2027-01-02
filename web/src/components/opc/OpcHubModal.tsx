import { useEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import { enterprisePlugin } from '@enterprise';
import { useOrgUnitsSnapshot } from '../../stores/org-units-store.js';
import { getOpcAppBridge } from '../../stores/opc-hub-store.js';
import type { SessionInfo } from '../../types.js';
import type {
  OrgQuickLaunchServerOption,
  OrgQuickLaunchWsLike,
} from '../../hooks/useOrgUnitQuickLaunch.js';
import { OpcSetupWizard } from './OpcSetupWizard.js';
import { OpcCompanyDashboard } from './OpcCompanyDashboard.js';
import { openMemoryCenterPanel } from '../memory-center/memory-center-store.js';
import { useOverlayYielded } from '../memory-center/overlay-yield-store.js';

export interface OpcHubModalProps {
  accountUserId?: string | null;
  selectedServerId?: string | null;
  onlineServers?: readonly OrgQuickLaunchServerOption[];
  sessions?: readonly SessionInfo[];
  ws?: OrgQuickLaunchWsLike | null;
  resolveServerWs?: (serverId: string) => OrgQuickLaunchWsLike | null;
  acquireServerWs?: (serverId: string) => Promise<{ ws: OrgQuickLaunchWsLike | null; release: () => void }>;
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
 * Standalone "OPC 2.0 · One-Person Group" Hub modal.
 * Distinguishes loading, error, unconfigured (loaded empty), and configured states
 * so cold caches never misclassify an existing company as unconfigured.
 */
export function OpcHubModal({
  accountUserId,
  selectedServerId,
  onlineServers = [],
  sessions = [],
  ws,
  resolveServerWs,
  acquireServerWs,
  existingProjectNamesByServer,
  onSpawnMainSession,
  onOpenAdvancedManager,
  onClose,
}: OpcHubModalProps) {
  const { t } = useTranslation();
  const orgState = useOrgUnitsSnapshot({ accountUserId });
  const hasOrgUnits = orgState.units.length > 0;
  const [forceWizard, setForceWizard] = useState(false);
  // Latch wizard ONLY once the user actually initiates launching, never on cold empty cache.
  const [wizardLatched, setWizardLatched] = useState(false);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  const overlayYielded = useOverlayYielded();

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || overlayYielded) return;
      const overlays = document.querySelectorAll('.dialog-overlay');
      if (overlays.length > 0 && overlays[overlays.length - 1] !== overlayRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, overlayYielded]);

  const isLoadingCold = !orgState.loaded && !orgState.error && !hasOrgUnits;
  const isErrorCold = Boolean(orgState.error) && !hasOrgUnits;
  const showWizard = forceWizard || wizardLatched || (orgState.loaded && !orgState.error && !hasOrgUnits);
  const BannerExtension = enterprisePlugin.OrgHubBannerExtension;

  const modal = (
    <div
      ref={overlayRef}
      class={`dialog-overlay opc-hub-backdrop${overlayYielded ? ' is-yielded' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-hidden={overlayYielded ? 'true' : undefined}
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
              data-testid="opc-hub-memory-center-btn"
              onClick={() => {
                const defaultUnit = orgState.units.find((u) => !u.parentId) ?? orgState.units[0] ?? null;
                openMemoryCenterPanel({
                  tab: 'important',
                  scopeType: 'org_unit',
                  orgUnitId: defaultUnit?.id ?? null,
                  serverId: selectedServerId ?? null,
                  accountUserId: accountUserId ?? null,
                });
              }}
            >
              {t('memoryCenter.entryLabel')}
            </button>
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
          {isLoadingCold && !forceWizard && !wizardLatched ? (
            <div class="opc-hub-state-card" role="status" data-testid="opc-hub-loading">
              <p class="opc-muted">{t('common.loading', 'Loading...')}</p>
            </div>
          ) : isErrorCold && !forceWizard && !wizardLatched ? (
            <div class="opc-hub-state-card" role="alert" data-testid="opc-hub-load-error">
              <p class="opc-error-text">{orgState.error}</p>
              <button
                type="button"
                class="opc-btn opc-btn-primary opc-btn-xs"
                data-testid="opc-hub-retry-load"
                onClick={() => { void orgState.refresh(); }}
              >
                {t('common.retry', 'Retry')}
              </button>
            </div>
          ) : showWizard ? (
            <OpcSetupWizard
              accountUserId={accountUserId}
              selectedServerId={selectedServerId}
              onlineServers={onlineServers}
              ws={ws}
              resolveServerWs={resolveServerWs}
              existingProjectNamesByServer={existingProjectNamesByServer}
              onSpawnMainSession={onSpawnMainSession}
              onLaunchStarted={() => setWizardLatched(true)}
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
              onlineServers={onlineServers}
              sessions={sessions}
              ws={ws}
              resolveServerWs={resolveServerWs}
              acquireServerWs={acquireServerWs}
              onSpawnMainSession={onSpawnMainSession}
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
