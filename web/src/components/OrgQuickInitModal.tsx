import { useEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import {
  ORG_UNIT_KIND_LIST,
  validateOrgUnitTreeOperation,
  type OrgUnitKind,
} from '@shared/org-units.js';
import {
  ORG_INIT_BLUEPRINTS,
  ORG_INIT_BLUEPRINT_IDS,
  type OrgInitBlueprintId,
} from '@shared/org-init-blueprints.js';
import {
  useOrgUnitQuickLaunch,
  type OrgQuickLaunchDraftNode,
  type OrgQuickLaunchProgressState,
  type OrgQuickLaunchServerOption,
  type OrgQuickLaunchWsLike,
} from '../hooks/useOrgUnitQuickLaunch.js';

export type OrgQuickInitServerOption = OrgQuickLaunchServerOption;
export type OrgQuickInitWsLike = OrgQuickLaunchWsLike;

export interface OrgQuickInitModalProps {
  accountUserId?: string | null;
  relayOrigin?: string | null;
  selectedServerId?: string | null;
  onlineServers?: readonly OrgQuickInitServerOption[];
  ws?: OrgQuickInitWsLike | null;
  resolveServerWs?: (serverId: string) => OrgQuickInitWsLike | null;
  existingProjectNamesByServer?: Readonly<Record<string, readonly string[]>>;
  onSpawnMainSession?: (params: {
    serverId: string;
    project: string;
    dir: string;
    agentType: string;
    requestedModel?: string;
    preflightExisting?: boolean;
  }) => Promise<string>;
  onClose: () => void;
  onCompleted?: (createdByRefId: Record<string, string>) => void;
}

export function OrgQuickInitModal({
  accountUserId,
  relayOrigin,
  selectedServerId,
  onlineServers = [],
  ws,
  resolveServerWs,
  existingProjectNamesByServer,
  onSpawnMainSession,
  onClose,
  onCompleted,
}: OrgQuickInitModalProps) {
  const { t } = useTranslation();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  const launch = useOrgUnitQuickLaunch({
    initialBlueprintId: ORG_INIT_BLUEPRINT_IDS.TWO_TIER_SUBSIDIARY_DEPARTMENTS,
    accountUserId,
    relayOrigin,
    selectedServerId,
    onlineServers,
    ws,
    resolveServerWs,
    existingProjectNamesByServer,
    onSpawnMainSession,
    onCompleted: (map) => onCompleted?.(map),
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || launch.running || e.defaultPrevented) return;
      const overlays = document.querySelectorAll('.dialog-overlay');
      if (overlays.length > 0 && overlays[overlays.length - 1] !== overlayRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [launch.running, onClose]);

  const handleRunInit = async () => {
    if (launch.running) return;
    if (launch.spawnNodes.length > 0 && !launch.hasTargetConnection) {
      launch.setBatchError(
        t(
          launch.isTargetServerOnline
            ? 'orgUnits.errors.server_no_connection'
            : 'orgUnits.errors.server_offline',
        ),
      );
      return;
    }
    setStep(3);
    await launch.runInitialization();
  };

  const canProceedFromStep2 = Boolean(launch.targetServerId)
    && Boolean(launch.agentType)
    && launch.isTargetServerOnline
    && launch.hasTargetConnection;

  const modal = (
    <div
      ref={overlayRef}
      class="dialog-overlay session-settings-child-overlay org-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('orgUnits.wizard.title')}
      data-testid="org-quick-init-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !launch.running) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div class="org-modal-dialog org-modal-dialog--narrow">
        <header class="org-modal-header">
          <h2 class="org-modal-title">{t('orgUnits.wizard.title')}</h2>
          <button
            type="button"
            class="org-modal-close"
            aria-label={t('common.close', 'Close')}
            disabled={launch.running}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <div class="org-wizard-steps">
          <span class={`org-wizard-step${step === 1 ? ' is-active' : ' is-done'}`}>
            {t('orgUnits.wizard.stepStructure')}
          </span>
          {launch.spawnNodes.length > 0 && (
            <span class={`org-wizard-step${step === 2 ? ' is-active' : step > 2 ? ' is-done' : ''}`}>
              {t('orgUnits.wizard.stepWorkspace')}
            </span>
          )}
          <span class={`org-wizard-step${step === 3 ? ' is-active' : ''}`}>
            {t('orgUnits.wizard.stepExecute')}
          </span>
        </div>

        <div class="org-modal-body org-modal-body--scroll">
          {step === 1 && (
            <>
              <div class="org-blueprint-grid" role="radiogroup" aria-label={t('orgUnits.wizard.blueprintLabel')}>
                {ORG_INIT_BLUEPRINTS.map((bp) => (
                  <button
                    key={bp.id}
                    type="button"
                    class={`org-blueprint-card${launch.blueprintId === bp.id ? ' is-selected' : ''}`}
                    data-testid={`org-blueprint-${bp.id}`}
                    aria-pressed={launch.blueprintId === bp.id}
                    onClick={() => launch.selectBlueprint(bp.id as OrgInitBlueprintId)}
                  >
                    <span class="org-blueprint-title">{t(bp.titleKey)}</span>
                    <span class="org-blueprint-desc">{t(bp.descriptionKey)}</span>
                  </button>
                ))}
              </div>

              <div class="org-field-row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
                <span class="org-section-title">{t('orgUnits.wizard.nodesTitle')}</span>
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  data-testid="org-wizard-add-node-btn"
                  onClick={launch.addDraftNode}
                >
                  {t('orgUnits.wizard.addNode')}
                </button>
              </div>

              <div class="org-draft-node-list">
                {launch.draftNodes.map((node: OrgQuickLaunchDraftNode) => {
                  const parentCandidates = launch.draftNodes.filter(
                    (cand) => validateOrgUnitTreeOperation(launch.draftTreeItems, {
                      type: 'reparent',
                      unitId: node.refId,
                      newParentId: cand.refId,
                    }).ok,
                  );
                  return (
                    <div key={node.refId} class="org-draft-node-card" data-testid={`org-draft-node-${node.refId}`}>
                      <div class="org-draft-node-header">
                        <input
                          class="input"
                          style={{ flex: 1, minWidth: 140 }}
                          value={node.name}
                          onInput={(e) => launch.updateDraftNode(node.refId, { name: (e.target as HTMLInputElement).value })}
                          placeholder={t('orgUnits.manager.namePlaceholder')}
                        />
                        <select
                          class="input"
                          value={node.kind}
                          onChange={(e) => launch.updateDraftNode(node.refId, { kind: (e.target as HTMLSelectElement).value as OrgUnitKind })}
                        >
                          {ORG_UNIT_KIND_LIST.map((kind) => (
                            <option key={kind} value={kind}>{t(`orgUnits.kind.${kind}`)}</option>
                          ))}
                        </select>
                        <select
                          class="input"
                          data-testid={`org-draft-parent-${node.refId}`}
                          value={node.parentRefId ?? ''}
                          onChange={(e) => launch.updateDraftNode(node.refId, { parentRefId: (e.target as HTMLSelectElement).value || null })}
                        >
                          <option value="">{t('orgUnits.manager.rootParent')}</option>
                          {parentCandidates.map((cand) => (
                            <option key={cand.refId} value={cand.refId}>{cand.name}</option>
                          ))}
                        </select>
                        {launch.draftNodes.length > 1 && (
                          <button
                            type="button"
                            class="btn btn-secondary btn-sm"
                            onClick={() => launch.removeDraftNode(node.refId)}
                          >
                            {t('orgUnits.wizard.removeNode')}
                          </button>
                        )}
                      </div>
                      <textarea
                        class="input"
                        rows={2}
                        value={node.identityContent}
                        onInput={(e) => launch.updateDraftNode(node.refId, { identityContent: (e.target as HTMLTextAreaElement).value })}
                        placeholder={t('orgUnits.wizard.identityPlaceholder')}
                      />
                      <label class="org-field-row" style={{ fontSize: 12 }}>
                        <input
                          type="checkbox"
                          checked={node.spawnMainSession}
                          onChange={(e) => launch.updateDraftNode(node.refId, { spawnMainSession: (e.target as HTMLInputElement).checked })}
                        />
                        <span>{t('orgUnits.wizard.spawnMainSession')}</span>
                      </label>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {step === 2 && (
            <div class="org-form-grid">
              <label class="org-form-field">
                <span class="org-form-label">{t('orgUnits.wizard.serverLabel')}</span>
                <select
                  class="input"
                  data-testid="org-wizard-server-select"
                  value={launch.targetServerId}
                  onChange={(e) => {
                    launch.setTargetServerId((e.target as HTMLSelectElement).value);
                    launch.setBatchError('');
                  }}
                >
                  {!launch.targetServerId && (
                    <option value="">{t('orgUnits.errors.server_offline')}</option>
                  )}
                  {onlineServers.map((srv) => (
                    <option key={srv.id} value={srv.id} disabled={!srv.online}>
                      {srv.name}{srv.online ? '' : ` (${t('orgUnits.wizard.offlineTag')})`}
                    </option>
                  ))}
                  {!onlineServers.some((srv) => srv.id === launch.targetServerId) && launch.targetServerId && (
                    <option value={launch.targetServerId}>{launch.targetServerId}</option>
                  )}
                </select>
              </label>

              <label class="org-form-field">
                <span class="org-form-label">{t('orgUnits.wizard.agentTypeLabel')}</span>
                <select
                  class="input"
                  data-testid="org-wizard-agent-select"
                  value={launch.agentType}
                  onChange={(e) => launch.setAgentType((e.target as HTMLSelectElement).value)}
                >
                  {launch.agentOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>{opt.label}</option>
                  ))}
                </select>
              </label>

              {!launch.hasTargetConnection && (
                <div class="org-form-field org-form-field--full">
                  <div class="org-error-banner" role="alert" data-testid="org-wizard-connection-error">
                    {t(
                      launch.isTargetServerOnline
                        ? 'orgUnits.errors.server_no_connection'
                        : 'orgUnits.errors.server_offline',
                    )}
                  </div>
                </div>
              )}

              <label class="org-form-field org-form-field--full">
                <span class="org-form-label">{t('orgUnits.wizard.baseDirLabel')}</span>
                <input
                  class="input"
                  data-testid="org-wizard-basedir-input"
                  value={launch.baseWorkspaceDir}
                  onInput={(e) => launch.setBaseWorkspaceDir((e.target as HTMLInputElement).value)}
                  placeholder={t('orgUnits.wizard.baseDirPlaceholder')}
                />
              </label>

              <label class="org-form-field org-form-field--full">
                <span class="org-form-label">{t('orgUnits.wizard.modelLabel')}</span>
                <input
                  class="input"
                  data-testid="org-wizard-model-input"
                  value={launch.requestedModel}
                  onInput={(e) => launch.setRequestedModel((e.target as HTMLInputElement).value)}
                  placeholder={t('orgUnits.wizard.modelPlaceholder')}
                />
              </label>

              <div class="org-form-field org-form-field--full">
                <span class="org-form-label">{t('orgUnits.wizard.workspacePreviewLabel')}</span>
                <div class="org-binding-list">
                  {launch.spawnNodes.map((n) => {
                    const target = launch.activeLaunchPlan[n.refId];
                    return (
                      <div key={n.refId} class="org-binding-item" data-testid={`org-workspace-preview-${n.refId}`}>
                        <span>{target ? target.project : n.name}</span>
                        <span class="org-binding-key">{target?.dir ?? ''}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {step === 3 && (
            <div class="org-progress-list" data-testid="org-wizard-progress">
              {launch.batchError && (
                <div class="org-error-banner" role="alert">
                  {launch.batchError}
                </div>
              )}
              {launch.draftNodes.map((node) => {
                const state: OrgQuickLaunchProgressState = launch.progressByRef[node.refId] ?? { status: 'pending' };
                return (
                  <div key={node.refId} class="org-progress-row" data-testid={`org-progress-${node.refId}`}>
                    <div class="org-field-row" style={{ minWidth: 0 }}>
                      <span class={`org-kind-badge org-kind-badge--${node.kind}`}>
                        {t(`orgUnits.kind.${node.kind}`)}
                      </span>
                      <span style={{ fontWeight: 600 }}>{node.name}</span>
                      {state.sessionName && (
                        <span class="org-binding-key">{state.sessionName}</span>
                      )}
                      {state.error && (
                        <span style={{ fontSize: 11.5, color: '#f87171' }}>{state.error}</span>
                      )}
                    </div>
                    <div class="org-field-row">
                      <span class={`org-progress-status is-${state.status}`}>
                        {t(`orgUnits.wizard.status.${state.status}`)}
                      </span>
                      {state.status === 'error' && launch.createdByRefId && (
                        <button
                          type="button"
                          class="btn btn-secondary btn-sm"
                          data-testid={`org-retry-${node.refId}`}
                          disabled={launch.running}
                          onClick={() => { void launch.retryNode(node); }}
                        >
                          {t('orgUnits.wizard.retryNode')}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <footer class="org-modal-footer">
          <div>
            {step === 2 && (
              <button type="button" class="btn btn-secondary btn-sm" disabled={launch.running} onClick={() => setStep(1)}>
                {t('orgUnits.wizard.back')}
              </button>
            )}
            {step === 3 && !launch.createdByRefId && !launch.running && (
              <button type="button" class="btn btn-secondary btn-sm" onClick={() => setStep(launch.spawnNodes.length > 0 ? 2 : 1)}>
                {t('orgUnits.wizard.back')}
              </button>
            )}
          </div>
          <div class="org-field-row">
            {step === 1 && (
              <button
                type="button"
                class="btn btn-primary btn-sm"
                data-testid="org-wizard-next-btn"
                disabled={launch.hasInvalidNodeName}
                onClick={() => {
                  if (launch.spawnNodes.length > 0) setStep(2);
                  else void handleRunInit();
                }}
              >
                {launch.spawnNodes.length > 0 ? t('orgUnits.wizard.next') : t('orgUnits.wizard.execute')}
              </button>
            )}
            {step === 2 && (
              <button
                type="button"
                class="btn btn-primary btn-sm"
                data-testid="org-wizard-execute-btn"
                disabled={!canProceedFromStep2 || launch.running}
                onClick={() => { void handleRunInit(); }}
              >
                {t('orgUnits.wizard.execute')}
              </button>
            )}
            {step === 3 && launch.batchError && !launch.createdByRefId && (
              <button
                type="button"
                class="btn btn-primary btn-sm"
                data-testid="org-wizard-retry-batch-btn"
                disabled={launch.running}
                onClick={() => { void handleRunInit(); }}
              >
                {t('orgUnits.wizard.retryBatch')}
              </button>
            )}
            {step === 3 && launch.allSpawnDone && (
              <button
                type="button"
                class="btn btn-primary btn-sm"
                data-testid="org-wizard-done-btn"
                onClick={onClose}
              >
                {t('orgUnits.wizard.done')}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );

  return typeof document === 'undefined' ? modal : createPortal(modal, document.body);
}
