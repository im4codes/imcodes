import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  ORG_UNIT_KINDS,
  ORG_UNIT_KIND_LIST,
  orgUnitNameError,
  validateOrgUnitTreeOperation,
  type OrgUnitBatchInitNodeInput,
  type OrgUnitKind,
} from '@shared/org-units.js';
import {
  ORG_INIT_BLUEPRINTS,
  ORG_INIT_BLUEPRINT_IDS,
  type OrgInitBlueprintId,
} from '@shared/org-init-blueprints.js';
import { sessionIdentitySessionKey } from '@shared/session-identity.js';
import {
  batchInitOrgUnitsApi,
  updateOrgUnitApi,
  upsertOrgUnitBindingApi,
} from '../org-units-api.js';
import { applyOrgUnitsSnapshot } from '../stores/org-units-store.js';
import { doesWsMatchTarget, type WsTargetCheckable } from '../ws-target-guard.js';
import {
  getSessionAgentGroups,
  isSessionAgentChoiceHidden,
  isSessionAgentChoiceNonInteractive,
  isSessionAgentTypeSelectable,
} from './session-agent-options.js';
import {
  ORG_UNIT_SPAWN_ERROR_CODES,
  OrgUnitSpawnError,
  extractOrgUnitErrorCode,
  resolveOrgUnitErrorMessage,
} from './org-unit-errors.js';
import {
  allocateOrgUnitLaunchTargets,
  spawnOrgUnitMainSession,
  type AllocatedOrgUnitLaunchTarget,
} from './org-unit-session-spawner.js';
import type { WsClient } from '../ws-client.js';

interface DraftNode {
  refId: string;
  parentRefId: string | null;
  kind: OrgUnitKind;
  name: string;
  identityContent: string;
  sortOrder: number;
  spawnMainSession: boolean;
}

type NodeProgressStatus = 'pending' | 'creating' | 'done' | 'error';

interface NodeProgressState {
  status: NodeProgressStatus;
  unitId?: string;
  sessionName?: string;
  error?: string;
  needsProbeBeforeStart?: boolean;
}

export interface OrgQuickInitServerOption {
  id: string;
  name: string;
  online: boolean;
}

export type OrgQuickInitWsLike = Pick<
  WsClient,
  'connected' | 'onMessage' | 'sendSessionCommand' | 'requestSessionList'
> & WsTargetCheckable;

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

function buildSelectableAgentTypes(): Array<{ id: string; label: string }> {
  const out: Array<{ id: string; label: string }> = [];
  for (const group of getSessionAgentGroups('new-session')) {
    for (const item of group.items) {
      if (isSessionAgentChoiceHidden(item) || isSessionAgentChoiceNonInteractive(item)) continue;
      if (!isSessionAgentTypeSelectable(item.id)) continue;
      out.push({ id: item.id, label: item.fallbackLabel });
    }
  }
  return out;
}

function pickDefaultTargetServerId(
  selectedServerId: string | null | undefined,
  onlineServers: readonly OrgQuickInitServerOption[],
): string {
  if (onlineServers.length === 0) return selectedServerId ?? '';
  if (selectedServerId && onlineServers.some((s) => s.id === selectedServerId && s.online)) {
    return selectedServerId;
  }
  return onlineServers.find((s) => s.online)?.id ?? '';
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
  const [blueprintId, setBlueprintId] = useState<OrgInitBlueprintId>(
    ORG_INIT_BLUEPRINT_IDS.TWO_TIER_SUBSIDIARY_DEPARTMENTS,
  );
  const agentOptions = useMemo(() => buildSelectableAgentTypes(), []);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const nextRefSeqRef = useRef(0);

  const instantiateBlueprint = (id: OrgInitBlueprintId): DraftNode[] => {
    const bp = ORG_INIT_BLUEPRINTS.find((b) => b.id === id) ?? ORG_INIT_BLUEPRINTS[0]!;
    return bp.nodes.map((node) => ({
      refId: node.refId,
      parentRefId: node.parentRefId,
      kind: node.kind,
      name: t(node.nameKey),
      identityContent: t(node.identityKey),
      sortOrder: node.sortOrder,
      spawnMainSession: node.recommendedSpawnMain,
    }));
  };

  const [draftNodes, setDraftNodes] = useState<DraftNode[]>(() => instantiateBlueprint(blueprintId));
  const [targetServerId, setTargetServerId] = useState<string>(() =>
    pickDefaultTargetServerId(selectedServerId, onlineServers),
  );
  const [baseWorkspaceDir, setBaseWorkspaceDir] = useState<string>('');
  const [agentType, setAgentType] = useState<string>(agentOptions[0]?.id ?? 'codex-sdk');
  const [requestedModel, setRequestedModel] = useState<string>('');

  const [running, setRunning] = useState(false);
  const [batchError, setBatchError] = useState('');
  const [createdByRefId, setCreatedByRefId] = useState<Record<string, string> | null>(null);
  const [frozenLaunchPlan, setFrozenLaunchPlan] = useState<Record<string, AllocatedOrgUnitLaunchTarget> | null>(null);
  const [progressByRef, setProgressByRef] = useState<Record<string, NodeProgressState>>({});

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || running || e.defaultPrevented) return;
      const overlays = document.querySelectorAll('.dialog-overlay');
      if (overlays.length > 0 && overlays[overlays.length - 1] !== overlayRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, running]);

  const draftTreeItems = useMemo(
    () => draftNodes.map((n) => ({ id: n.refId, parentId: n.parentRefId })),
    [draftNodes],
  );

  const spawnNodes = useMemo(
    () => draftNodes.filter((n) => n.spawnMainSession),
    [draftNodes],
  );

  const existingProjectNames = useMemo(
    () => (targetServerId ? existingProjectNamesByServer?.[targetServerId] : undefined),
    [existingProjectNamesByServer, targetServerId],
  );

  const liveLaunchPlan = useMemo(
    () => allocateOrgUnitLaunchTargets(draftNodes, baseWorkspaceDir, existingProjectNames),
    [baseWorkspaceDir, draftNodes, existingProjectNames],
  );

  const activeLaunchPlan = frozenLaunchPlan ?? liveLaunchPlan;

  const hasInvalidNodeName = draftNodes.length === 0 || draftNodes.some((n) => orgUnitNameError(n.name) !== null);

  const targetServerOption = useMemo(
    () => (targetServerId ? onlineServers.find((srv) => srv.id === targetServerId) : undefined),
    [onlineServers, targetServerId],
  );

  const isTargetServerOnline = onlineServers.length === 0
    ? Boolean(targetServerId)
    : Boolean(targetServerOption?.online);

  const getValidatedServerWs = (serverId: string): OrgQuickInitWsLike | null => {
    if (!serverId) return null;
    if (onlineServers.length > 0) {
      const srv = onlineServers.find((s) => s.id === serverId);
      if (!srv?.online) return null;
    }
    const candidate = resolveServerWs
      ? resolveServerWs(serverId)
      : (ws && (!selectedServerId || selectedServerId === serverId) ? ws : null);
    if (!candidate || !candidate.connected) return null;
    if (!doesWsMatchTarget(candidate, serverId)) return null;
    return candidate;
  };

  const hasTargetConnection = Boolean(onSpawnMainSession)
    ? isTargetServerOnline
    : Boolean(getValidatedServerWs(targetServerId));

  const selectBlueprint = (id: OrgInitBlueprintId) => {
    setBlueprintId(id);
    setDraftNodes(instantiateBlueprint(id));
    setBatchError('');
    setCreatedByRefId(null);
    setFrozenLaunchPlan(null);
    setProgressByRef({});
  };

  const updateDraftNode = (refId: string, patch: Partial<DraftNode>) => {
    setDraftNodes((prev) => prev.map((n) => (n.refId === refId ? { ...n, ...patch } : n)));
  };

  const addDraftNode = () => {
    nextRefSeqRef.current += 1;
    const seq = nextRefSeqRef.current;
    const refId = `unit_${Date.now()}_${seq}`;
    setDraftNodes((prev) => {
      const treeItems = prev.map((n) => ({ id: n.refId, parentId: n.parentRefId }));
      const defaultParent = prev[0]?.refId ?? null;
      const canAttachToDefault = defaultParent !== null && validateOrgUnitTreeOperation(treeItems, {
        type: 'create',
        parentId: defaultParent,
      }).ok;
      return [
        ...prev,
        {
          refId,
          parentRefId: canAttachToDefault ? defaultParent : null,
          kind: ORG_UNIT_KINDS.DEPARTMENT,
          name: t('orgUnits.wizard.defaultNewUnitName', { index: prev.length + 1 }),
          identityContent: '',
          sortOrder: prev.length * 10,
          spawnMainSession: false,
        },
      ];
    });
  };

  const removeDraftNode = (refId: string) => {
    if (draftNodes.length <= 1) return;
    setDraftNodes((prev) => {
      const target = prev.find((n) => n.refId === refId);
      if (!target) return prev;
      return prev
        .filter((n) => n.refId !== refId)
        .map((n) => (n.parentRefId === refId ? { ...n, parentRefId: target.parentRefId } : n));
    });
  };

  const executeSpawnForNode = async (
    node: DraftNode,
    unitId: string,
    launchPlan: Record<string, AllocatedOrgUnitLaunchTarget>,
    existingState?: NodeProgressState,
  ): Promise<void> => {
    const existingSessionName = existingState?.sessionName;
    const preflightExisting = Boolean(existingState?.needsProbeBeforeStart);

    setProgressByRef((prev) => ({
      ...prev,
      [node.refId]: {
        status: 'creating',
        unitId,
        ...(existingSessionName ? { sessionName: existingSessionName } : {}),
      },
    }));

    let sessionName = existingSessionName;
    try {
      if (!sessionName) {
        if (!targetServerId) {
          throw new OrgUnitSpawnError(ORG_UNIT_SPAWN_ERROR_CODES.SERVER_OFFLINE);
        }
        if (onlineServers.length > 0) {
          const srv = onlineServers.find((s) => s.id === targetServerId);
          if (!srv?.online) {
            throw new OrgUnitSpawnError(ORG_UNIT_SPAWN_ERROR_CODES.SERVER_OFFLINE);
          }
        }
        const target = launchPlan[node.refId]
          ?? allocateOrgUnitLaunchTargets([node], baseWorkspaceDir, existingProjectNames)[node.refId]!;
        if (onSpawnMainSession) {
          sessionName = await onSpawnMainSession({
            serverId: targetServerId,
            project: target.project,
            dir: target.dir,
            agentType,
            ...(requestedModel.trim() ? { requestedModel: requestedModel.trim() } : {}),
            ...(preflightExisting ? { preflightExisting: true } : {}),
          });
        } else {
          const targetWs = getValidatedServerWs(targetServerId);
          if (!targetWs) {
            throw new OrgUnitSpawnError(
              isTargetServerOnline
                ? ORG_UNIT_SPAWN_ERROR_CODES.SERVER_NO_CONNECTION
                : ORG_UNIT_SPAWN_ERROR_CODES.SERVER_OFFLINE,
            );
          }
          sessionName = await spawnOrgUnitMainSession(targetWs, {
            project: target.project,
            dir: target.dir,
            agentType,
            ...(requestedModel.trim() ? { requestedModel: requestedModel.trim() } : {}),
            preflightExisting,
          });
        }
      }

      const bindingRes = await upsertOrgUnitBindingApi({
        targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION,
        targetKey: sessionIdentitySessionKey(targetServerId, sessionName),
        unitId,
      });
      applyOrgUnitsSnapshot(bindingRes.snapshot, { accountUserId, relayOrigin });

      const headRes = await updateOrgUnitApi(unitId, {
        headServerId: targetServerId,
        headSessionKey: sessionName,
      });
      applyOrgUnitsSnapshot(headRes.snapshot, { accountUserId, relayOrigin });

      setProgressByRef((prev) => ({
        ...prev,
        [node.refId]: { status: 'done', unitId, sessionName },
      }));
    } catch (err) {
      const code = extractOrgUnitErrorCode(err);
      const shouldProbeOnRetry = code === ORG_UNIT_SPAWN_ERROR_CODES.TIMEOUT
        || code === ORG_UNIT_SPAWN_ERROR_CODES.WS_SEND_FAILED;
      setProgressByRef((prev) => ({
        ...prev,
        [node.refId]: {
          status: 'error',
          unitId,
          ...(sessionName ? { sessionName } : {}),
          error: resolveOrgUnitErrorMessage(t, err),
          needsProbeBeforeStart: shouldProbeOnRetry || Boolean(existingState?.needsProbeBeforeStart),
        },
      }));
    }
  };

  const runInitialization = async () => {
    if (running) return;
    const planSnapshot = frozenLaunchPlan ?? allocateOrgUnitLaunchTargets(
      draftNodes,
      baseWorkspaceDir,
      existingProjectNames,
    );
    if (spawnNodes.length > 0 && !hasTargetConnection) {
      setBatchError(
        t(
          isTargetServerOnline
            ? 'orgUnits.errors.server_no_connection'
            : 'orgUnits.errors.server_offline',
        ),
      );
      return;
    }

    setStep(3);
    setRunning(true);
    setBatchError('');

    let refMap = createdByRefId;
    if (!refMap) {
      const payload: OrgUnitBatchInitNodeInput[] = draftNodes.map((n, idx) => ({
        refId: n.refId,
        parentRefId: n.parentRefId,
        kind: n.kind,
        name: n.name.trim(),
        sortOrder: n.sortOrder ?? idx,
        identityContent: n.identityContent,
        recommendedSpawnMain: n.spawnMainSession,
      }));
      try {
        const result = await batchInitOrgUnitsApi(payload);
        refMap = result.createdByRefId;
        setCreatedByRefId(refMap);
        // Freeze the launch plan only after batch-init succeeds so failures can
        // return to Step 1/2, edit names/dirs, and launch with the revised plan.
        setFrozenLaunchPlan(planSnapshot);
        applyOrgUnitsSnapshot(result.snapshot, { accountUserId, relayOrigin });
        const initialProgress: Record<string, NodeProgressState> = {};
        for (const n of draftNodes) {
          initialProgress[n.refId] = {
            status: n.spawnMainSession ? 'pending' : 'done',
            unitId: refMap[n.refId],
          };
        }
        setProgressByRef(initialProgress);
      } catch (err) {
        setFrozenLaunchPlan(null);
        setBatchError(resolveOrgUnitErrorMessage(t, err));
        setRunning(false);
        return;
      }
    }

    for (const node of spawnNodes) {
      const existing = progressByRef[node.refId];
      if (existing?.status === 'done') continue;
      const unitId = refMap[node.refId];
      if (!unitId) continue;
      await executeSpawnForNode(node, unitId, planSnapshot, existing);
    }

    setRunning(false);
    onCompleted?.(refMap);
  };

  const retryNode = async (node: DraftNode) => {
    if (running || !createdByRefId) return;
    const unitId = createdByRefId[node.refId];
    if (!unitId) return;
    setRunning(true);
    try {
      await executeSpawnForNode(node, unitId, activeLaunchPlan, progressByRef[node.refId]);
    } finally {
      setRunning(false);
    }
  };

  const allSpawnDone = createdByRefId !== null && draftNodes.every((n) => {
    const state = progressByRef[n.refId];
    return !n.spawnMainSession || state?.status === 'done';
  });

  const canProceedFromStep2 = Boolean(targetServerId) && Boolean(agentType) && isTargetServerOnline && hasTargetConnection;

  const modal = (
    <div
      ref={overlayRef}
      class="dialog-overlay session-settings-child-overlay org-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('orgUnits.wizard.title')}
      data-testid="org-quick-init-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !running) {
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
            disabled={running}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <div class="org-wizard-steps">
          <span class={`org-wizard-step${step === 1 ? ' is-active' : ' is-done'}`}>
            {t('orgUnits.wizard.stepStructure')}
          </span>
          {spawnNodes.length > 0 && (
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
                    class={`org-blueprint-card${blueprintId === bp.id ? ' is-selected' : ''}`}
                    data-testid={`org-blueprint-${bp.id}`}
                    aria-pressed={blueprintId === bp.id}
                    onClick={() => selectBlueprint(bp.id)}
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
                  onClick={addDraftNode}
                >
                  {t('orgUnits.wizard.addNode')}
                </button>
              </div>

              <div class="org-draft-node-list">
                {draftNodes.map((node) => {
                  // Reuse the shared tree validator so subtree height + parent depth <= ORG_UNIT_MAX_DEPTH.
                  const parentCandidates = draftNodes.filter(
                    (cand) => validateOrgUnitTreeOperation(draftTreeItems, {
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
                          onInput={(e) => updateDraftNode(node.refId, { name: (e.target as HTMLInputElement).value })}
                          placeholder={t('orgUnits.manager.namePlaceholder')}
                        />
                        <select
                          class="input"
                          value={node.kind}
                          onChange={(e) => updateDraftNode(node.refId, { kind: (e.target as HTMLSelectElement).value as OrgUnitKind })}
                        >
                          {ORG_UNIT_KIND_LIST.map((kind) => (
                            <option key={kind} value={kind}>{t(`orgUnits.kind.${kind}`)}</option>
                          ))}
                        </select>
                        <select
                          class="input"
                          data-testid={`org-draft-parent-${node.refId}`}
                          value={node.parentRefId ?? ''}
                          onChange={(e) => updateDraftNode(node.refId, { parentRefId: (e.target as HTMLSelectElement).value || null })}
                        >
                          <option value="">{t('orgUnits.manager.rootParent')}</option>
                          {parentCandidates.map((cand) => (
                            <option key={cand.refId} value={cand.refId}>{cand.name}</option>
                          ))}
                        </select>
                        {draftNodes.length > 1 && (
                          <button
                            type="button"
                            class="btn btn-secondary btn-sm"
                            onClick={() => removeDraftNode(node.refId)}
                          >
                            {t('orgUnits.wizard.removeNode')}
                          </button>
                        )}
                      </div>
                      <textarea
                        class="input"
                        rows={2}
                        value={node.identityContent}
                        onInput={(e) => updateDraftNode(node.refId, { identityContent: (e.target as HTMLTextAreaElement).value })}
                        placeholder={t('orgUnits.wizard.identityPlaceholder')}
                      />
                      <label class="org-field-row" style={{ fontSize: 12 }}>
                        <input
                          type="checkbox"
                          checked={node.spawnMainSession}
                          onChange={(e) => updateDraftNode(node.refId, { spawnMainSession: (e.target as HTMLInputElement).checked })}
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
                  value={targetServerId}
                  onChange={(e) => {
                    setTargetServerId((e.target as HTMLSelectElement).value);
                    setBatchError('');
                  }}
                >
                  {!targetServerId && (
                    <option value="">{t('orgUnits.errors.server_offline')}</option>
                  )}
                  {onlineServers.map((srv) => (
                    <option key={srv.id} value={srv.id} disabled={!srv.online}>
                      {srv.name}{srv.online ? '' : ` (${t('orgUnits.wizard.offlineTag')})`}
                    </option>
                  ))}
                  {!onlineServers.some((srv) => srv.id === targetServerId) && targetServerId && (
                    <option value={targetServerId}>{targetServerId}</option>
                  )}
                </select>
              </label>

              <label class="org-form-field">
                <span class="org-form-label">{t('orgUnits.wizard.agentTypeLabel')}</span>
                <select
                  class="input"
                  data-testid="org-wizard-agent-select"
                  value={agentType}
                  onChange={(e) => setAgentType((e.target as HTMLSelectElement).value)}
                >
                  {agentOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>{opt.label}</option>
                  ))}
                </select>
              </label>

              {!hasTargetConnection && (
                <div class="org-form-field org-form-field--full">
                  <div class="org-error-banner" role="alert" data-testid="org-wizard-connection-error">
                    {t(
                      isTargetServerOnline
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
                  value={baseWorkspaceDir}
                  onInput={(e) => setBaseWorkspaceDir((e.target as HTMLInputElement).value)}
                  placeholder={t('orgUnits.wizard.baseDirPlaceholder')}
                />
              </label>

              <label class="org-form-field org-form-field--full">
                <span class="org-form-label">{t('orgUnits.wizard.modelLabel')}</span>
                <input
                  class="input"
                  data-testid="org-wizard-model-input"
                  value={requestedModel}
                  onInput={(e) => setRequestedModel((e.target as HTMLInputElement).value)}
                  placeholder={t('orgUnits.wizard.modelPlaceholder')}
                />
              </label>

              <div class="org-form-field org-form-field--full">
                <span class="org-form-label">{t('orgUnits.wizard.workspacePreviewLabel')}</span>
                <div class="org-binding-list">
                  {spawnNodes.map((n) => {
                    const target = activeLaunchPlan[n.refId];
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
              {batchError && (
                <div class="org-error-banner" role="alert">
                  {batchError}
                </div>
              )}
              {draftNodes.map((node) => {
                const state = progressByRef[node.refId] ?? { status: 'pending' as NodeProgressStatus };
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
                      {state.status === 'error' && createdByRefId && (
                        <button
                          type="button"
                          class="btn btn-secondary btn-sm"
                          data-testid={`org-retry-${node.refId}`}
                          disabled={running}
                          onClick={() => { void retryNode(node); }}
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
              <button type="button" class="btn btn-secondary btn-sm" disabled={running} onClick={() => setStep(1)}>
                {t('orgUnits.wizard.back')}
              </button>
            )}
            {step === 3 && !createdByRefId && !running && (
              <button type="button" class="btn btn-secondary btn-sm" onClick={() => setStep(spawnNodes.length > 0 ? 2 : 1)}>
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
                disabled={hasInvalidNodeName}
                onClick={() => {
                  if (spawnNodes.length > 0) setStep(2);
                  else void runInitialization();
                }}
              >
                {spawnNodes.length > 0 ? t('orgUnits.wizard.next') : t('orgUnits.wizard.execute')}
              </button>
            )}
            {step === 2 && (
              <button
                type="button"
                class="btn btn-primary btn-sm"
                data-testid="org-wizard-execute-btn"
                disabled={!canProceedFromStep2 || running}
                onClick={() => { void runInitialization(); }}
              >
                {t('orgUnits.wizard.execute')}
              </button>
            )}
            {step === 3 && batchError && !createdByRefId && (
              <button
                type="button"
                class="btn btn-primary btn-sm"
                data-testid="org-wizard-retry-batch-btn"
                disabled={running}
                onClick={() => { void runInitialization(); }}
              >
                {t('orgUnits.wizard.retryBatch')}
              </button>
            )}
            {step === 3 && allSpawnDone && (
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
