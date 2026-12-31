/**
 * Daemon-side idempotent provisioning & configuration manager for Advisory Council.
 *
 * Manages 0-5 pinned heterogeneous advisor sub-sessions per parent Brain session:
 * - Serializes mutations (`apply` / `remove_slot`) per parent Brain session.
 * - Matches existing live pinned advisor sub-sessions 1:1 by `sessionName` / `slotId`
 *   and stops dropped/incompatible slots BEFORE creating replacements so full-5
 *   replacements never collide with the 5-advisor limit.
 * - Refreshes `transportConfig.advisor`, `label`, and independent `session`-scoped
 *   identity when a reused slot switches role/template.
 * - Rolls back newly created advisors when a mid-apply creation step fails.
 * - Persists mutations to the local session store (`upsertSession`) BEFORE queuing
 *   remote sync (`persistSessionRecord`).
 * - Syncs all active advisors (created and reused) onto Quick-Collab honestly without
 *   swallowing failures, and tracks pending config syncs for reconnect reconciliation.
 */

import { isSubSessionRecord } from '../../shared/agent-types.js';
import {
  ADVISORY_COUNCIL_ACTION,
  ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
  ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_COUNCIL_MAX_ADVISORS,
  ADVISORY_COUNCIL_TEMPLATES,
  ADVISORY_COUNCIL_WIRE_MSG,
  ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE,
  buildAdvisorRoleIdentity,
  composeAdvisorSessionIdentityDetailed,
  extractCouncilSharedIdentity,
  getAdvisorMetadataFromSession,
  getAdvisoryCouncilConfigFromSession,
  getAdvisoryCouncilTemplateById,
  hasManagedCouncilSharedIdentityBlock,
  isAdvisoryAdvisorSubSession,
  patchTransportConfigAdvisor,
  patchTransportConfigAdvisoryCouncil,
  resolveAdvisoryCouncilDefaultVisibility,
  resolveAdvisoryCouncilDriftWatchdogMode,
  resolveAdvisoryCouncilTimeoutSec,
  resolveDriftWatchdogEffectiveState,
  sanitizeCouncilSharedIdentity,
  selectHeterogeneousAdvisorModels,
  validateAdvisoryCouncilSlotsInput,
  type AdoptableSubSessionDto,
  type AdvisorModelCandidate,
  type AdvisoryCouncilAction,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilErrorCode,
  type AdvisoryCouncilSlotConfig,
  type AdvisoryCouncilSlotIdentitySnapshot,
  type AdvisoryCouncilTemplate,
  type AdvisoryCouncilVoteVisibility,
  type AdvisoryDriftWatchdogMode,
} from '../../shared/advisory-council.js';
import {
  adoptSubSessionUnlocked,
  detachAdoptedAdvisorRecordUnlocked,
  detachSlotUnlocked,
  listAdoptableSubSessionsCore,
  type AdvisoryCouncilAdoptHelpers,
  type AdoptSubSessionInput,
  type DetachCouncilSlotInput,
  type OpenPairRef,
} from './advisory-council-adopt.js';
import {
  defaultAdvisoryCouncilDriftWatchdog,
  isSessionOrgBound,
  type AdvisoryCouncilDriftWatchdog,
} from './advisory-council-drift-watchdog.js';
import {
  defaultRefreshSessionIdentity,
  getAdvisoryCouncilIdentitiesUnlocked,
  isAdvisorManagedIndividualBlock,
  isAdvisorManagedSharedBlock,
  normalizeRefreshResult,
  rollbackIdentityWritesWithCas,
  updateAdvisoryCouncilIdentitiesUnlocked,
  writeIdentityWithCasRetry,
  type AppliedIdentityWrite,
  type IdentityProfileSnapshot,
  type RefreshSessionIdentityResult,
} from './advisory-council-identities.js';
import type { LocalIdentityDeleteExpected } from './session-identity-local-store.js';
import { SESSION_IDENTITY_SCOPES, sessionIdentitySessionKey } from '../../shared/session-identity.js';
import {
  isStrictOrgUnitSubtreeTarget,
  type OrgUnitBinding,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import { getLocalOrgUnitsSnapshot, replaceLocalOrgUnitsSnapshot } from './org-units-local-store.js';
import { invokeOrgUnitsManage } from './org-units-mcp.js';
import { persistSessionRecord } from '../agent/session-manager.js';
import { getSession, listSessions, upsertSession, type SessionRecord } from '../store/session-store.js';
import logger from '../util/logger.js';
import { getActiveServerLink, type ActiveServerLink } from './active-server-link.js';
import {
  getLocalSessionIdentityProfileStrict,
  putLocalSessionIdentityProfile,
  removeLocalSessionIdentityProfile,
} from './session-identity-local-store.js';
import { createSubSessionFromMcp, type CreateSubSessionFromMcpDeps } from './subsession-mcp-create.js';
import { stopSubSession } from './subsession-manager.js';

export interface AdvisoryCouncilManageInput {
  action: AdvisoryCouncilAction;
  templateId?: string | null;
  slots?: AdvisoryCouncilSlotConfig[];
  slotId?: string;
  subSessionName?: string;
  roleLabel?: string;
  roleKey?: string;
  stance?: string;
  roleGuidance?: string;
  sharedIdentity?: string;
  targetSession?: string;
  driftWatchdogMode?: AdvisoryDriftWatchdogMode;
}

export type AdvisoryCouncilManageResult =
  | {
      ok: true;
      templates?: readonly AdvisoryCouncilTemplate[];
      config?: AdvisoryCouncilConfig;
      slotIdentities?: Record<string, AdvisoryCouncilSlotIdentitySnapshot>;
      adoptableSubSessions?: AdoptableSubSessionDto[];
      adoptedSessionName?: string;
      detachedSessionName?: string;
      reusedSlots?: string[];
      createdSlots?: string[];
      removedSlots?: string[];
      rosterSynced?: boolean;
      rosterErrors?: string[];
    }
  | {
      ok: false;
      error: AdvisoryCouncilErrorCode;
      message: string;
      config?: AdvisoryCouncilConfig;
      slotIdentities?: Record<string, AdvisoryCouncilSlotIdentitySnapshot>;
    };

export interface AdvisoryCouncilProvisionDeps {
  getSession?: (name: string) => SessionRecord | null | undefined;
  listSessions?: () => SessionRecord[];
  upsertSession?: (record: SessionRecord) => void;
  persistSession?: (record: SessionRecord, name: string) => void;
  getIdentity?: (
    scope: typeof SESSION_IDENTITY_SCOPES.SESSION,
    scopeKey: string,
  ) => Promise<IdentityProfileSnapshot | null>;
  putIdentity?: (input: {
    scope: typeof SESSION_IDENTITY_SCOPES.SESSION;
    scopeKey: string;
    content: string;
    source: 'mcp';
    expectedRevision?: number | null;
    expectedContentHash?: string | null;
  }) => Promise<unknown>;
  removeIdentity?: (
    scope: typeof SESSION_IDENTITY_SCOPES.SESSION,
    scopeKey: string,
    expected?: LocalIdentityDeleteExpected,
  ) => Promise<boolean>;
  refreshSessionIdentity?: (sessionName: string) => Promise<void | RefreshSessionIdentityResult>;
  createSubSession?: typeof createSubSessionFromMcp;
  createSubSessionDeps?: CreateSubSessionFromMcpDeps;
  stopSubSession?: (sessionName: string, link: unknown) => Promise<{ ok: boolean; message?: string }>;
  addToQuickCollab?: (
    hostSessionName: string,
    targetSessionName: string,
    alias: string,
  ) => Promise<{ ok: boolean; message?: string } | void>;
  listAvailableModels?: (brain: SessionRecord) => Promise<AdvisorModelCandidate[]>;
  getServerLink?: () => ActiveServerLink | null;
  resolveServerId?: () => Promise<string>;
  isOrgBound?: (sessionName: string, session?: SessionRecord | null) => boolean;
  getOrgUnitsSnapshot?: () => OrgUnitTreeSnapshot | null;
  fetchOrgUnitsSnapshot?: (serverId: string) => Promise<OrgUnitTreeSnapshot | null>;
  getCurrentOwnerUserId?: () => Promise<string | null>;
  getOpenPairs?: (sessionName: string) => OpenPairRef[];
  driftWatchdog?: AdvisoryCouncilDriftWatchdog;
  suppressConfigSync?: boolean;
  now?: () => number;
}

// Per-Brain async mutex so concurrent apply/remove calls serialize deterministically.
const brainLocks = new Map<string, Promise<void>>();
// Pending remote CONFIG_SYNC entries replayed on server reconnect.
const pendingConfigSyncs = new Map<string, AdvisoryCouncilConfig>();

async function withBrainCouncilLock<T>(brainName: string, fn: () => Promise<T>): Promise<T> {
  const prev = brainLocks.get(brainName) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate, () => gate);
  brainLocks.set(brainName, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (brainLocks.get(brainName) === chained) {
      brainLocks.delete(brainName);
    }
  }
}

export function __resetAdvisoryCouncilProvisionStateForTests(): void {
  brainLocks.clear();
  pendingConfigSyncs.clear();
}

async function defaultResolveServerId(): Promise<string> {
  const { loadCredentials } = await import('../bind/bind-flow.js');
  const creds = await loadCredentials();
  return creds?.serverId ?? '';
}

function inferProviderFamily(agentType: string): string {
  const t = agentType.toLowerCase();
  if (t.includes('claude')) return 'anthropic';
  if (t.includes('codex')) return 'openai';
  if (t.includes('agy') || t.includes('gemini')) return 'google';
  if (t.includes('deepseek')) return 'deepseek';
  if (t.includes('qwen')) return 'qwen';
  if (t.includes('kimi')) return 'moonshot';
  if (t.includes('grok')) return 'xai';
  if (t.includes('copilot')) return 'github';
  if (t.includes('cursor')) return 'cursor';
  return t;
}

async function defaultListAvailableModels(brain: SessionRecord): Promise<AdvisorModelCandidate[]> {
  const candidates: AdvisorModelCandidate[] = [];
  try {
    const { probeExecutionPoolSdks } = await import('./sdk-execution-pool-probe.js');
    const probe = await probeExecutionPoolSdks({ callerSessionName: brain.name });
    for (const sdk of probe.sdks) {
      if (!sdk.loggedIn || !Array.isArray(sdk.models) || sdk.models.length === 0) continue;
      for (const model of sdk.models) {
        if (typeof model === 'string' && model.trim()) {
          candidates.push({
            agentType: sdk.provider,
            providerFamily: sdk.providerFamily || inferProviderFamily(sdk.provider),
            model: model.trim(),
          });
        }
      }
    }
  } catch (err) {
    logger.warn({ err, brain: brain.name }, 'advisory-council: failed to probe logged-in SDK model catalog');
  }
  if (candidates.length === 0 && brain.agentType) {
    const knownModel = brain.requestedModel?.trim() || undefined;
    if (knownModel) {
      candidates.push({
        agentType: brain.agentType,
        providerFamily: inferProviderFamily(brain.agentType),
        model: knownModel,
      });
    }
  }
  return candidates;
}

function validateBrainCaller(
  callerName: string,
  lookup: (name: string) => SessionRecord | null | undefined,
): { ok: true; brain: SessionRecord } | { ok: false; result: AdvisoryCouncilManageResult } {
  const trimmed = callerName.trim();
  const brain = trimmed ? lookup(trimmed) : undefined;
  if (!brain || brain.state === 'stopped' || isSubSessionRecord(brain) || brain.role !== 'brain') {
    return {
      ok: false,
      result: {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: 'Only active main (Brain) sessions may manage Advisory Council configuration',
      },
    };
  }
  return { ok: true, brain };
}

function findExistingLiveAdvisorsForBrain(
  brainName: string,
  sessions: readonly SessionRecord[],
): SessionRecord[] {
  return sessions.filter(
    (s) => s.parentSession === brainName && s.state !== 'stopped' && isAdvisoryAdvisorSubSession(s),
  );
}

function emitCouncilConfigSync(
  link: ActiveServerLink | null,
  sessionName: string,
  config: AdvisoryCouncilConfig,
): boolean {
  if (!link) {
    pendingConfigSyncs.set(sessionName, config);
    return false;
  }
  if (link.isConnected && !link.isConnected()) {
    pendingConfigSyncs.set(sessionName, config);
    return false;
  }
  const frame = {
    type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_SYNC,
    sessionName,
    config,
  };
  try {
    if (link.trySend) {
      const ok = link.trySend(frame);
      if (ok === false) {
        pendingConfigSyncs.set(sessionName, config);
        return false;
      }
    } else {
      link.send(frame);
    }
    pendingConfigSyncs.delete(sessionName);
    return true;
  } catch (err) {
    pendingConfigSyncs.set(sessionName, config);
    logger.warn({ err, sessionName }, 'advisory-council: failed to emit config sync');
    return false;
  }
}

/**
 * Replay any pending Advisory Council config syncs when the daemon WS reconnects.
 */
export function flushPendingAdvisoryCouncilSyncs(
  link: ActiveServerLink | null,
  deps: { listSessions?: () => SessionRecord[] } = {},
): number {
  if (!link) return 0;
  if (link.isConnected && !link.isConnected()) return 0;
  let sent = 0;
  for (const [sessionName, config] of [...pendingConfigSyncs.entries()]) {
    if (emitCouncilConfigSync(link, sessionName, config)) {
      sent += 1;
    }
  }
  // If no pending map entry existed (e.g. after daemon restart), still reconcile
  // brains that carry a stored Advisory Council config in the local store.
  if (sent === 0 && deps.listSessions) {
    for (const session of deps.listSessions()) {
      if (isSubSessionRecord(session) || session.role !== 'brain' || session.state === 'stopped') continue;
      const stored = getAdvisoryCouncilConfigFromSession(session);
      if (!stored) continue;
      if (emitCouncilConfigSync(link, session.name, stored)) {
        sent += 1;
      }
    }
  }
  return sent;
}

function saveSessionLocalAndSync(
  record: SessionRecord,
  upsertFn: (rec: SessionRecord) => void,
  persistFn: (rec: SessionRecord, name: string) => void,
): void {
  upsertFn(record);
  persistFn(record, record.name);
}

function isAdvisorCompatibleWithSlot(
  advisor: SessionRecord,
  slot: AdvisoryCouncilSlotConfig,
): boolean {
  if (slot.agentType && advisor.agentType !== slot.agentType) return false;
  if (slot.model && advisor.requestedModel !== slot.model) return false;
  return true;
}

function advisorMetadataNeedsUpdate(
  advisor: SessionRecord,
  slot: AdvisoryCouncilSlotConfig,
  templateId: string | null,
  parentBrainSession: string,
): boolean {
  const prev = getAdvisorMetadataFromSession(advisor);
  if (!prev) return true;
  return prev.slotId !== slot.slotId
    || prev.roleKey !== slot.roleKey
    || prev.roleLabel !== slot.roleLabel
    || (prev.templateId ?? null) !== templateId
    || (prev.stance ?? undefined) !== (slot.stance ?? undefined)
    || prev.parentBrainSession !== parentBrainSession
    || advisor.label !== slot.roleLabel;
}

export function getAdvisoryCouncilConfig(
  callerName: string,
  deps: AdvisoryCouncilProvisionDeps = {},
): AdvisoryCouncilManageResult {
  const lookup = deps.getSession ?? getSession;
  const listAll = deps.listSessions ?? (() => listSessions());
  const now = (deps.now ?? Date.now)();

  const auth = validateBrainCaller(callerName, lookup);
  if (!auth.ok) return auth.result;

  const existingConfig = getAdvisoryCouncilConfigFromSession(auth.brain);
  const liveAdvisors = findExistingLiveAdvisorsForBrain(auth.brain.name, listAll());
  const orgPred = deps.isOrgBound ?? isSessionOrgBound;
  if (existingConfig) {
    const hydratedSlots = existingConfig.slots.map((slot) => {
      const bound = (slot.sessionName ? liveAdvisors.find((a) => a.name === slot.sessionName) : undefined)
        ?? liveAdvisors.find((a) => getAdvisorMetadataFromSession(a)?.slotId === slot.slotId);
      return {
        ...slot,
        sessionName: bound?.name ?? null,
      };
    });
    const mode = existingConfig.driftWatchdogMode ?? ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE;
    return {
      ok: true,
      config: {
        ...existingConfig,
        defaultVisibility: existingConfig.defaultVisibility ?? ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
        timeoutSec: existingConfig.timeoutSec ?? ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
        driftWatchdogMode: mode,
        effectiveDriftWatchdog: resolveDriftWatchdogEffectiveState({
          mode,
          isOrgBound: orgPred(auth.brain.name, auth.brain),
          advisorCount: hydratedSlots.filter((s) => Boolean(s.sessionName)).length,
        }),
        slots: hydratedSlots,
      },
    };
  }
  return {
    ok: true,
    config: {
      templateId: null,
      slots: [],
      defaultVisibility: ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
      timeoutSec: ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
      driftWatchdogMode: ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE,
      effectiveDriftWatchdog: resolveDriftWatchdogEffectiveState({
        mode: ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE,
        isOrgBound: orgPred(auth.brain.name, auth.brain),
        advisorCount: 0,
      }),
      updatedAt: now,
    },
  };
}

async function applyAdvisoryCouncilConfigUnlocked(
  callerName: string,
  input: {
    templateId?: string | null;
    slots?: AdvisoryCouncilSlotConfig[];
    sharedIdentity?: string;
    defaultVisibility?: AdvisoryCouncilVoteVisibility;
    timeoutSec?: number;
    driftWatchdogMode?: AdvisoryDriftWatchdogMode;
  },
  deps: AdvisoryCouncilProvisionDeps = {},
): Promise<AdvisoryCouncilManageResult> {
  const lookup = deps.getSession ?? getSession;
  const listAll = deps.listSessions ?? (() => listSessions());
  const upsertFn = deps.upsertSession ?? upsertSession;
  const persistFn = deps.persistSession ?? persistSessionRecord;
  const getIdentityFn = deps.getIdentity ?? getLocalSessionIdentityProfileStrict;
  const putIdentityFn = deps.putIdentity ?? putLocalSessionIdentityProfile;
  const removeIdentityFn = deps.removeIdentity ?? ((scope, scopeKey) => removeLocalSessionIdentityProfile(scope, scopeKey));
  const refreshFn = deps.refreshSessionIdentity ?? defaultRefreshSessionIdentity;
  const createFn = deps.createSubSession ?? createSubSessionFromMcp;
  const stopFn = deps.stopSubSession ?? (async (name: string, link: unknown) => {
    const res = await stopSubSession(name, link as Parameters<typeof stopSubSession>[1]);
    return { ok: res.ok, ...(res.failed?.[0]?.message ? { message: res.failed[0].message } : {}) };
  });
  const getLink = deps.getServerLink ?? (() => getActiveServerLink());
  const resolveServerId = deps.resolveServerId ?? defaultResolveServerId;
  const listModelsFn = deps.listAvailableModels ?? defaultListAvailableModels;
  const now = (deps.now ?? Date.now)();

  const auth = validateBrainCaller(callerName, lookup);
  if (!auth.ok) return auth.result;
  const brain = auth.brain;

  const prevConfig = getAdvisoryCouncilConfigFromSession(lookup(brain.name) ?? brain);

  let effectiveSharedIdentity: string | undefined = prevConfig?.sharedIdentity;
  if (input.sharedIdentity !== undefined) {
    const sharedRes = sanitizeCouncilSharedIdentity(input.sharedIdentity);
    if (!sharedRes.ok) {
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
        message: sharedRes.message,
      };
    }
    effectiveSharedIdentity = sharedRes.value;
  }
  const sharedIdentityChanged = (effectiveSharedIdentity ?? undefined) !== (prevConfig?.sharedIdentity ?? undefined);

  let effectiveVisibility: AdvisoryCouncilVoteVisibility =
    prevConfig?.defaultVisibility ?? ADVISORY_COUNCIL_DEFAULT_VISIBILITY;
  if (input.defaultVisibility !== undefined) {
    const visRes = resolveAdvisoryCouncilDefaultVisibility(input.defaultVisibility);
    if (!visRes.ok || input.defaultVisibility === null) {
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
        message: visRes.ok ? 'defaultVisibility must be "blind" or "public"' : visRes.message,
      };
    }
    effectiveVisibility = visRes.defaultVisibility;
  }

  let effectiveTimeoutSec: number =
    prevConfig?.timeoutSec ?? ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC;
  if (input.timeoutSec !== undefined) {
    const timeoutRes = resolveAdvisoryCouncilTimeoutSec(input.timeoutSec);
    if (!timeoutRes.ok || input.timeoutSec === null) {
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
        message: timeoutRes.ok ? 'timeoutSec must be an integer between 20 and 300' : timeoutRes.message,
      };
    }
    effectiveTimeoutSec = timeoutRes.timeoutSec;
  }

  let effectiveDriftMode: AdvisoryDriftWatchdogMode =
    prevConfig?.driftWatchdogMode ?? ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE;
  if (input.driftWatchdogMode !== undefined) {
    const modeRes = resolveAdvisoryCouncilDriftWatchdogMode(input.driftWatchdogMode);
    if (!modeRes.ok || input.driftWatchdogMode === null) {
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
        message: modeRes.ok ? 'driftWatchdogMode must be "auto", "on", or "off"' : modeRes.message,
      };
    }
    effectiveDriftMode = modeRes.driftWatchdogMode;
  }
  const orgPred = deps.isOrgBound ?? isSessionOrgBound;

  let templateId: string | null = null;
  let desiredSlots: AdvisoryCouncilSlotConfig[] = [];

  if (input.slots !== undefined) {
    const validated = validateAdvisoryCouncilSlotsInput(input.slots);
    if (!validated.ok) {
      return {
        ok: false,
        error: input.slots && Array.isArray(input.slots) && input.slots.length > ADVISORY_COUNCIL_MAX_ADVISORS
          ? ADVISORY_COUNCIL_ERRORS.LIMIT_EXCEEDED
          : ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
        message: validated.message,
      };
    }
    desiredSlots = validated.slots;
    templateId = input.templateId?.trim() || null;
  } else if (input.templateId) {
    const tpl = getAdvisoryCouncilTemplateById(input.templateId.trim());
    if (!tpl) {
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.TEMPLATE_NOT_FOUND,
        message: `Unknown Advisory Council template: ${input.templateId}`,
      };
    }
    templateId = tpl.id;
    desiredSlots = tpl.roles.map((r) => ({
      slotId: r.slotId,
      roleKey: r.roleKey,
      roleLabel: r.defaultLabel,
      stance: r.stance,
      roleGuidance: r.roleGuidance,
    }));
  } else if (
    input.sharedIdentity !== undefined
    || input.defaultVisibility !== undefined
    || input.timeoutSec !== undefined
    || input.driftWatchdogMode !== undefined
  ) {
    templateId = prevConfig?.templateId ?? null;
    desiredSlots = prevConfig?.slots ?? [];
  } else {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
      message: 'Either templateId, slots (0-5 entries), sharedIdentity, defaultVisibility, timeoutSec, or driftWatchdogMode is required',
    };
  }

  const allSessions = listAll();
  const existingAdvisors = findExistingLiveAdvisorsForBrain(brain.name, allSessions);
  const existingBySlotId = new Map<string, SessionRecord>();
  const existingByName = new Map<string, SessionRecord>();
  for (const adv of existingAdvisors) {
    existingByName.set(adv.name, adv);
    const meta = getAdvisorMetadataFromSession(adv);
    if (meta?.slotId && !existingBySlotId.has(meta.slotId)) {
      existingBySlotId.set(meta.slotId, adv);
    }
  }

  // Exact 1:1 matching: reuse only compatible advisors and never claim the same advisor twice.
  const matchedBySlot = new Map<string, SessionRecord>();
  const claimedNames = new Set<string>();
  for (const slot of desiredSlots) {
    const candidateByName = slot.sessionName ? existingByName.get(slot.sessionName) : undefined;
    if (candidateByName && !claimedNames.has(candidateByName.name) && isAdvisorCompatibleWithSlot(candidateByName, slot)) {
      matchedBySlot.set(slot.slotId, candidateByName);
      claimedNames.add(candidateByName.name);
      continue;
    }
    const candidateBySlot = existingBySlotId.get(slot.slotId);
    if (candidateBySlot && !claimedNames.has(candidateBySlot.name) && isAdvisorCompatibleWithSlot(candidateBySlot, slot)) {
      matchedBySlot.set(slot.slotId, candidateBySlot);
      claimedNames.add(candidateBySlot.name);
    }
  }

  const link = getLink();
  const serverId = await resolveServerId().catch(() => '');

  // Track previous stored slot configs and any slots already applied in this run
  // so partial-failure convergence preserves custom `roleGuidance`, `effort`, etc.
  const prevSlotBySession = new Map<string, AdvisoryCouncilSlotConfig>();
  const prevSlotById = new Map<string, AdvisoryCouncilSlotConfig>();
  for (const prevSlot of prevConfig?.slots ?? []) {
    if (prevSlot.sessionName) prevSlotBySession.set(prevSlot.sessionName, prevSlot);
    prevSlotById.set(prevSlot.slotId, prevSlot);
  }
  const appliedSlotBySession = new Map<string, AdvisoryCouncilSlotConfig>();

  const persistConvergedCouncilState = (
    message: string,
    templateHint: string | null,
  ): AdvisoryCouncilManageResult => {
    const survivingAdvisors = findExistingLiveAdvisorsForBrain(brain.name, listAll());
    const survivingSlots: AdvisoryCouncilSlotConfig[] = survivingAdvisors.map((adv, idx) => {
      const meta = getAdvisorMetadataFromSession(adv);
      const prior = appliedSlotBySession.get(adv.name)
        ?? prevSlotBySession.get(adv.name)
        ?? (meta?.slotId ? prevSlotById.get(meta.slotId) : undefined);
      return {
        ...(prior ?? {}),
        slotId: meta?.slotId ?? prior?.slotId ?? `slot_${idx + 1}`,
        roleKey: meta?.roleKey ?? prior?.roleKey ?? `advisor_${idx + 1}`,
        roleLabel: meta?.roleLabel ?? prior?.roleLabel ?? adv.label ?? adv.name,
        ...(meta?.stance ? { stance: meta.stance } : (prior?.stance ? { stance: prior.stance } : {})),
        ...(prior?.roleGuidance ? { roleGuidance: prior.roleGuidance } : {}),
        ...(adv.effort ? { effort: adv.effort } : (prior?.effort ? { effort: prior.effort } : {})),
        agentType: adv.agentType,
        ...(adv.requestedModel ? { model: adv.requestedModel } : (prior?.model ? { model: prior.model } : {})),
        sessionName: adv.name,
        ...(meta?.adopted || prior?.adopted ? { adopted: true } : {}),
      };
    });
    const convergedConfig: AdvisoryCouncilConfig = {
      templateId: survivingSlots.length > 0 ? templateHint : null,
      slots: survivingSlots,
      // Keep previously committed sharedIdentity on rollback so omitted-shared retries stay consistent.
      ...(prevConfig?.sharedIdentity ? { sharedIdentity: prevConfig.sharedIdentity } : {}),
      defaultVisibility: effectiveVisibility,
      timeoutSec: effectiveTimeoutSec,
      driftWatchdogMode: effectiveDriftMode,
      effectiveDriftWatchdog: resolveDriftWatchdogEffectiveState({
        mode: effectiveDriftMode,
        isOrgBound: orgPred(brain.name, brain),
        advisorCount: survivingSlots.filter((s) => Boolean(s.sessionName)).length,
      }),
      updatedAt: now,
    };
    const fresh = lookup(brain.name) ?? brain;
    const updated: SessionRecord = {
      ...fresh,
      transportConfig: patchTransportConfigAdvisoryCouncil(fresh.transportConfig, convergedConfig),
      updatedAt: now,
    };
    saveSessionLocalAndSync(updated, upsertFn, persistFn);
    if (!deps.suppressConfigSync) {
      emitCouncilConfigSync(link, fresh.name, convergedConfig);
    }
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
      message,
      config: convergedConfig,
    };
  };

  // Preflight models before stopping any live advisors so probe errors abort cleanly.
  const missingSlots = desiredSlots.filter((slot) => !matchedBySlot.has(slot.slotId));
  let availableModels: AdvisorModelCandidate[] = [];
  if (missingSlots.length > 0) {
    try {
      availableModels = await listModelsFn(brain);
    } catch (err) {
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
        message: `Failed to query available models: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const autoSlotsNeeded = missingSlots.filter((s) => !s.agentType).length;
  const autoModels = autoSlotsNeeded > 0
    ? selectHeterogeneousAdvisorModels(
        autoSlotsNeeded,
        availableModels,
        {
          agentType: brain.agentType ?? 'claude-code',
          providerFamily: inferProviderFamily(brain.agentType ?? 'claude-code'),
          model: brain.requestedModel ?? undefined,
        },
      )
    : [];

  const removedSlots: string[] = [];
  const failedRemovals: string[] = [];

  // Detach adopted advisors (preserving their live sessions & unpinning them) and stop
  // dropped/incompatible auto-created advisor slots FIRST so full-5 replacement never collides with cap=5.
  for (const prev of existingAdvisors) {
    if (claimedNames.has(prev.name)) continue;
    const meta = getAdvisorMetadataFromSession(prev);
    const label = meta?.slotId ?? prev.name;
    if (meta?.adopted === true) {
      const detachRes = await detachAdoptedAdvisorRecordUnlocked(prev, brain, deps, adoptHelpers);
      if (!detachRes.ok) {
        failedRemovals.push(`${label}: ${detachRes.message}`);
        continue;
      }
      removedSlots.push(label);
      continue;
    }
    try {
      const stopRes = await stopFn(prev.name, link);
      if (!stopRes || !stopRes.ok) {
        failedRemovals.push(`${label}: ${stopRes?.message ?? 'stop returned ok=false'}`);
        continue;
      }
      removedSlots.push(label);
    } catch (err) {
      failedRemovals.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (failedRemovals.length > 0) {
    return persistConvergedCouncilState(
      `Failed to remove dropped advisor slot(s): ${failedRemovals.join('; ')}`,
      getAdvisoryCouncilConfigFromSession(lookup(brain.name) ?? brain)?.templateId ?? null,
    );
  }

  // Advisory Council advisors live strictly in their own broadcast domain (`@council` /
  // `reviewKind="council"`) and must NEVER be written into `quick_collab_agents`.
  const finalSlots: AdvisoryCouncilSlotConfig[] = [];
  const reusedSlots: string[] = [];
  const createdSlots: string[] = [];
  const newlyCreatedNames: string[] = [];
  const rosterErrors: string[] = [];
  const appliedReusedWrites: AppliedIdentityWrite[] = [];
  const appliedReusedRecords: Array<{ sessionName: string; prevRecord: SessionRecord }> = [];
  const refreshTargets = new Set<string>();
  let autoModelIdx = 0;

  const rollbackApplyChanges = async (): Promise<string> => {
    const rollbackErrors: string[] = [];
    for (const createdName of newlyCreatedNames) {
      let stopped = false;
      try {
        const stopRes = await stopFn(createdName, link);
        if (stopRes && stopRes.ok) {
          stopped = true;
        } else {
          rollbackErrors.push(`${createdName}: ${stopRes?.message ?? 'stop returned ok=false'}`);
        }
      } catch (err) {
        rollbackErrors.push(`${createdName}: ${err instanceof Error ? err.message : String(err)}`);
      }
      // If a newly created advisor could not be stopped and remains live, revert its
      // shared block back to prevConfig.sharedIdentity so surviving seats never stay on V2.
      if (!stopped) {
        const surviving = lookup(createdName);
        if (surviving && surviving.state !== 'stopped') {
          const scopeKey = sessionIdentitySessionKey(serverId, createdName);
          const revertRes = await writeIdentityWithCasRetry({
            scopeKey,
            sessionName: createdName,
            deps,
            computeNext: (current) => {
              const curContent = current?.content ?? '';
              return composeAdvisorSessionIdentityDetailed({
                sharedIdentity: prevConfig?.sharedIdentity,
                existingContent: curContent,
                existingIsManaged: true,
                existingIndividualIsManaged: true,
              });
            },
          });
          if (revertRes.ok) {
            const meta = getAdvisorMetadataFromSession(surviving);
            if (meta) {
              const nextTc = patchTransportConfigAdvisor(
                surviving.transportConfig,
                { ...meta, hasManagedSharedBlock: Boolean(prevConfig?.sharedIdentity) },
                { pin: true },
              );
              saveSessionLocalAndSync({ ...surviving, transportConfig: nextTc, updatedAt: now }, upsertFn, persistFn);
            }
            refreshTargets.add(createdName);
          } else {
            rollbackErrors.push(`${createdName} identity revert: ${revertRes.message}`);
          }
        }
      }
    }
    await rollbackIdentityWritesWithCas(appliedReusedWrites, deps);
    for (let i = appliedReusedRecords.length - 1; i >= 0; i -= 1) {
      const entry = appliedReusedRecords[i]!;
      appliedSlotBySession.delete(entry.sessionName);
      saveSessionLocalAndSync(entry.prevRecord, upsertFn, persistFn);
    }
    return rollbackErrors.length > 0 ? ` (rollback failures: ${rollbackErrors.join('; ')})` : '';
  };

  for (const slot of desiredSlots) {
    const reused = matchedBySlot.get(slot.slotId);
    const roleIndividualIdentity = buildAdvisorRoleIdentity({
      roleLabel: slot.roleLabel,
      roleKey: slot.roleKey,
      stance: slot.stance,
      roleGuidance: slot.roleGuidance,
      parentBrainSession: brain.name,
      templateId,
    });
    const identity = composeAdvisorSessionIdentityDetailed({
      sharedIdentity: effectiveSharedIdentity,
      individualIdentity: roleIndividualIdentity,
    }).content;

    if (reused) {
      // Use the exact same `sessionIdentitySessionKey(serverId, sessionName)` key as
      // `subsession-mcp-create.ts` and `session-identity-resolver.ts`.
      const prevMeta = getAdvisorMetadataFromSession(reused);
      const prevSlot = prevSlotBySession.get(reused.name) ?? prevSlotById.get(slot.slotId);
      const isAdopted = prevMeta?.adopted === true || slot.adopted === true;
      const roleChanged = prevMeta?.roleKey !== slot.roleKey
        || prevMeta?.roleLabel !== slot.roleLabel
        || (prevMeta?.stance ?? undefined) !== (slot.stance ?? undefined)
        || (prevMeta?.templateId ?? null) !== templateId;
      const guidanceChanged = (slot.roleGuidance ?? undefined) !== (prevSlot?.roleGuidance ?? undefined);
      // Clearing previously saved guidance on an adopted slot must remove the old instruction too.
      const replaceIndividual = isAdopted
        ? (guidanceChanged && (Boolean(slot.roleGuidance) || Boolean(prevSlot?.roleGuidance)))
        : (roleChanged || guidanceChanged);

      // Always inspect reused slot's actual stored shared block (at most 5 advisors) so
      // partial-failure retries, surviving rollback seats, and omitted-shared applies converge.
      const checkIdentity = true;

      let identityChanged = false;
      let nextHasManaged = isAdvisorManagedSharedBlock(
        prevMeta,
        undefined,
        Boolean(prevConfig?.sharedIdentity),
      );
      let nextHasManagedIndividual = !isAdopted || prevMeta?.hasManagedIndividualBlock === true;
      let nextEscaped = Boolean(prevMeta?.sharedMarkersEscaped);
      let metaChanged = false;
      if (checkIdentity) {
        const scopeKey = sessionIdentitySessionKey(serverId, reused.name);
        const writeRes = await writeIdentityWithCasRetry({
          scopeKey,
          sessionName: reused.name,
          deps,
          computeNext: (current) => {
            const existingContent = current?.content ?? '';
            const hasManagedShared = isAdvisorManagedSharedBlock(
              prevMeta,
              existingContent,
              Boolean(prevConfig?.sharedIdentity),
            );
            const hasManagedInd = isAdvisorManagedIndividualBlock(prevMeta, slot);
            nextHasManagedIndividual = replaceIndividual ? true : hasManagedInd;
            const actualShared = extractCouncilSharedIdentity(existingContent, {
              isManaged: hasManagedShared,
            });
            const targetShared = effectiveSharedIdentity ?? '';
            if (!replaceIndividual && actualShared === targetShared && hasManagedShared === Boolean(effectiveSharedIdentity)) {
              return { content: existingContent, escapedExisting: false };
            }
            if (replaceIndividual) {
              return composeAdvisorSessionIdentityDetailed({
                sharedIdentity: effectiveSharedIdentity,
                individualIdentity: roleIndividualIdentity,
              });
            }
            return composeAdvisorSessionIdentityDetailed({
              sharedIdentity: effectiveSharedIdentity,
              existingContent,
              existingIsManaged: hasManagedShared,
              existingIndividualIsManaged: hasManagedInd,
              existingBodyAlreadyEscaped: prevMeta?.sharedMarkersEscaped === true,
              unescapeBodyWhenUnwrapped: prevMeta?.sharedMarkersEscaped === true && !effectiveSharedIdentity,
            });
          },
        });
        if (!writeRes.ok) {
          const suffix = await rollbackApplyChanges();
          return persistConvergedCouncilState(`${writeRes.message}${suffix}`, templateId);
        }
        identityChanged = writeRes.changed;
        nextHasManaged = Boolean(effectiveSharedIdentity);
        nextEscaped = (replaceIndividual || !effectiveSharedIdentity)
          ? false
          : Boolean(prevMeta?.sharedMarkersEscaped || writeRes.escapedExisting);
        metaChanged = prevMeta?.hasManagedSharedBlock !== nextHasManaged
          || prevMeta?.hasManagedIndividualBlock !== nextHasManagedIndividual
          || Boolean(prevMeta?.sharedMarkersEscaped) !== nextEscaped;
        if (writeRes.changed) {
          appliedReusedWrites.push({
            sessionName: reused.name,
            scopeKey,
            previous: writeRes.previous,
            written: writeRes.written,
            prevMarkersEscaped: prevMeta?.sharedMarkersEscaped === true,
          });
        }
      }
      // Always schedule runtime refresh for reused live advisors on apply so retrying
      // after a transient refresh failure converges honestly (sync short-circuits if synced).
      refreshTargets.add(reused.name);

      if (identityChanged || metaChanged || advisorMetadataNeedsUpdate(reused, slot, templateId, brain.name)) {
        appliedReusedRecords.push({ sessionName: reused.name, prevRecord: reused });
        const nextTc = patchTransportConfigAdvisor(reused.transportConfig, {
          slotId: slot.slotId,
          roleKey: slot.roleKey,
          roleLabel: slot.roleLabel,
          templateId,
          ...(slot.stance ? { stance: slot.stance } : {}),
          parentBrainSession: brain.name,
          ...(isAdopted ? { adopted: true } : {}),
          hasManagedSharedBlock: nextHasManaged,
          hasManagedIndividualBlock: nextHasManagedIndividual,
          ...(nextEscaped ? { sharedMarkersEscaped: true } : {}),
        }, { pin: true });
        const updatedAdvisor: SessionRecord = {
          ...reused,
          label: slot.roleLabel,
          transportConfig: nextTc,
          updatedAt: now,
        };
        saveSessionLocalAndSync(updatedAdvisor, upsertFn, persistFn);
      }

      reusedSlots.push(slot.slotId);
      const nextSlot: AdvisoryCouncilSlotConfig = {
        ...slot,
        agentType: slot.agentType ?? reused.agentType,
        model: slot.model ?? reused.requestedModel ?? undefined,
        sessionName: reused.name,
        ...(isAdopted ? { adopted: true } : {}),
      };
      appliedSlotBySession.set(reused.name, nextSlot);
      finalSlots.push(nextSlot);
      continue;
    }

    // Never inherit another provider's model when slot.agentType is explicitly provided.
    let agentType: string;
    let model: string | undefined;
    if (slot.agentType) {
      agentType = slot.agentType;
      model = slot.model ?? availableModels.find((c) => c.agentType === slot.agentType)?.model;
    } else {
      const chosen = autoModels[autoModelIdx] ?? {
        agentType: brain.agentType ?? 'claude-code',
        model: undefined,
      };
      autoModelIdx += 1;
      agentType = chosen.agentType;
      model = slot.model ?? chosen.model;
    }

    let createRes: Awaited<ReturnType<typeof createSubSessionFromMcp>>;
    try {
      createRes = await createFn(
        {
          callerName: brain.name,
          agentType,
          ...(model ? { model } : {}),
          ...(slot.effort ? { effort: slot.effort } : {}),
          label: slot.roleLabel,
          pin: true,
          identity,
          advisorMetadata: {
            slotId: slot.slotId,
            roleKey: slot.roleKey,
            roleLabel: slot.roleLabel,
            templateId,
            stance: slot.stance,
            parentBrainSession: brain.name,
            hasManagedSharedBlock: Boolean(effectiveSharedIdentity),
            hasManagedIndividualBlock: true,
          },
        },
        deps.createSubSessionDeps,
      );
    } catch (err) {
      createRes = {
        ok: false,
        error: 'session_create_internal_error',
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (!createRes.ok) {
      const suffix = await rollbackApplyChanges();
      return persistConvergedCouncilState(
        `Failed to provision advisor slot "${slot.slotId}": ${createRes.message}${suffix}`,
        templateId,
      );
    }

    newlyCreatedNames.push(createRes.sessionName);
    createdSlots.push(slot.slotId);
    const createdSlot: AdvisoryCouncilSlotConfig = {
      ...slot,
      agentType: createRes.agentType,
      model: createRes.model ?? undefined,
      effort: createRes.effort ?? undefined,
      sessionName: createRes.sessionName,
    };
    appliedSlotBySession.set(createRes.sessionName, createdSlot);
    finalSlots.push(createdSlot);
  }

  const nextConfig: AdvisoryCouncilConfig = {
    templateId,
    slots: finalSlots,
    ...(effectiveSharedIdentity ? { sharedIdentity: effectiveSharedIdentity } : {}),
    defaultVisibility: effectiveVisibility,
    timeoutSec: effectiveTimeoutSec,
    driftWatchdogMode: effectiveDriftMode,
    effectiveDriftWatchdog: resolveDriftWatchdogEffectiveState({
      mode: effectiveDriftMode,
      isOrgBound: orgPred(brain.name, brain),
      advisorCount: finalSlots.filter((s) => Boolean(s.sessionName)).length,
    }),
    updatedAt: now,
  };
  const freshBrain = lookup(brain.name) ?? brain;
  const updatedBrain: SessionRecord = {
    ...freshBrain,
    transportConfig: patchTransportConfigAdvisoryCouncil(freshBrain.transportConfig, nextConfig),
    updatedAt: now,
  };
  saveSessionLocalAndSync(updatedBrain, upsertFn, persistFn);
  if (!deps.suppressConfigSync) {
    emitCouncilConfigSync(link, freshBrain.name, nextConfig);
  }

  const refreshFailures: string[] = [];
  for (const sessionName of refreshTargets) {
    const rawRes = await refreshFn(sessionName).catch((err) => ({
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    }));
    const res = normalizeRefreshResult(rawRes);
    if (!res.ok) {
      refreshFailures.push(`${sessionName}: ${res.message ?? 'runtime refresh failed'}`);
    }
  }
  if (refreshFailures.length > 0) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
      message: `Config saved, but runtime identity refresh failed: ${refreshFailures.join('; ')}`,
      config: nextConfig,
    };
  }

  const rosterSynced = rosterErrors.length === 0;
  return {
    ok: true,
    config: nextConfig,
    reusedSlots,
    createdSlots,
    removedSlots,
    rosterSynced,
    ...(rosterErrors.length > 0 ? { rosterErrors } : {}),
  };
}

export async function applyAdvisoryCouncilConfig(
  callerName: string,
  input: {
    templateId?: string | null;
    slots?: AdvisoryCouncilSlotConfig[];
    sharedIdentity?: string;
    defaultVisibility?: AdvisoryCouncilVoteVisibility;
    timeoutSec?: number;
    driftWatchdogMode?: AdvisoryDriftWatchdogMode;
  },
  deps: AdvisoryCouncilProvisionDeps = {},
): Promise<AdvisoryCouncilManageResult> {
  const key = callerName.trim();
  if (!key) return applyAdvisoryCouncilConfigUnlocked(callerName, input, deps);
  return withBrainCouncilLock(key, () => applyAdvisoryCouncilConfigUnlocked(callerName, input, deps));
}

export async function updateAdvisoryCouncilIdentities(
  callerName: string,
  input: {
    sharedIdentity?: string;
    slotId?: string;
    roleGuidance?: string;
  },
  deps: AdvisoryCouncilProvisionDeps = {},
): Promise<AdvisoryCouncilManageResult> {
  const key = callerName.trim();
  if (!key) return updateAdvisoryCouncilIdentitiesUnlocked(callerName, input, deps, adoptHelpers);
  return withBrainCouncilLock(key, () => updateAdvisoryCouncilIdentitiesUnlocked(callerName, input, deps, adoptHelpers));
}

export async function removeAdvisoryCouncilSlot(
  callerName: string,
  slotId: string,
  deps: AdvisoryCouncilProvisionDeps = {},
): Promise<AdvisoryCouncilManageResult> {
  const cleanSlotId = slotId.trim();
  if (!cleanSlotId) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
      message: 'slotId is required',
    };
  }
  const key = callerName.trim();
  return withBrainCouncilLock(key, async () => {
    const currentRes = getAdvisoryCouncilConfig(callerName, deps);
    if (!currentRes.ok) return currentRes;
    const current = currentRes.config!;
    const targetSlot = current.slots.find((s) => s.slotId === cleanSlotId);
    if (!targetSlot) {
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.NOT_FOUND,
        message: `Advisor slot not found: ${cleanSlotId}`,
      };
    }
    const lookup = deps.getSession ?? getSession;
    const liveTarget = targetSlot.sessionName ? lookup(targetSlot.sessionName) : undefined;
    const isAdopted = targetSlot.adopted === true || (liveTarget ? getAdvisorMetadataFromSession(liveTarget)?.adopted === true : false);
    if (isAdopted) {
      return detachSlotUnlocked(callerName, { slotId: cleanSlotId, ...(targetSlot.sessionName ? { subSessionName: targetSlot.sessionName } : {}) }, deps, adoptHelpers);
    }
    const nextSlots = current.slots.filter((s) => s.slotId !== cleanSlotId);
    return applyAdvisoryCouncilConfigUnlocked(
      callerName,
      {
        templateId: current.templateId,
        slots: nextSlots,
        defaultVisibility: current.defaultVisibility,
        timeoutSec: current.timeoutSec,
        driftWatchdogMode: current.driftWatchdogMode,
      },
      deps,
    );
  });
}

const adoptHelpers: AdvisoryCouncilAdoptHelpers = {
  validateBrainCaller,
  findExistingLiveAdvisorsForBrain,
  saveSessionLocalAndSync,
  emitCouncilConfigSync,
  resolveServerId: defaultResolveServerId,
  refreshSessionIdentity: defaultRefreshSessionIdentity,
};

export function listAdoptableSubSessions(
  callerName: string,
  deps: AdvisoryCouncilProvisionDeps = {},
): AdvisoryCouncilManageResult {
  const res = listAdoptableSubSessionsCore(callerName, deps, adoptHelpers);
  if (!res.ok) return res.error;
  return { ok: true, adoptableSubSessions: res.adoptableSubSessions };
}

export async function adoptSubSessionIntoCouncil(
  callerName: string,
  input: AdoptSubSessionInput,
  deps: AdvisoryCouncilProvisionDeps = {},
): Promise<AdvisoryCouncilManageResult> {
  const key = callerName.trim();
  if (!key) return adoptSubSessionUnlocked(callerName, input, deps, adoptHelpers);
  return withBrainCouncilLock(key, () => adoptSubSessionUnlocked(callerName, input, deps, adoptHelpers));
}

export async function detachAdvisoryCouncilSlot(
  callerName: string,
  input: DetachCouncilSlotInput,
  deps: AdvisoryCouncilProvisionDeps = {},
): Promise<AdvisoryCouncilManageResult> {
  const key = callerName.trim();
  if (!key) return detachSlotUnlocked(callerName, input, deps, adoptHelpers);
  return withBrainCouncilLock(key, () => detachSlotUnlocked(callerName, input, deps, adoptHelpers));
}

async function defaultFetchOrgUnitsSnapshot(serverId: string): Promise<OrgUnitTreeSnapshot | null> {
  try {
    const res = await invokeOrgUnitsManage({ action: 'list' });
    if (res.status !== 'ok') return null;
    const userId = typeof res.userId === 'string' ? res.userId.trim() : '';
    const version = typeof res.version === 'number' && Number.isFinite(res.version) ? Math.trunc(res.version) : -1;
    const updatedAt = typeof res.updatedAt === 'number' && Number.isFinite(res.updatedAt) ? Math.trunc(res.updatedAt) : Date.now();
    if (!userId || version < 0 || !Array.isArray(res.units) || !Array.isArray(res.bindings)) {
      return null;
    }
    const fresh: OrgUnitTreeSnapshot = {
      userId,
      serverId,
      version,
      updatedAt,
      units: res.units as OrgUnitRecord[],
      bindings: res.bindings as OrgUnitBinding[],
    };
    try {
      replaceLocalOrgUnitsSnapshot(fresh, { serverId });
    } catch {
      // Best-effort cache refresh; authorization uses the freshly fetched snapshot.
    }
    return fresh;
  } catch {
    return null;
  }
}

async function authorizeCouncilTarget(
  authenticatedCaller: string,
  targetSessionRaw: string | undefined,
  deps: AdvisoryCouncilProvisionDeps,
): Promise<{ ok: true; effectiveSession: string } | { ok: false; result: AdvisoryCouncilManageResult }> {
  const caller = authenticatedCaller.trim();
  const target = targetSessionRaw?.trim() || caller;
  if (!target || target === caller) {
    return { ok: true, effectiveSession: caller };
  }
  const lookup = deps.getSession ?? getSession;
  const callerRecord = caller ? lookup(caller) : undefined;
  const targetRecord = lookup(target);
  if (!callerRecord || callerRecord.state === 'stopped' || isSubSessionRecord(callerRecord) || callerRecord.role !== 'brain') {
    return {
      ok: false,
      result: {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: 'Only active main (Brain) sessions may manage a subordinate Advisory Council',
      },
    };
  }
  if (!targetRecord || targetRecord.state === 'stopped' || isSubSessionRecord(targetRecord) || targetRecord.role !== 'brain') {
    return {
      ok: false,
      result: {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: 'targetSession must be an active subordinate main session on this server',
      },
    };
  }
  const resolveServerId = deps.resolveServerId ?? defaultResolveServerId;
  const serverId = (await resolveServerId().catch(() => '')).trim();
  if (!serverId) {
    return {
      ok: false,
      result: {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: 'Server identity unavailable for org-unit subtree authorization',
      },
    };
  }

  let localSnapshot: OrgUnitTreeSnapshot | null = null;
  if (deps.getOrgUnitsSnapshot) {
    localSnapshot = deps.getOrgUnitsSnapshot();
  } else {
    try {
      localSnapshot = getLocalOrgUnitsSnapshot();
    } catch {
      localSnapshot = null;
    }
  }

  // Always prefer a fresh authoritative snapshot from the server so revoked hierarchies
  // or stale local caches on the same server can never grant authorization.
  let snapshot: OrgUnitTreeSnapshot | null = null;
  const hasExplicitLocalOnly = Boolean(deps.getOrgUnitsSnapshot && !deps.fetchOrgUnitsSnapshot);
  if (deps.fetchOrgUnitsSnapshot) {
    snapshot = await deps.fetchOrgUnitsSnapshot(serverId).catch(() => null);
  } else if (!hasExplicitLocalOnly) {
    snapshot = await defaultFetchOrgUnitsSnapshot(serverId);
  } else {
    snapshot = localSnapshot;
  }

  // Fail closed when snapshot is missing, ownerless, or bound to another server.
  if (
    !snapshot
    || !snapshot.userId?.trim()
    || !snapshot.serverId?.trim()
    || snapshot.serverId.trim() !== serverId
  ) {
    return {
      ok: false,
      result: {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: 'Org-unit snapshot unavailable or mismatched for subtree authorization',
      },
    };
  }

  const snapshotOwner = snapshot.userId.trim();
  // Verify current owner when caller/deps supply an authoritative owner ID.
  if (deps.getCurrentOwnerUserId) {
    const currentOwner = (await deps.getCurrentOwnerUserId().catch(() => null))?.trim() ?? '';
    if (!currentOwner || currentOwner !== snapshotOwner) {
      return {
        ok: false,
        result: {
          ok: false,
          error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
          message: 'Org-unit snapshot owner does not match current bound owner',
        },
      };
    }
  }
  // Reject stale snapshot if a newer version exists for the same server and owner.
  if (
    localSnapshot
    && localSnapshot.serverId?.trim() === serverId
    && localSnapshot.userId?.trim() === snapshotOwner
    && typeof localSnapshot.version === 'number'
    && typeof snapshot.version === 'number'
    && snapshot.version < localSnapshot.version
  ) {
    return {
      ok: false,
      result: {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: 'Org-unit snapshot is stale for subtree authorization',
      },
    };
  }

  const scopedSnapshot: OrgUnitTreeSnapshot = {
    ...snapshot,
    units: snapshot.units.filter((u) => !u.userId || u.userId === snapshotOwner),
    bindings: snapshot.bindings.filter((b) => !b.userId || b.userId === snapshotOwner),
  };
  if (!isStrictOrgUnitSubtreeTarget(scopedSnapshot, serverId, caller, target)) {
    return {
      ok: false,
      result: {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: `Caller "${caller}" is not an ancestor org-unit head of "${target}"`,
      },
    };
  }
  return { ok: true, effectiveSession: target };
}

export async function executeAdvisoryCouncilManage(
  callerName: string,
  input: AdvisoryCouncilManageInput,
  deps: AdvisoryCouncilProvisionDeps = {},
): Promise<AdvisoryCouncilManageResult> {
  const authTarget = await authorizeCouncilTarget(callerName, input.targetSession, deps);
  if (!authTarget.ok) return authTarget.result;
  const effectiveCaller = authTarget.effectiveSession;

  switch (input.action) {
    case ADVISORY_COUNCIL_ACTION.LIST_TEMPLATES: {
      const auth = validateBrainCaller(effectiveCaller, deps.getSession ?? getSession);
      if (!auth.ok) return auth.result;
      return { ok: true, templates: ADVISORY_COUNCIL_TEMPLATES };
    }
    case ADVISORY_COUNCIL_ACTION.GET:
      return getAdvisoryCouncilConfig(effectiveCaller, deps);
    case ADVISORY_COUNCIL_ACTION.APPLY_TEMPLATE:
      if (!input.templateId?.trim()) {
        return {
          ok: false,
          error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
          message: 'templateId is required for action="apply_template"',
        };
      }
      return applyAdvisoryCouncilConfig(
        effectiveCaller,
        {
          templateId: input.templateId,
          ...(input.sharedIdentity !== undefined ? { sharedIdentity: input.sharedIdentity } : {}),
          ...(input.driftWatchdogMode !== undefined ? { driftWatchdogMode: input.driftWatchdogMode } : {}),
        },
        deps,
      );
    case ADVISORY_COUNCIL_ACTION.PROVISION_CUSTOM:
      if (!Array.isArray(input.slots)) {
        return {
          ok: false,
          error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
          message: 'slots array (0-5) is required for action="provision_custom"',
        };
      }
      return applyAdvisoryCouncilConfig(
        effectiveCaller,
        {
          templateId: input.templateId ?? null,
          slots: input.slots,
          ...(input.sharedIdentity !== undefined ? { sharedIdentity: input.sharedIdentity } : {}),
          ...(input.driftWatchdogMode !== undefined ? { driftWatchdogMode: input.driftWatchdogMode } : {}),
        },
        deps,
      );
    case ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES:
      return updateAdvisoryCouncilIdentities(
        effectiveCaller,
        {
          ...(input.sharedIdentity !== undefined ? { sharedIdentity: input.sharedIdentity } : {}),
          ...(input.slotId !== undefined ? { slotId: input.slotId } : {}),
          ...(input.roleGuidance !== undefined ? { roleGuidance: input.roleGuidance } : {}),
        },
        deps,
      );
    case ADVISORY_COUNCIL_ACTION.REMOVE_SLOT:
      return removeAdvisoryCouncilSlot(effectiveCaller, input.slotId ?? '', deps);
    case ADVISORY_COUNCIL_ACTION.ADOPT_SUBSESSION:
      return adoptSubSessionIntoCouncil(
        effectiveCaller,
        {
          subSessionName: input.subSessionName ?? '',
          ...(input.roleLabel !== undefined ? { roleLabel: input.roleLabel } : {}),
          ...(input.roleKey !== undefined ? { roleKey: input.roleKey } : {}),
          ...(input.slotId !== undefined ? { slotId: input.slotId } : {}),
          ...(input.stance !== undefined ? { stance: input.stance } : {}),
          ...(input.roleGuidance !== undefined ? { roleGuidance: input.roleGuidance } : {}),
        },
        deps,
      );
    case ADVISORY_COUNCIL_ACTION.DETACH_SLOT:
      return detachAdvisoryCouncilSlot(
        effectiveCaller,
        {
          ...(input.slotId !== undefined ? { slotId: input.slotId } : {}),
          ...(input.subSessionName !== undefined ? { subSessionName: input.subSessionName } : {}),
        },
        deps,
      );
    default:
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
        message: `Unsupported action: ${String(input.action)}`,
      };
  }
}

export async function handleAdvisoryCouncilWsApplyRequest(
  msg: Record<string, unknown>,
  deps: AdvisoryCouncilProvisionDeps = {},
): Promise<void> {
  if (msg.type !== ADVISORY_COUNCIL_WIRE_MSG.APPLY_REQUEST) return;
  const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim() : '';
  const sessionName = typeof msg.sessionName === 'string' ? msg.sessionName.trim() : '';
  const action = (typeof msg.action === 'string' ? msg.action.trim() : 'apply') as
    | 'apply'
    | 'remove_slot'
    | 'adopt_subsession'
    | 'detach_slot'
    | 'list_adoptable'
    | 'update_identities'
    | 'get_identities';
  const link = (deps.getServerLink ?? (() => getActiveServerLink()))();

  // Suppress duplicate CONFIG_SYNC because APPLY_RESULT carries the single authoritative config update.
  const applyDeps: AdvisoryCouncilProvisionDeps = { ...deps, suppressConfigSync: true };

  let result: AdvisoryCouncilManageResult;
  if (action === 'remove_slot') {
    result = await removeAdvisoryCouncilSlot(sessionName, typeof msg.slotId === 'string' ? msg.slotId : '', applyDeps);
  } else if (action === 'get_identities') {
    result = await getAdvisoryCouncilIdentitiesUnlocked(sessionName, applyDeps, adoptHelpers);
  } else if (action === 'update_identities') {
    result = await updateAdvisoryCouncilIdentities(
      sessionName,
      {
        ...(typeof msg.sharedIdentity === 'string' ? { sharedIdentity: msg.sharedIdentity } : {}),
        ...(typeof msg.slotId === 'string' ? { slotId: msg.slotId } : {}),
        ...(typeof msg.roleGuidance === 'string' ? { roleGuidance: msg.roleGuidance } : {}),
      },
      applyDeps,
    );
  } else if (action === 'adopt_subsession') {
    result = await adoptSubSessionIntoCouncil(
      sessionName,
      {
        subSessionName: typeof msg.subSessionName === 'string' ? msg.subSessionName : '',
        ...(typeof msg.roleLabel === 'string' ? { roleLabel: msg.roleLabel } : {}),
        ...(typeof msg.slotId === 'string' ? { slotId: msg.slotId } : {}),
        ...(typeof msg.roleGuidance === 'string' ? { roleGuidance: msg.roleGuidance } : {}),
      },
      applyDeps,
    );
  } else if (action === 'detach_slot') {
    result = await detachAdvisoryCouncilSlot(
      sessionName,
      {
        ...(typeof msg.slotId === 'string' ? { slotId: msg.slotId } : {}),
        ...(typeof msg.subSessionName === 'string' ? { subSessionName: msg.subSessionName } : {}),
      },
      applyDeps,
    );
  } else if (action === 'list_adoptable') {
    result = listAdoptableSubSessions(sessionName, applyDeps);
  } else {
    result = await applyAdvisoryCouncilConfig(
      sessionName,
      {
        ...(msg.templateId !== undefined ? { templateId: typeof msg.templateId === 'string' ? msg.templateId : null } : {}),
        ...(Array.isArray(msg.slots) ? { slots: msg.slots as AdvisoryCouncilSlotConfig[] } : {}),
        ...(typeof msg.sharedIdentity === 'string' ? { sharedIdentity: msg.sharedIdentity } : {}),
        ...(msg.defaultVisibility !== undefined ? { defaultVisibility: msg.defaultVisibility as AdvisoryCouncilVoteVisibility } : {}),
        ...(msg.timeoutSec !== undefined ? { timeoutSec: msg.timeoutSec as number } : {}),
        ...(msg.driftWatchdogMode !== undefined ? { driftWatchdogMode: msg.driftWatchdogMode as AdvisoryDriftWatchdogMode } : {}),
      },
      applyDeps,
    );
  }

  if (link && requestId) {
    const reply = {
      type: ADVISORY_COUNCIL_WIRE_MSG.APPLY_RESULT,
      requestId,
      sessionName,
      result,
    };
    try {
      if (link.trySend) link.trySend(reply);
      else link.send(reply);
    } catch (err) {
      logger.warn({ err, requestId, sessionName }, 'advisory-council: failed to send apply result');
    }
  }
}

export async function handleAdvisoryCouncilDriftAckRequest(
  msg: Record<string, unknown>,
  deps: AdvisoryCouncilProvisionDeps = {},
): Promise<void> {
  if (msg.type !== ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ACK_REQUEST) return;
  const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim() : '';
  const sessionName = typeof msg.sessionName === 'string' ? msg.sessionName.trim() : '';
  const alertId = typeof msg.alertId === 'string' ? msg.alertId.trim() : '';
  const link = (deps.getServerLink ?? (() => getActiveServerLink()))();
  const watchdog = deps.driftWatchdog ?? defaultAdvisoryCouncilDriftWatchdog;
  const ackRes = watchdog.acknowledgeAlert(sessionName, alertId, deps.now?.());

  if (link && requestId) {
    const reply = ackRes.ok
      ? {
          type: ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ACK_RESULT,
          requestId,
          sessionName,
          result: { ok: true, alert: ackRes.alert },
        }
      : {
          type: ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ACK_RESULT,
          requestId,
          sessionName,
          result: {
            ok: false,
            error: ADVISORY_COUNCIL_ERRORS.NOT_FOUND,
            message: ackRes.message,
          },
        };
    try {
      if (link.trySend) link.trySend(reply);
      else link.send(reply);
    } catch (err) {
      logger.warn({ err, requestId, sessionName, alertId }, 'advisory-council: failed to send drift ack result');
    }
  }
}
