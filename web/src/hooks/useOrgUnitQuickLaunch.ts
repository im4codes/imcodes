/**
 * Shared launch, preflight, frozen-plan, per-unit retry, optional 2-seat root
 * council provisioning, standalone unit activation, and non-blocking Industry
 * Skill Pack installation hook reused by `OpcSetupWizard`, `OpcCompanyDashboard`,
 * and `OrgQuickInitModal`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { AGENT_SKILLS_ACTION } from '@shared/agent-skills.js';
import type { AgentAvailabilityEntry, AgentAvailabilityMap } from '@shared/agent-availability.js';
import { ADVISORY_COUNCIL_TEMPLATES } from '@shared/advisory-council.js';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  ORG_UNIT_KINDS,
  orgUnitNameError,
  validateOrgUnitTreeOperation,
  type OrgUnitBatchInitNodeInput,
  type OrgUnitKind,
  type OrgUnitRecord,
} from '@shared/org-units.js';
import {
  ORG_INIT_BLUEPRINTS,
  type OrgInitBlueprintId,
} from '@shared/org-init-blueprints.js';
import {
  getOpcCapabilityPack,
  groupOpcSkillsBySource,
  isOpcSkillInstalled,
  type OpcRecommendedSkill,
} from '@shared/opc-capability-packs.js';
import { sessionIdentitySessionKey } from '@shared/session-identity.js';
import {
  batchInitOrgUnitsApi,
  updateOrgUnitApi,
  upsertOrgUnitBindingApi,
} from '../org-units-api.js';
import { applyOrgUnitsSnapshot } from '../stores/org-units-store.js';
import { notifyOpcSkillsChanged } from '../stores/opc-hub-store.js';
import { listAgentSkills, runAgentSkills } from '../api/agent-skills.js';
import { applyAdvisoryCouncilConfig } from '../api/advisory-council.js';
import {
  DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID,
  type AdvisoryCouncilConfig,
} from '@shared/advisory-council.js';
import { setAdvisoryCouncilConfig } from '../stores/advisory-council-store.js';
import { doesWsMatchTarget, type WsTargetCheckable } from '../ws-target-guard.js';
import {
  getSessionAgentGroups,
  isSessionAgentChoiceHidden,
  isSessionAgentChoiceNonInteractive,
  isSessionAgentTypeSelectable,
} from '../components/session-agent-options.js';
import {
  ORG_UNIT_SPAWN_ERROR_CODES,
  OrgUnitSpawnError,
  extractOrgUnitErrorCode,
  resolveOrgUnitErrorMessage,
} from '../components/org-unit-errors.js';
import {
  allocateOrgUnitLaunchTargets,
  spawnOrgUnitMainSession,
  type AllocatedOrgUnitLaunchTarget,
} from '../components/org-unit-session-spawner.js';
import type { WsClient } from '../ws-client.js';

export { DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID };

export interface OrgQuickLaunchDraftNode {
  refId: string;
  parentRefId: string | null;
  kind: OrgUnitKind;
  name: string;
  identityContent: string;
  sortOrder: number;
  spawnMainSession: boolean;
}

export type OrgQuickLaunchNodeStatus = 'pending' | 'creating' | 'done' | 'error';

export interface OrgQuickLaunchProgressState {
  status: OrgQuickLaunchNodeStatus;
  unitId?: string;
  sessionName?: string;
  error?: string;
  needsProbeBeforeStart?: boolean;
}

export interface OrgQuickLaunchServerOption {
  id: string;
  name: string;
  online: boolean;
}

export type OrgQuickLaunchWsLike = Pick<
  WsClient,
  'connected' | 'onMessage' | 'sendSessionCommand' | 'requestSessionList'
> & WsTargetCheckable;

export interface FailedSkillInstall {
  source: string;
  name: string;
  error?: string;
}

export interface SkillInstallState {
  installing: boolean;
  done: boolean;
  installedCount: number;
  skippedCount: number;
  failedSkills: FailedSkillInstall[];
}

export interface LaunchCompletedInfo {
  createdByRefId: Record<string, string>;
  spawnedByRefId: Record<string, { unitId: string; sessionName: string; serverId: string }>;
  serverId: string;
  blueprintId: OrgInitBlueprintId;
}

export interface UseOrgUnitQuickLaunchOptions {
  initialBlueprintId: OrgInitBlueprintId;
  accountUserId?: string | null;
  relayOrigin?: string | null;
  selectedServerId?: string | null;
  onlineServers?: readonly OrgQuickLaunchServerOption[];
  availability?: AgentAvailabilityMap | null;
  requireVerifiedLogin?: boolean;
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
  onCompleted?: (createdByRefId: Record<string, string>, info: LaunchCompletedInfo) => void;
}

const EMPTY_SKILL_INSTALL_STATE: SkillInstallState = Object.freeze({
  installing: false,
  done: false,
  installedCount: 0,
  skippedCount: 0,
  failedSkills: [],
});

const UNAUTH_REASON_RE = /unauth|not.?auth|not.?log|login|sign.?in|credential|api.?key|expired/i;

/**
 * Determine whether an agent availability entry is actually usable for spawning.
 * Requires installed binary, no unauthenticated reason, and daemon-verified `loggedIn === true`.
 */
export function isAgentAvailabilityEntryUsable(entry: AgentAvailabilityEntry | undefined | null): boolean {
  if (!entry || entry.installed !== true) return false;
  if (entry.reason && UNAUTH_REASON_RE.test(entry.reason)) return false;
  if (entry.loggedIn !== true) return false;
  return true;
}

/**
 * Resolve a root council template ID that guarantees at least 2 distinct
 * advisor seats for OPC 2.0 CEO Office.
 */
export function resolveOpcRootCouncilTemplateId(preferredId?: string | null): string {
  if (preferredId) {
    const match = ADVISORY_COUNCIL_TEMPLATES.find((tpl) => tpl.id === preferredId);
    if (match && match.roles.length >= 2) return match.id;
  }
  const twoSeat = ADVISORY_COUNCIL_TEMPLATES.find((tpl) => tpl.id === DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID);
  if (twoSeat) return twoSeat.id;
  return ADVISORY_COUNCIL_TEMPLATES.find((tpl) => tpl.roles.length >= 2)?.id ?? DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID;
}

export function buildSelectableOrgAgentTypes(): Array<{ id: string; label: string }> {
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
  onlineServers: readonly OrgQuickLaunchServerOption[],
): string {
  if (onlineServers.length === 0) return selectedServerId ?? '';
  if (selectedServerId && onlineServers.some((s) => s.id === selectedServerId && s.online)) {
    return selectedServerId;
  }
  return onlineServers.find((s) => s.online)?.id ?? '';
}

export function useOrgUnitQuickLaunch(options: UseOrgUnitQuickLaunchOptions) {
  const {
    initialBlueprintId,
    accountUserId,
    relayOrigin,
    selectedServerId,
    onlineServers = [],
    availability,
    requireVerifiedLogin = false,
    ws,
    resolveServerWs,
    existingProjectNamesByServer,
    onSpawnMainSession,
    onCompleted,
  } = options;
  const { t } = useTranslation();

  const agentOptions = useMemo(() => buildSelectableOrgAgentTypes(), []);
  const nextRefSeqRef = useRef(0);
  const unitLocksRef = useRef(new Set<string>());
  const councilConfiguredForSessionRef = useRef(new Set<string>());
  const agentManuallyChosenRef = useRef(false);

  const usableAgentOptions = useMemo(() => {
    if (!availability) return agentOptions;
    return agentOptions.filter((opt) => isAgentAvailabilityEntryUsable(availability[opt.id]));
  }, [agentOptions, availability]);

  const usableAgentCount = availability ? usableAgentOptions.length : null;

  const instantiateBlueprint = useCallback((id: OrgInitBlueprintId): OrgQuickLaunchDraftNode[] => {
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
  }, [t]);

  const [blueprintId, setBlueprintId] = useState<OrgInitBlueprintId>(initialBlueprintId);
  const [draftNodes, setDraftNodes] = useState<OrgQuickLaunchDraftNode[]>(() => instantiateBlueprint(initialBlueprintId));
  const [targetServerId, setTargetServerId] = useState<string>(() =>
    pickDefaultTargetServerId(selectedServerId, onlineServers),
  );
  const [baseWorkspaceDir, setBaseWorkspaceDir] = useState<string>('');
  const [agentType, setAgentTypeState] = useState<string>(
    () => usableAgentOptions[0]?.id ?? agentOptions[0]?.id ?? 'codex-sdk',
  );
  const [requestedModel, setRequestedModel] = useState<string>('');

  const setAgentType = useCallback((next: string) => {
    agentManuallyChosenRef.current = true;
    setAgentTypeState(next);
  }, []);

  const setTargetServerIdWrapped = useCallback((next: string) => {
    setTargetServerId((prev) => {
      if (prev !== next) {
        agentManuallyChosenRef.current = false;
      }
      return next;
    });
  }, []);

  // Automatically select the first live-usable agent when availability arrives
  // and the user has not explicitly overridden the selection.
  useEffect(() => {
    if (!availability || agentManuallyChosenRef.current) return;
    if (usableAgentOptions.length === 0) return;
    if (!usableAgentOptions.some((opt) => opt.id === agentType)) {
      setAgentTypeState(usableAgentOptions[0]!.id);
    }
  }, [agentType, availability, usableAgentOptions]);

  const [running, setRunning] = useState(false);
  const [batchError, setBatchError] = useState('');
  const [createdByRefId, setCreatedByRefId] = useState<Record<string, string> | null>(null);
  const [frozenLaunchPlan, setFrozenLaunchPlan] = useState<Record<string, AllocatedOrgUnitLaunchTarget> | null>(null);
  const [progressByRef, setProgressByRef] = useState<Record<string, OrgQuickLaunchProgressState>>({});
  const [skillInstallState, setSkillInstallState] = useState<SkillInstallState>(EMPTY_SKILL_INSTALL_STATE);
  const [councilConfigured, setCouncilConfigured] = useState(false);
  const [councilConfig, setCouncilConfig] = useState<AdvisoryCouncilConfig | null>(null);

  const activeBlueprint = useMemo(
    () => ORG_INIT_BLUEPRINTS.find((b) => b.id === blueprintId) ?? ORG_INIT_BLUEPRINTS[0]!,
    [blueprintId],
  );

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

  const getValidatedServerWs = useCallback((serverId: string): OrgQuickLaunchWsLike | null => {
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
  }, [onlineServers, resolveServerWs, selectedServerId, ws]);

  const hasTargetConnection = Boolean(onSpawnMainSession)
    ? isTargetServerOnline
    : Boolean(getValidatedServerWs(targetServerId));

  const selectBlueprint = useCallback((id: OrgInitBlueprintId) => {
    setBlueprintId(id);
    setDraftNodes(instantiateBlueprint(id));
    setBatchError('');
    setCreatedByRefId(null);
    setFrozenLaunchPlan(null);
    setProgressByRef({});
    setSkillInstallState(EMPTY_SKILL_INSTALL_STATE);
    setCouncilConfigured(false);
    setCouncilConfig(null);
    councilConfiguredForSessionRef.current.clear();
  }, [instantiateBlueprint]);

  const updateDraftNode = useCallback((refId: string, patch: Partial<OrgQuickLaunchDraftNode>) => {
    setDraftNodes((prev) => prev.map((n) => (n.refId === refId ? { ...n, ...patch } : n)));
  }, []);

  const addDraftNode = useCallback(() => {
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
  }, [t]);

  const removeDraftNode = useCallback((refId: string) => {
    setDraftNodes((prev) => {
      if (prev.length <= 1) return prev;
      const target = prev.find((n) => n.refId === refId);
      if (!target) return prev;
      return prev
        .filter((n) => n.refId !== refId)
        .map((n) => (n.parentRefId === refId ? { ...n, parentRefId: target.parentRefId } : n));
    });
  }, []);

  const ensureRootCouncilConfigured = useCallback(async (
    rootSpawned: { serverId: string; sessionName: string },
  ): Promise<boolean> => {
    const key = `${rootSpawned.serverId}:${rootSpawned.sessionName}`;
    if (councilConfiguredForSessionRef.current.has(key)) return true;
    try {
      const templateId = resolveOpcRootCouncilTemplateId(activeBlueprint.defaultRootCouncilTemplateId);
      const res = await applyAdvisoryCouncilConfig(
        rootSpawned.serverId,
        {
          sessionName: rootSpawned.sessionName,
          templateId,
          driftWatchdogMode: 'auto',
        },
        relayOrigin,
      );
      if (res.ok !== false) {
        councilConfiguredForSessionRef.current.add(key);
        if (res.config) {
          setCouncilConfig(res.config);
          setAdvisoryCouncilConfig(rootSpawned.sessionName, res.config, {
            serverId: rootSpawned.serverId,
            relayOrigin,
            accountUserId,
          });
        }
        setCouncilConfigured(true);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }, [accountUserId, activeBlueprint.defaultRootCouncilTemplateId, relayOrigin]);

  const executeSpawnForNode = useCallback(async (
    node: OrgQuickLaunchDraftNode,
    unitId: string,
    launchPlan: Record<string, AllocatedOrgUnitLaunchTarget>,
    existingState?: OrgQuickLaunchProgressState,
  ): Promise<string | null> => {
    if (unitLocksRef.current.has(unitId)) return existingState?.sessionName ?? null;
    unitLocksRef.current.add(unitId);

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
        const effectiveAgentType = (availability && usableAgentOptions.length > 0 && !usableAgentOptions.some((o) => o.id === agentType))
          ? usableAgentOptions[0]!.id
          : agentType;
        const target = launchPlan[node.refId]
          ?? allocateOrgUnitLaunchTargets([node], baseWorkspaceDir, existingProjectNames)[node.refId]!;
        if (onSpawnMainSession) {
          sessionName = await onSpawnMainSession({
            serverId: targetServerId,
            project: target.project,
            dir: target.dir,
            agentType: effectiveAgentType,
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
            agentType: effectiveAgentType,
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
      return sessionName;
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
      return null;
    } finally {
      unitLocksRef.current.delete(unitId);
    }
  }, [
    accountUserId,
    agentType,
    availability,
    baseWorkspaceDir,
    existingProjectNames,
    getValidatedServerWs,
    isTargetServerOnline,
    onSpawnMainSession,
    onlineServers,
    relayOrigin,
    requestedModel,
    t,
    targetServerId,
    usableAgentOptions,
  ]);

  const installSkillPack = useCallback(async (
    serverId: string,
    selectedSkills: readonly OpcRecommendedSkill[],
  ): Promise<SkillInstallState> => {
    if (!serverId || selectedSkills.length === 0) {
      const doneState: SkillInstallState = {
        installing: false,
        done: true,
        installedCount: 0,
        skippedCount: 0,
        failedSkills: [],
      };
      setSkillInstallState(doneState);
      return doneState;
    }

    setSkillInstallState((prev) => ({ ...prev, installing: true, done: false }));
    let installedCount = 0;
    let skippedCount = 0;
    const failedSkills: FailedSkillInstall[] = [];

    try {
      let existing: Awaited<ReturnType<typeof listAgentSkills>> = [];
      try {
        existing = await listAgentSkills(serverId);
      } catch {
        // Proceed optimistically; server-side runAgentSkills handles errors per source.
      }
      const missing: OpcRecommendedSkill[] = [];
      for (const skill of selectedSkills) {
        if (isOpcSkillInstalled(skill, existing)) {
          skippedCount += 1;
        } else {
          missing.push(skill);
        }
      }
      const grouped = groupOpcSkillsBySource(missing);
      const results = await Promise.allSettled(
        grouped.map(async (group) => {
          const res = await runAgentSkills(serverId, {
            action: AGENT_SKILLS_ACTION.ADD,
            source: group.source,
            names: group.names,
          });
          return { group, res };
        }),
      );
      for (const settled of results) {
        if (settled.status === 'fulfilled') {
          const { group, res } = settled.value;
          if (res.ok) {
            installedCount += group.names.length;
          } else {
            for (const name of group.names) {
              failedSkills.push({ source: group.source, name, error: res.error });
            }
          }
        } else {
          failedSkills.push({ source: 'pack', name: 'skills', error: 'network_error' });
        }
      }
    } catch {
      for (const skill of selectedSkills) {
        failedSkills.push({ source: skill.source, name: skill.name, error: 'network_error' });
      }
    }

    if (installedCount > 0) {
      notifyOpcSkillsChanged(serverId);
    }

    const nextState: SkillInstallState = {
      installing: false,
      done: true,
      installedCount,
      skippedCount,
      failedSkills,
    };
    setSkillInstallState(nextState);
    return nextState;
  }, []);

  const retryFailedSkills = useCallback(async () => {
    if (!targetServerId || skillInstallState.installing || skillInstallState.failedSkills.length === 0) return;
    const toRetry: OpcRecommendedSkill[] = skillInstallState.failedSkills.map((item) => ({
      id: `${item.source}:${item.name}`,
      source: item.source,
      name: item.name,
      titleKey: item.name,
      summaryKey: '',
      deptRefIds: [],
      defaultSelected: true,
    }));
    const prevInstalled = skillInstallState.installedCount;
    const prevSkipped = skillInstallState.skippedCount;
    const res = await installSkillPack(targetServerId, toRetry);
    setSkillInstallState({
      installing: false,
      done: true,
      installedCount: prevInstalled + res.installedCount,
      skippedCount: prevSkipped + res.skippedCount,
      failedSkills: res.failedSkills,
    });
  }, [installSkillPack, skillInstallState, targetServerId]);

  const runInitialization = useCallback(async (runOpts?: {
    skillsToInstall?: readonly OpcRecommendedSkill[];
    autoConfigureCouncil?: boolean;
    onBeforeFinish?: (info: LaunchCompletedInfo) => void;
    nodeOverrides?: readonly OrgQuickLaunchDraftNode[];
  }) => {
    if (running) return null;
    if (usableAgentCount === 0 || (requireVerifiedLogin && usableAgentCount === null)) {
      setBatchError(t('opcHub.wizard.noAiLoggedInHint'));
      return null;
    }
    const activeNodes = runOpts?.nodeOverrides ?? draftNodes;
    const activeSpawnNodes = activeNodes.filter((n) => n.spawnMainSession);
    const planSnapshot = frozenLaunchPlan ?? allocateOrgUnitLaunchTargets(
      activeNodes,
      baseWorkspaceDir,
      existingProjectNames,
    );
    if (activeSpawnNodes.length > 0 && !hasTargetConnection) {
      setBatchError(
        t(
          isTargetServerOnline
            ? 'orgUnits.errors.server_no_connection'
            : 'orgUnits.errors.server_offline',
        ),
      );
      return null;
    }

    setRunning(true);
    setBatchError('');

    let refMap = createdByRefId;
    if (!refMap) {
      const payload: OrgUnitBatchInitNodeInput[] = activeNodes.map((n, idx) => ({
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
        setFrozenLaunchPlan(planSnapshot);
        applyOrgUnitsSnapshot(result.snapshot, { accountUserId, relayOrigin });
        const initialProgress: Record<string, OrgQuickLaunchProgressState> = {};
        for (const n of activeNodes) {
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
        return null;
      }
    }

    const spawnedByRefId: Record<string, { unitId: string; sessionName: string; serverId: string }> = {};
    for (const node of activeSpawnNodes) {
      const existing = progressByRef[node.refId];
      const unitId = refMap[node.refId];
      if (!unitId) continue;
      if (existing?.status === 'done' && existing.sessionName) {
        spawnedByRefId[node.refId] = { unitId, sessionName: existing.sessionName, serverId: targetServerId };
        continue;
      }
      const spawned = await executeSpawnForNode(node, unitId, planSnapshot, existing);
      if (spawned) {
        spawnedByRefId[node.refId] = { unitId, sessionName: spawned, serverId: targetServerId };
      }
    }

    const rootNode = activeNodes.find((n) => n.parentRefId === null) ?? activeNodes[0];
    const rootSpawned = rootNode ? spawnedByRefId[rootNode.refId] : undefined;
    if (runOpts?.autoConfigureCouncil && rootSpawned) {
      await ensureRootCouncilConfigured(rootSpawned);
    }

    if (runOpts?.skillsToInstall && runOpts.skillsToInstall.length > 0 && targetServerId) {
      void installSkillPack(targetServerId, runOpts.skillsToInstall);
    }

    const info: LaunchCompletedInfo = {
      createdByRefId: refMap,
      spawnedByRefId,
      serverId: targetServerId,
      blueprintId,
    };
    setRunning(false);
    runOpts?.onBeforeFinish?.(info);
    onCompleted?.(refMap, info);
    return info;
  }, [
    accountUserId,
    baseWorkspaceDir,
    blueprintId,
    createdByRefId,
    draftNodes,
    ensureRootCouncilConfigured,
    executeSpawnForNode,
    existingProjectNames,
    frozenLaunchPlan,
    hasTargetConnection,
    installSkillPack,
    isTargetServerOnline,
    onCompleted,
    progressByRef,
    relayOrigin,
    running,
    requireVerifiedLogin,
    t,
    targetServerId,
    usableAgentCount,
  ]);

  const retryNode = useCallback(async (
    node: OrgQuickLaunchDraftNode,
    retryOpts?: {
      autoConfigureCouncil?: boolean;
      onAfterSuccess?: (info: LaunchCompletedInfo) => void;
    },
  ): Promise<LaunchCompletedInfo | null> => {
    if (running || !createdByRefId) return null;
    const unitId = createdByRefId[node.refId];
    if (!unitId) return null;
    setRunning(true);
    try {
      const spawnedSession = await executeSpawnForNode(node, unitId, activeLaunchPlan, progressByRef[node.refId]);
      if (!spawnedSession) return null;

      const spawnedByRefId: Record<string, { unitId: string; sessionName: string; serverId: string }> = {};
      for (const n of draftNodes) {
        const uid = createdByRefId[n.refId];
        if (!uid) continue;
        if (n.refId === node.refId) {
          spawnedByRefId[n.refId] = { unitId: uid, sessionName: spawnedSession, serverId: targetServerId };
        } else {
          const prev = progressByRef[n.refId];
          if (prev?.status === 'done' && prev.sessionName) {
            spawnedByRefId[n.refId] = { unitId: uid, sessionName: prev.sessionName, serverId: targetServerId };
          }
        }
      }
      const rootNode = draftNodes.find((n) => n.parentRefId === null) ?? draftNodes[0];
      const rootSpawned = rootNode ? spawnedByRefId[rootNode.refId] : undefined;
      if (retryOpts?.autoConfigureCouncil && rootSpawned) {
        await ensureRootCouncilConfigured(rootSpawned);
      }
      const info: LaunchCompletedInfo = {
        createdByRefId,
        spawnedByRefId,
        serverId: targetServerId,
        blueprintId,
      };
      retryOpts?.onAfterSuccess?.(info);
      return info;
    } finally {
      setRunning(false);
    }
  }, [
    activeLaunchPlan,
    blueprintId,
    createdByRefId,
    draftNodes,
    ensureRootCouncilConfigured,
    executeSpawnForNode,
    progressByRef,
    running,
    targetServerId,
  ]);

  const activateExistingUnit = useCallback(async (
    unit: OrgUnitRecord,
    opts?: {
      preflightExisting?: boolean;
      targetServerIdOverride?: string | null;
      availabilityOverride?: AgentAvailabilityMap | null;
      requireVerifiedLogin?: boolean;
      wsOverride?: OrgQuickLaunchWsLike | null;
    },
  ): Promise<{ ok: true; serverId: string; sessionName: string } | { ok: false; error: string }> => {
    const srvId = opts?.targetServerIdOverride?.trim() || unit.headServerId?.trim() || targetServerId;
    if (!srvId) {
      return { ok: false, error: t('orgUnits.errors.server_offline') };
    }
    const effectiveAvailability = opts?.availabilityOverride !== undefined
      ? opts.availabilityOverride
      : availability;
    const mustVerifyLogin = opts?.requireVerifiedLogin ?? requireVerifiedLogin;
    const effectiveUsableOptions = effectiveAvailability
      ? agentOptions.filter((opt) => isAgentAvailabilityEntryUsable(effectiveAvailability[opt.id]))
      : (mustVerifyLogin ? [] : agentOptions);
    if (mustVerifyLogin && !effectiveAvailability) {
      return { ok: false, error: t('opcHub.wizard.noAiLoggedInHint') };
    }
    if (effectiveAvailability && effectiveUsableOptions.length === 0) {
      return { ok: false, error: t('opcHub.wizard.noAiLoggedInHint') };
    }
    if (unitLocksRef.current.has(unit.id)) {
      return { ok: false, error: 'activation_in_progress' };
    }
    unitLocksRef.current.add(unit.id);
    try {
      const draft: OrgQuickLaunchDraftNode = {
        refId: unit.id,
        parentRefId: unit.parentId,
        kind: unit.kind,
        name: unit.name,
        identityContent: unit.identityContent,
        sortOrder: unit.sortOrder,
        spawnMainSession: true,
      };
      const plan = allocateOrgUnitLaunchTargets([draft], baseWorkspaceDir, existingProjectNames);
      const target = plan[unit.id]!;
      const effectiveAgentType = (effectiveAvailability && effectiveUsableOptions.length > 0 && !effectiveUsableOptions.some((o) => o.id === agentType))
        ? effectiveUsableOptions[0]!.id
        : agentType;
      let sessionName: string;
      if (onSpawnMainSession) {
        sessionName = await onSpawnMainSession({
          serverId: srvId,
          project: target.project,
          dir: target.dir,
          agentType: effectiveAgentType,
          ...(requestedModel.trim() ? { requestedModel: requestedModel.trim() } : {}),
          ...(opts?.preflightExisting ? { preflightExisting: true } : {}),
        });
      } else {
        const targetWs = opts?.wsOverride && opts.wsOverride.connected && doesWsMatchTarget(opts.wsOverride, srvId)
          ? opts.wsOverride
          : getValidatedServerWs(srvId);
        if (!targetWs) {
          return { ok: false, error: t('orgUnits.errors.server_no_connection') };
        }
        sessionName = await spawnOrgUnitMainSession(targetWs, {
          project: target.project,
          dir: target.dir,
          agentType: effectiveAgentType,
          ...(requestedModel.trim() ? { requestedModel: requestedModel.trim() } : {}),
          preflightExisting: Boolean(opts?.preflightExisting),
        });
      }
      const bindingRes = await upsertOrgUnitBindingApi({
        targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION,
        targetKey: sessionIdentitySessionKey(srvId, sessionName),
        unitId: unit.id,
      });
      applyOrgUnitsSnapshot(bindingRes.snapshot, { accountUserId, relayOrigin });
      const headRes = await updateOrgUnitApi(unit.id, {
        headServerId: srvId,
        headSessionKey: sessionName,
      });
      applyOrgUnitsSnapshot(headRes.snapshot, { accountUserId, relayOrigin });
      return { ok: true, serverId: srvId, sessionName };
    } catch (err) {
      return { ok: false, error: resolveOrgUnitErrorMessage(t, err) };
    } finally {
      unitLocksRef.current.delete(unit.id);
    }
  }, [
    accountUserId,
    agentOptions,
    agentType,
    availability,
    baseWorkspaceDir,
    existingProjectNames,
    getValidatedServerWs,
    onSpawnMainSession,
    relayOrigin,
    requestedModel,
    requireVerifiedLogin,
    t,
    targetServerId,
  ]);

  const allSpawnDone = createdByRefId !== null && draftNodes.every((n) => {
    const state = progressByRef[n.refId];
    return !n.spawnMainSession || state?.status === 'done';
  });

  const readyCount = draftNodes.filter((n) => {
    if (!n.spawnMainSession) return createdByRefId !== null;
    return progressByRef[n.refId]?.status === 'done';
  }).length;

  const pack = useMemo(() => getOpcCapabilityPack(blueprintId), [blueprintId]);

  return {
    agentOptions,
    usableAgentOptions,
    usableAgentCount,
    blueprintId,
    activeBlueprint,
    pack,
    draftNodes,
    setDraftNodes,
    draftTreeItems,
    spawnNodes,
    targetServerId,
    setTargetServerId: setTargetServerIdWrapped,
    baseWorkspaceDir,
    setBaseWorkspaceDir,
    agentType,
    setAgentType,
    requestedModel,
    setRequestedModel,
    running,
    batchError,
    setBatchError,
    createdByRefId,
    frozenLaunchPlan,
    activeLaunchPlan,
    progressByRef,
    skillInstallState,
    councilConfigured,
    councilConfig,
    hasInvalidNodeName,
    targetServerOption,
    isTargetServerOnline,
    hasTargetConnection,
    allSpawnDone,
    readyCount,
    totalCount: draftNodes.length,
    selectBlueprint,
    updateDraftNode,
    addDraftNode,
    removeDraftNode,
    runInitialization,
    retryNode,
    activateExistingUnit,
    installSkillPack,
    retryFailedSkills,
  };
}
