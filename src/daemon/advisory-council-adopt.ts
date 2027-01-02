/**
 * Adopt an existing idle sub-session into a Brain's Advisory Council (auto-pinning
 * it away from Task Pair / execution-pool dispatch) and detach a council slot back
 * to an ordinary unpinned sub-session without stopping or deleting it.
 */

import { isSubSessionRecord } from '../../shared/agent-types.js';
import {
  ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
  ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_COUNCIL_LABEL_MAX_CHARS,
  ADVISORY_COUNCIL_MAX_ADVISORS,
  ADVISORY_COUNCIL_ROLE_KEY_MAX_CHARS,
  ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE,
  buildAdvisorRoleIdentity,
  composeAdvisorSessionIdentityDetailed,
  getAdvisorMetadataFromSession,
  getAdvisoryCouncilConfigFromSession,
  isAdvisoryAdvisorSubSession,
  patchTransportConfigAdvisor,
  patchTransportConfigAdvisoryCouncil,
  resolveDriftWatchdogEffectiveState,
  sanitizeAdvisorIndividualIdentity,
  stripCouncilSharedIdentityBlock,
  type AdoptableSubSessionDto,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
} from '../../shared/advisory-council.js';
import { SESSION_IDENTITY_SCOPES, sessionIdentitySessionKey } from '../../shared/session-identity.js';
import { isSubSessionPinned, type SubSessionPinActivePair } from '../../shared/subsession-pin.js';
import { isTerminalTaskPairStatus } from '../../shared/task-pair.js';
import { resolveEffectiveSessionModel } from '../../shared/session-model.js';
import { persistSessionRecord } from '../agent/session-manager.js';
import { getSession, listSessions, upsertSession, type SessionRecord } from '../store/session-store.js';
import { getActiveServerLink, type ActiveServerLink } from './active-server-link.js';
import { isSessionOrgBound } from './advisory-council-drift-watchdog.js';
import {
  buildCasExpected,
  isAdvisorManagedSharedBlock,
  normalizeRefreshResult,
  refreshHostBrainWithWarning,
  readSlotIdentitySnapshots,
  type RefreshSessionIdentityResult,
} from './advisory-council-identities.js';
import {
  getLocalSessionIdentityProfileStrict,
  putLocalSessionIdentityProfile,
  removeLocalSessionIdentityProfile,
} from './session-identity-local-store.js';
import { setSubSessionPinOnDaemon } from './subsession-pin.js';
import { getTaskPairStore } from './task-pairs/store.js';
import type {
  AdvisoryCouncilManageResult,
  AdvisoryCouncilProvisionDeps,
} from './advisory-council-provision.js';

export interface OpenPairRef {
  taskId: string;
  title?: string | null;
  status: string;
}

export interface AdoptSubSessionInput {
  subSessionName: string;
  roleLabel?: string;
  roleKey?: string;
  slotId?: string;
  stance?: string;
  roleGuidance?: string;
}

export interface DetachCouncilSlotInput {
  slotId?: string;
  subSessionName?: string;
}

export interface AdvisoryCouncilAdoptHelpers {
  validateBrainCaller: (
    callerName: string,
    lookup: (name: string) => SessionRecord | null | undefined,
  ) => { ok: true; brain: SessionRecord } | { ok: false; result: AdvisoryCouncilManageResult };
  findExistingLiveAdvisorsForBrain: (
    brainName: string,
    sessions: readonly SessionRecord[],
  ) => SessionRecord[];
  saveSessionLocalAndSync: (
    record: SessionRecord,
    upsertFn: (rec: SessionRecord) => void,
    persistFn: (rec: SessionRecord, name: string) => void,
  ) => void;
  emitCouncilConfigSync: (
    link: ActiveServerLink | null,
    sessionName: string,
    config: AdvisoryCouncilConfig,
  ) => boolean;
  resolveServerId: () => Promise<string>;
  refreshSessionIdentity?: (sessionName: string) => Promise<void | RefreshSessionIdentityResult>;
}

const VALID_SLOT_ID_RE = /^[A-Za-z0-9_-]{1,48}$/;

function defaultGetOpenPairs(sessionName: string): OpenPairRef[] {
  return getTaskPairStore()
    .pairsForSession(sessionName)
    .filter((pair) => (
      !isTerminalTaskPairStatus(pair.state.status)
      && (
        pair.state.brain === sessionName
        || pair.state.executor === sessionName
        || pair.state.auditor === sessionName
      )
    ))
    .map((pair) => ({
      taskId: pair.state.taskId,
      title: pair.state.title ?? null,
      status: pair.state.status,
    }));
}

function queryOpenPairsSafe(
  sessionName: string,
  deps: AdvisoryCouncilProvisionDeps,
): { ok: true; pairs: OpenPairRef[] } | { ok: false; message: string } {
  const getter = deps.getOpenPairs ?? defaultGetOpenPairs;
  try {
    const raw = getter(sessionName);
    return {
      ok: true,
      pairs: raw.filter((p) => !isTerminalTaskPairStatus(p.status as Parameters<typeof isTerminalTaskPairStatus>[0])),
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function truncateChars(value: string, maxChars: number): string {
  const chars = [...value];
  return chars.length <= maxChars ? value : chars.slice(0, maxChars).join('');
}

function allocateAdoptedSlotId(
  existingSlots: readonly AdvisoryCouncilSlotConfig[],
  existingAdvisors: readonly SessionRecord[],
  requested?: string,
): string | null {
  const used = new Set<string>();
  for (const s of existingSlots) used.add(s.slotId);
  for (const adv of existingAdvisors) {
    const meta = getAdvisorMetadataFromSession(adv);
    if (meta?.slotId) used.add(meta.slotId);
  }
  const cleanRequested = requested?.trim();
  if (cleanRequested) {
    if (!VALID_SLOT_ID_RE.test(cleanRequested) || used.has(cleanRequested)) {
      return null;
    }
    return cleanRequested;
  }
  for (let i = 1; i <= 999; i += 1) {
    const candidate = `adopted_${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return null;
}

export function collectCurrentSlots(
  prevConfig: AdvisoryCouncilConfig | null,
  liveAdvisors: readonly SessionRecord[],
): AdvisoryCouncilSlotConfig[] {
  if (prevConfig) {
    const hydrated = prevConfig.slots.map((slot) => {
      const bound = (slot.sessionName ? liveAdvisors.find((a) => a.name === slot.sessionName) : undefined)
        ?? liveAdvisors.find((a) => getAdvisorMetadataFromSession(a)?.slotId === slot.slotId);
      return bound ? { ...slot, sessionName: bound.name } : slot;
    });
    const covered = new Set(hydrated.map((s) => s.sessionName).filter((n): n is string => Boolean(n)));
    for (const adv of liveAdvisors) {
      if (covered.has(adv.name)) continue;
      const meta = getAdvisorMetadataFromSession(adv);
      hydrated.push({
        slotId: meta?.slotId ?? `adopted_${hydrated.length + 1}`,
        roleKey: meta?.roleKey ?? 'advisor',
        roleLabel: meta?.roleLabel ?? adv.label ?? adv.name,
        ...(meta?.stance ? { stance: meta.stance } : {}),
        agentType: adv.agentType,
        ...(adv.requestedModel ? { model: adv.requestedModel } : {}),
        sessionName: adv.name,
        ...(meta?.adopted ? { adopted: true } : {}),
      });
    }
    return hydrated;
  }
  return liveAdvisors.map((adv, idx) => {
    const meta = getAdvisorMetadataFromSession(adv);
    return {
      slotId: meta?.slotId ?? `adopted_${idx + 1}`,
      roleKey: meta?.roleKey ?? `advisor_${idx + 1}`,
      roleLabel: meta?.roleLabel ?? adv.label ?? adv.name,
      ...(meta?.stance ? { stance: meta.stance } : {}),
      agentType: adv.agentType,
      ...(adv.requestedModel ? { model: adv.requestedModel } : {}),
      sessionName: adv.name,
      ...(meta?.adopted ? { adopted: true } : {}),
    };
  });
}

function liveCouncilCount(
  currentSlots: readonly AdvisoryCouncilSlotConfig[],
  liveAdvisors: readonly SessionRecord[],
): number {
  const names = new Set<string>();
  for (const s of currentSlots) {
    if (s.sessionName) names.add(s.sessionName);
  }
  for (const adv of liveAdvisors) {
    names.add(adv.name);
  }
  return Math.max(names.size, currentSlots.length);
}

export function listAdoptableSubSessionsCore(
  callerName: string,
  deps: AdvisoryCouncilProvisionDeps,
  helpers: AdvisoryCouncilAdoptHelpers,
): { ok: true; adoptableSubSessions: AdoptableSubSessionDto[] } | { ok: false; error: AdvisoryCouncilManageResult & { ok: false } } {
  const lookup = deps.getSession ?? getSession;
  const listAll = deps.listSessions ?? (() => listSessions());
  const auth = helpers.validateBrainCaller(callerName, lookup);
  if (!auth.ok) {
    return { ok: false, error: auth.result as AdvisoryCouncilManageResult & { ok: false } };
  }
  const brain = auth.brain;
  const prevConfig = getAdvisoryCouncilConfigFromSession(brain);
  const councilNames = new Set<string>();
  for (const s of prevConfig?.slots ?? []) {
    if (s.sessionName) councilNames.add(s.sessionName);
  }

  const sessions = listAll();
  const adoptable: AdoptableSubSessionDto[] = [];
  for (const s of sessions) {
    if (s.state === 'stopped') continue;
    if (!isSubSessionRecord(s) || s.role === 'brain') continue;
    if (s.parentSession !== brain.name) continue;
    if (s.executionCloneMetadata) continue;
    if (councilNames.has(s.name) || isAdvisoryAdvisorSubSession(s) || getAdvisorMetadataFromSession(s) !== null) {
      continue;
    }
    const openPairsRes = queryOpenPairsSafe(s.name, deps);
    if (!openPairsRes.ok) {
      return {
        ok: false,
        error: {
          ok: false,
          error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
          message: `Failed to verify active tasks for "${s.name}": ${openPairsRes.message}`,
        },
      };
    }
    const openPairs = openPairsRes.pairs;
    const model = resolveEffectiveSessionModel(s) ?? s.requestedModel ?? null;
    adoptable.push({
      sessionName: s.name,
      label: s.label ?? null,
      agentType: s.agentType,
      model: model ?? null,
      state: s.state,
      pinned: isSubSessionPinned(s),
      inOpenPair: openPairs.length > 0,
      ...(openPairs.length > 0 && openPairs[0]?.title ? { openPairTitle: openPairs[0].title } : {}),
    });
  }

  // Sort idle candidates first, then by updated/label for deterministic display.
  adoptable.sort((a, b) => {
    if (a.inOpenPair !== b.inOpenPair) return a.inOpenPair ? 1 : -1;
    const labelA = (a.label ?? a.sessionName).toLowerCase();
    const labelB = (b.label ?? b.sessionName).toLowerCase();
    return labelA.localeCompare(labelB);
  });

  return { ok: true, adoptableSubSessions: adoptable };
}

export async function adoptSubSessionUnlocked(
  callerName: string,
  input: AdoptSubSessionInput,
  deps: AdvisoryCouncilProvisionDeps,
  helpers: AdvisoryCouncilAdoptHelpers,
): Promise<AdvisoryCouncilManageResult> {
  const lookup = deps.getSession ?? getSession;
  const listAll = deps.listSessions ?? (() => listSessions());
  const upsertFn = deps.upsertSession ?? upsertSession;
  const persistFn = deps.persistSession ?? persistSessionRecord;
  const getIdentityFn = deps.getIdentity ?? getLocalSessionIdentityProfileStrict;
  const putIdentityFn = deps.putIdentity ?? putLocalSessionIdentityProfile;
  const getLink = deps.getServerLink ?? (() => getActiveServerLink());
  const resolveServerId = deps.resolveServerId ?? helpers.resolveServerId;
  const orgPred = deps.isOrgBound ?? isSessionOrgBound;
  const now = (deps.now ?? Date.now)();

  const auth = helpers.validateBrainCaller(callerName, lookup);
  if (!auth.ok) return auth.result;
  const brain = auth.brain;

  const targetName = input.subSessionName.trim();
  if (!targetName) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INVALID_SUBSESSION,
      message: 'subSessionName is required',
    };
  }

  const target = lookup(targetName);
  if (!target || target.state === 'stopped') {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INVALID_SUBSESSION,
      message: `Sub-session not found or stopped: ${targetName}`,
    };
  }
  if (!isSubSessionRecord(target) || target.role === 'brain') {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INVALID_SUBSESSION,
      message: `Only sub-sessions can be adopted into Advisory Council: ${targetName}`,
    };
  }
  if (target.executionCloneMetadata) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
      message: 'Execution clones cannot be adopted into Advisory Council',
    };
  }
  if (target.parentSession !== brain.name) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
      message: `Sub-session "${targetName}" does not belong to Brain "${brain.name}"`,
    };
  }

  const allSessions = listAll();
  const prevConfig = getAdvisoryCouncilConfigFromSession(lookup(brain.name) ?? brain);
  const existingAdvisors = helpers.findExistingLiveAdvisorsForBrain(brain.name, allSessions);
  const currentSlots = collectCurrentSlots(prevConfig, existingAdvisors);

  // Reject duplicates whether recorded in target metadata or Brain's config slots.
  const existingMeta = getAdvisorMetadataFromSession(target);
  if (
    isAdvisoryAdvisorSubSession(target)
    || existingMeta !== null
    || currentSlots.some((s) => s.sessionName === target.name)
  ) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.ALREADY_ADVISOR,
      message: `Sub-session "${targetName}" is already a member of Advisory Council`,
    };
  }

  if (liveCouncilCount(currentSlots, existingAdvisors) >= ADVISORY_COUNCIL_MAX_ADVISORS) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.MAX_ADVISORS_REACHED,
      message: `Advisory Council already has the maximum of ${ADVISORY_COUNCIL_MAX_ADVISORS} advisors`,
    };
  }

  const openPairsRes = queryOpenPairsSafe(target.name, deps);
  if (!openPairsRes.ok) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
      message: `Failed to verify active tasks for "${targetName}": ${openPairsRes.message}`,
    };
  }
  const openPairs = openPairsRes.pairs;
  if (openPairs.length > 0) {
    const taskDesc = openPairs[0]?.title
      ? `"${openPairs[0].title}"`
      : openPairs[0]?.taskId ?? 'open task';
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.SUBSESSION_IN_OPEN_PAIR,
      message: `Sub-session "${targetName}" is currently assigned to an active task (${taskDesc}) and cannot join Advisory Council`,
    };
  }

  const slotId = allocateAdoptedSlotId(currentSlots, existingAdvisors, input.slotId);
  if (!slotId) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
      message: input.slotId
        ? `Invalid or duplicate slotId: ${input.slotId}`
        : 'Unable to allocate a unique Advisory Council slotId',
    };
  }

  const roleKey = truncateChars(
    input.roleKey?.trim() || 'custom_advisor',
    ADVISORY_COUNCIL_ROLE_KEY_MAX_CHARS,
  );
  const roleLabel = truncateChars(
    input.roleLabel?.trim() || target.label?.trim() || target.name,
    ADVISORY_COUNCIL_LABEL_MAX_CHARS,
  );
  const stance = input.stance?.trim() || undefined;
  let roleGuidance: string | undefined;
  if (input.roleGuidance !== undefined) {
    const indRes = sanitizeAdvisorIndividualIdentity(input.roleGuidance);
    if (!indRes.ok) {
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
        message: indRes.message,
      };
    }
    roleGuidance = indRes.value;
  }
  const sharedIdentity = prevConfig?.sharedIdentity;
  const hasSharedIdentity = Boolean(sharedIdentity?.trim());
  const link = getLink();

  // Strictly read existing session identity BEFORE pinning so read errors never
  // look like "empty identity" and never leave a sub-session pinned on failure.
  const serverId = await resolveServerId().catch(() => '');
  const scopeKey = sessionIdentitySessionKey(serverId, target.name);
  let existingIdentity: { content: string } | null;
  try {
    existingIdentity = await getIdentityFn(SESSION_IDENTITY_SCOPES.SESSION, scopeKey);
  } catch (err) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
      message: `Failed to read existing session identity for "${targetName}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const previousIdentityContent = existingIdentity?.content ?? null;
  const previousIdentitySnapshot = existingIdentity
    ? {
        content: existingIdentity.content,
        ...(typeof (existingIdentity as { revision?: number }).revision === 'number'
          ? { revision: (existingIdentity as { revision?: number }).revision }
          : {}),
        ...(typeof (existingIdentity as { contentHash?: string }).contentHash === 'string'
          ? { contentHash: (existingIdentity as { contentHash?: string }).contentHash }
          : {}),
      }
    : null;
  const hasExistingIdentity = Boolean(previousIdentityContent?.trim());
  const composed = (roleGuidance || !hasExistingIdentity)
    ? composeAdvisorSessionIdentityDetailed({
        sharedIdentity,
        individualIdentity: buildAdvisorRoleIdentity({
          roleLabel,
          roleKey,
          stance,
          roleGuidance,
          parentBrainSession: brain.name,
          templateId: prevConfig?.templateId ?? null,
        }),
      })
    : (hasSharedIdentity
        ? composeAdvisorSessionIdentityDetailed({
            sharedIdentity,
            existingContent: previousIdentityContent,
            // Treat first-time adopted identity as raw unmanaged text so paired markers
            // pasted inside user text are escaped reversibly rather than deleted.
            existingIsManaged: false,
          })
        : { content: previousIdentityContent ?? '', escapedExisting: false });
  const nextIdentityContent = composed.content;
  const needsIdentityWrite = Boolean(nextIdentityContent) && nextIdentityContent !== (previousIdentityContent ?? null);

  // Re-check live target state and open pairs synchronously AFTER the last await and
  // immediately BEFORE `setSubSessionPinOnDaemon` so no Task Pair can claim the
  // sub-session during the async identity/serverId reads (zero TOCTOU window).
  const latestTarget = lookup(target.name);
  if (!latestTarget || latestTarget.state === 'stopped') {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INVALID_SUBSESSION,
      message: `Sub-session not found or stopped: ${targetName}`,
    };
  }
  if (!isSubSessionRecord(latestTarget) || latestTarget.role === 'brain' || latestTarget.parentSession !== brain.name) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
      message: `Sub-session "${targetName}" is no longer eligible for Brain "${brain.name}"`,
    };
  }
  const latestOpenPairsRes = queryOpenPairsSafe(latestTarget.name, deps);
  if (!latestOpenPairsRes.ok) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
      message: `Failed to verify active tasks for "${targetName}": ${latestOpenPairsRes.message}`,
    };
  }
  if (latestOpenPairsRes.pairs.length > 0) {
    const taskDesc = latestOpenPairsRes.pairs[0]?.title
      ? `"${latestOpenPairsRes.pairs[0].title}"`
      : latestOpenPairsRes.pairs[0]?.taskId ?? 'open task';
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.SUBSESSION_IN_OPEN_PAIR,
      message: `Sub-session "${targetName}" is currently assigned to an active task (${taskDesc}) and cannot join Advisory Council`,
    };
  }
  const effectiveWasPinned = isSubSessionPinned(latestTarget);

  const rollbackPin = async (): Promise<void> => {
    if (effectiveWasPinned) return;
    await setSubSessionPinOnDaemon(
      {
        callerName: brain.name,
        target: target.name,
        pinned: false,
      },
      {
        getSession: (name) => lookup(name) ?? undefined,
        listSessions: listAll,
        upsertSession: upsertFn,
        persistSession: (rec, name) => persistFn(rec, name),
        serverLink: link,
        now: () => now,
        getActivePairs: () => [],
      },
    ).catch(() => undefined);
  };

  // Auto-pin via the shared pin helper so PostgreSQL `pinned` receives atomic `subsession.pin_sync`.
  const pinRes = await setSubSessionPinOnDaemon(
    {
      callerName: brain.name,
      target: target.name,
      pinned: true,
    },
    {
      getSession: (name) => lookup(name) ?? undefined,
      listSessions: listAll,
      upsertSession: upsertFn,
      persistSession: (rec, name) => persistFn(rec, name),
      serverLink: link,
      now: () => now,
      getActivePairs: () => [],
    },
  );
  if (!pinRes.ok) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
      message: pinRes.message ?? 'Failed to pin sub-session for Advisory Council',
    };
  }

  const pinnedTarget = lookup(target.name) ?? {
    ...target,
    transportConfig: patchTransportConfigAdvisor(target.transportConfig, null, { pin: true }),
  };

  const refreshFn = deps.refreshSessionIdentity ?? helpers.refreshSessionIdentity;
  let writtenIdentityCas: ReturnType<typeof buildCasExpected>;
  if (needsIdentityWrite) {
    const cas = buildCasExpected(previousIdentitySnapshot);
    try {
      const writeRes = await putIdentityFn({
        scope: SESSION_IDENTITY_SCOPES.SESSION,
        scopeKey,
        content: nextIdentityContent,
        source: 'mcp',
        ...(cas ?? {}),
      }) as { revision?: number; contentHash?: string } | undefined;
      writtenIdentityCas = writeRes && (typeof writeRes.revision === 'number' || typeof writeRes.contentHash === 'string')
        ? buildCasExpected({
            content: nextIdentityContent,
            ...(typeof writeRes.revision === 'number' ? { revision: writeRes.revision } : {}),
            ...(typeof writeRes.contentHash === 'string' ? { contentHash: writeRes.contentHash } : {}),
          })
        : undefined;
    } catch (err) {
      await rollbackPin();
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
        message: `Failed to write advisor identity for "${targetName}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const advisorMeta = {
    slotId,
    roleKey,
    roleLabel,
    templateId: prevConfig?.templateId ?? null,
    ...(stance ? { stance } : {}),
    parentBrainSession: brain.name,
    adopted: true,
    hasManagedSharedBlock: hasSharedIdentity,
    hasManagedIndividualBlock: Boolean(roleGuidance || !hasExistingIdentity),
    ...(composed.escapedExisting ? { sharedMarkersEscaped: true } : {}),
  };
  const updatedTarget: SessionRecord = {
    ...pinnedTarget,
    transportConfig: patchTransportConfigAdvisor(pinnedTarget.transportConfig, advisorMeta, { pin: true }),
    updatedAt: now,
  };
  try {
    helpers.saveSessionLocalAndSync(updatedTarget, upsertFn, persistFn);
  } catch (err) {
    await rollbackPin();
    if (needsIdentityWrite && previousIdentityContent !== null) {
      await putIdentityFn({
        scope: SESSION_IDENTITY_SCOPES.SESSION,
        scopeKey,
        content: previousIdentityContent,
        source: 'mcp',
        ...(writtenIdentityCas ?? {}),
      }).catch(() => undefined);
    }
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
      message: `Failed to persist adopted advisor "${targetName}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let refreshError: string | undefined;
  if (refreshFn) {
    const rawRes = await refreshFn(target.name).catch((err) => ({
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    }));
    const refreshRes = normalizeRefreshResult(rawRes);
    if (!refreshRes.ok) {
      refreshError = refreshRes.message ?? `Runtime identity sync failed for "${target.name}"`;
    }
  }

  const model = resolveEffectiveSessionModel(target) ?? target.requestedModel ?? undefined;
  const newSlot: AdvisoryCouncilSlotConfig = {
    slotId,
    roleKey,
    roleLabel,
    ...(stance ? { stance } : {}),
    ...(roleGuidance ? { roleGuidance } : {}),
    agentType: target.agentType,
    ...(model ? { model } : {}),
    ...(target.effort ? { effort: target.effort } : {}),
    sessionName: target.name,
    adopted: true,
  };
  const nextSlots = [...currentSlots, newSlot];
  const driftMode = prevConfig?.driftWatchdogMode ?? ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE;
  const updatedAt = Math.max(now, (prevConfig?.updatedAt ?? 0) + 1);
  const nextConfig: AdvisoryCouncilConfig = {
    templateId: prevConfig?.templateId ?? null,
    slots: nextSlots,
    ...(prevConfig?.sharedIdentity ? { sharedIdentity: prevConfig.sharedIdentity } : {}),
    defaultVisibility: prevConfig?.defaultVisibility ?? ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
    timeoutSec: prevConfig?.timeoutSec ?? ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
    driftWatchdogMode: driftMode,
    effectiveDriftWatchdog: resolveDriftWatchdogEffectiveState({
      mode: driftMode,
      isOrgBound: orgPred(brain.name, brain),
      advisorCount: nextSlots.filter((s) => Boolean(s.sessionName)).length,
    }),
    updatedAt,
  };
  const freshBrain = lookup(brain.name) ?? brain;
  const updatedBrain: SessionRecord = {
    ...freshBrain,
    transportConfig: patchTransportConfigAdvisoryCouncil(freshBrain.transportConfig, nextConfig),
    updatedAt,
  };
  helpers.saveSessionLocalAndSync(updatedBrain, upsertFn, persistFn);
  if (!deps.suppressConfigSync) {
    helpers.emitCouncilConfigSync(link, freshBrain.name, nextConfig);
  }
  const hostWarning = await refreshHostBrainWithWarning(refreshFn, freshBrain.name);
  if (hostWarning) {
    refreshError = refreshError ? `${refreshError}; ${hostWarning}` : hostWarning;
  }
  const slotIdentities = await readSlotIdentitySnapshots(
    nextSlots,
    serverId,
    deps,
    Boolean(prevConfig?.sharedIdentity),
  );
  if (refreshError) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
      message: `Adopted advisor, but runtime refresh failed: ${refreshError}`,
      config: nextConfig,
      slotIdentities,
    };
  }

  return {
    ok: true,
    config: nextConfig,
    slotIdentities,
    createdSlots: [slotId],
    adoptedSessionName: target.name,
    rosterSynced: true,
  };
}

/**
 * Safely detach an adopted advisor sub-session without stopping or deleting it:
 * unpins via `setSubSessionPinOnDaemon` (sending atomic `subsession.pin_sync`)
 * and removes `transportConfig.advisor`.
 */
export async function detachAdoptedAdvisorRecordUnlocked(
  target: SessionRecord,
  brain: SessionRecord,
  deps: AdvisoryCouncilProvisionDeps,
  helpers: Pick<AdvisoryCouncilAdoptHelpers, 'saveSessionLocalAndSync' | 'resolveServerId' | 'refreshSessionIdentity'>,
): Promise<{ ok: true } | { ok: false; error: typeof ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN | typeof ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR; message: string }> {
  const lookup = deps.getSession ?? getSession;
  const listAll = deps.listSessions ?? (() => listSessions());
  const upsertFn = deps.upsertSession ?? upsertSession;
  const persistFn = deps.persistSession ?? persistSessionRecord;
  const getIdentityFn = deps.getIdentity ?? getLocalSessionIdentityProfileStrict;
  const putIdentityFn = deps.putIdentity ?? putLocalSessionIdentityProfile;
  const removeIdentityFn = deps.removeIdentity ?? ((scope, scopeKey) => removeLocalSessionIdentityProfile(scope, scopeKey));
  const resolveServerId = deps.resolveServerId ?? helpers.resolveServerId;
  const refreshFn = deps.refreshSessionIdentity ?? helpers.refreshSessionIdentity;
  const link = (deps.getServerLink ?? (() => getActiveServerLink()))();
  const now = (deps.now ?? Date.now)();

  if (isSubSessionRecord(target) && target.parentSession !== brain.name) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
      message: `Sub-session "${target.name}" does not belong to Brain "${brain.name}"`,
    };
  }

  // Strictly read the advisor's session identity and strip ONLY the leading Council Shared
  // Identity marked block BEFORE unpinning — EVEN when the target session is already stopped —
  // so detached sessions never retain stale council-wide rules in persistent storage.
  const serverId = await resolveServerId().catch(() => '');
  const scopeKey = sessionIdentitySessionKey(serverId, target.name);
  const prevMeta = getAdvisorMetadataFromSession(target);
  let previousIdentityContent: string | null = null;
  let previousIdentityCas: ReturnType<typeof buildCasExpected>;
  let writtenIdentityCas: ReturnType<typeof buildCasExpected>;
  let strippedIdentityContent: string | null = null;
  let shouldRestoreIdentity = false;
  if (isSubSessionRecord(target) && target.role !== 'brain') {
    let existingIdentity: { content: string; revision?: number; contentHash?: string } | null;
    try {
      existingIdentity = await getIdentityFn(SESSION_IDENTITY_SCOPES.SESSION, scopeKey);
    } catch (err) {
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
        message: `Failed to read advisor identity before detach for "${target.name}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (existingIdentity?.content) {
      const hasManagedShared = isAdvisorManagedSharedBlock(
        prevMeta,
        existingIdentity.content,
        Boolean(getAdvisoryCouncilConfigFromSession(lookup(brain.name) ?? brain)?.sharedIdentity),
      );
      if (hasManagedShared) {
        const stripped = stripCouncilSharedIdentityBlock(existingIdentity.content, {
          isManaged: true,
          unescapeBody: prevMeta?.sharedMarkersEscaped === true,
        });
        if (stripped !== existingIdentity.content) {
          previousIdentityContent = existingIdentity.content;
          previousIdentityCas = buildCasExpected(existingIdentity);
          strippedIdentityContent = stripped;
          shouldRestoreIdentity = true;
        }
      }
    }
  }

  if (shouldRestoreIdentity) {
    try {
      if (strippedIdentityContent) {
        const writeRes = await putIdentityFn({
          scope: SESSION_IDENTITY_SCOPES.SESSION,
          scopeKey,
          content: strippedIdentityContent,
          source: 'mcp',
          ...(previousIdentityCas ?? {}),
        }) as { revision?: number; contentHash?: string } | undefined;
        writtenIdentityCas = writeRes && (typeof writeRes.revision === 'number' || typeof writeRes.contentHash === 'string')
          ? buildCasExpected({
              content: strippedIdentityContent,
              ...(typeof writeRes.revision === 'number' ? { revision: writeRes.revision } : {}),
              ...(typeof writeRes.contentHash === 'string' ? { contentHash: writeRes.contentHash } : {}),
            })
          : undefined;
      } else {
        await removeIdentityFn(SESSION_IDENTITY_SCOPES.SESSION, scopeKey, previousIdentityCas);
        writtenIdentityCas = { expectedRevision: null, expectedContentHash: null };
      }
    } catch (err) {
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
        message: `Failed to strip shared council identity for "${target.name}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (target.state !== 'stopped' && isSubSessionRecord(target) && target.role !== 'brain') {
    const unpinRes = await setSubSessionPinOnDaemon(
      {
        callerName: brain.name,
        target: target.name,
        pinned: false,
      },
      {
        getSession: (name) => lookup(name) ?? undefined,
        listSessions: listAll,
        upsertSession: upsertFn,
        persistSession: (rec, name) => persistFn(rec, name),
        serverLink: link,
        now: () => now,
        getActivePairs: (name) => {
          const res = queryOpenPairsSafe(name, deps);
          return res.ok
            ? res.pairs.map<SubSessionPinActivePair>((p) => ({
                taskId: p.taskId,
                role: 'executor',
                status: p.status,
              }))
            : [];
        },
      },
    );
    if (!unpinRes.ok) {
      if (shouldRestoreIdentity && previousIdentityContent !== null) {
        await putIdentityFn({
          scope: SESSION_IDENTITY_SCOPES.SESSION,
          scopeKey,
          content: previousIdentityContent,
          source: 'mcp',
          ...(writtenIdentityCas ?? {}),
        }).catch(() => undefined);
      }
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
        message: unpinRes.message ?? 'Failed to unpin detached advisor sub-session',
      };
    }

    if (shouldRestoreIdentity && refreshFn) {
      const rawRefresh = await refreshFn(target.name).catch((err) => ({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      }));
      const refreshRes = normalizeRefreshResult(rawRefresh);
      if (!refreshRes.ok) {
        // Restore previous identity and pin so detach stays atomic and retryable.
        if (previousIdentityContent !== null) {
          await putIdentityFn({
            scope: SESSION_IDENTITY_SCOPES.SESSION,
            scopeKey,
            content: previousIdentityContent,
            source: 'mcp',
            ...(writtenIdentityCas ?? {}),
          }).catch(() => undefined);
        }
        await setSubSessionPinOnDaemon(
          {
            callerName: brain.name,
            target: target.name,
            pinned: true,
          },
          {
            getSession: (name) => lookup(name) ?? undefined,
            listSessions: listAll,
            upsertSession: upsertFn,
            persistSession: (rec, name) => persistFn(rec, name),
            serverLink: link,
            now: () => now,
            getActivePairs: () => [],
          },
        ).catch(() => undefined);
        return {
          ok: false,
          error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
          message: `Failed to refresh detached advisor identity for "${target.name}": ${refreshRes.message ?? 'runtime refresh failed'}`,
        };
      }
    }

    const unpinnedTarget = lookup(target.name) ?? target;
    const nextTc = patchTransportConfigAdvisor(unpinnedTarget.transportConfig, null, { pin: false });
    const updatedTarget: SessionRecord = {
      ...unpinnedTarget,
      ...(nextTc !== undefined ? { transportConfig: nextTc } : {}),
      updatedAt: now,
    };
    if (nextTc === undefined) {
      delete updatedTarget.transportConfig;
    }
    helpers.saveSessionLocalAndSync(updatedTarget, upsertFn, persistFn);
  } else if (getAdvisorMetadataFromSession(target) !== null) {
    const nextTc = patchTransportConfigAdvisor(target.transportConfig, null, { pin: false });
    const updatedTarget: SessionRecord = {
      ...target,
      ...(nextTc !== undefined ? { transportConfig: nextTc } : {}),
      updatedAt: now,
    };
    if (nextTc === undefined) {
      delete updatedTarget.transportConfig;
    }
    helpers.saveSessionLocalAndSync(updatedTarget, upsertFn, persistFn);
  }
  return { ok: true };
}

export async function detachSlotUnlocked(
  callerName: string,
  input: DetachCouncilSlotInput,
  deps: AdvisoryCouncilProvisionDeps,
  helpers: AdvisoryCouncilAdoptHelpers,
): Promise<AdvisoryCouncilManageResult> {
  const lookup = deps.getSession ?? getSession;
  const listAll = deps.listSessions ?? (() => listSessions());
  const upsertFn = deps.upsertSession ?? upsertSession;
  const persistFn = deps.persistSession ?? persistSessionRecord;
  const getLink = deps.getServerLink ?? (() => getActiveServerLink());
  const orgPred = deps.isOrgBound ?? isSessionOrgBound;
  const now = (deps.now ?? Date.now)();

  const auth = helpers.validateBrainCaller(callerName, lookup);
  if (!auth.ok) return auth.result;
  const brain = auth.brain;

  const cleanSlotId = input.slotId?.trim() ?? '';
  const cleanSessionName = input.subSessionName?.trim() ?? '';
  if (!cleanSlotId && !cleanSessionName) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
      message: 'slotId or subSessionName is required for detach_slot',
    };
  }

  const allSessions = listAll();
  const prevConfig = getAdvisoryCouncilConfigFromSession(lookup(brain.name) ?? brain);
  const existingAdvisors = helpers.findExistingLiveAdvisorsForBrain(brain.name, allSessions);
  const currentSlots = collectCurrentSlots(prevConfig, existingAdvisors);

  const matchIdx = currentSlots.findIndex((s) => (
    (cleanSlotId && s.slotId === cleanSlotId)
    || (cleanSessionName && s.sessionName === cleanSessionName)
  ));

  let matchedSlot: AdvisoryCouncilSlotConfig | undefined;
  let targetName: string | null = null;
  if (matchIdx >= 0) {
    matchedSlot = currentSlots[matchIdx]!;
    targetName = matchedSlot.sessionName ?? (cleanSessionName || null);
  } else {
    const liveMatch = existingAdvisors.find((adv) => {
      const meta = getAdvisorMetadataFromSession(adv);
      return (cleanSlotId && meta?.slotId === cleanSlotId)
        || (cleanSessionName && adv.name === cleanSessionName);
    });
    if (!liveMatch) {
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.NOT_FOUND,
        message: `Advisor slot not found: ${cleanSlotId || cleanSessionName}`,
      };
    }
    targetName = liveMatch.name;
  }

  const target = targetName ? lookup(targetName) : undefined;
  const link = getLink();

  if (target) {
    const detachRes = await detachAdoptedAdvisorRecordUnlocked(target, brain, deps, helpers);
    if (!detachRes.ok) {
      return {
        ok: false,
        error: detachRes.error,
        message: detachRes.message,
      };
    }
  }

  const removedSlotId = matchedSlot?.slotId ?? cleanSlotId ?? targetName ?? '';
  const nextSlots = matchIdx >= 0
    ? currentSlots.filter((_, idx) => idx !== matchIdx)
    : currentSlots.filter((s) => s.sessionName !== targetName);
  const driftMode = prevConfig?.driftWatchdogMode ?? ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE;
  const updatedAt = Math.max(now, (prevConfig?.updatedAt ?? 0) + 1);
  const nextConfig: AdvisoryCouncilConfig = {
    templateId: nextSlots.length > 0 ? (prevConfig?.templateId ?? null) : null,
    slots: nextSlots,
    ...(prevConfig?.sharedIdentity ? { sharedIdentity: prevConfig.sharedIdentity } : {}),
    defaultVisibility: prevConfig?.defaultVisibility ?? ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
    timeoutSec: prevConfig?.timeoutSec ?? ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
    driftWatchdogMode: driftMode,
    effectiveDriftWatchdog: resolveDriftWatchdogEffectiveState({
      mode: driftMode,
      isOrgBound: orgPred(brain.name, brain),
      advisorCount: nextSlots.filter((s) => Boolean(s.sessionName)).length,
    }),
    updatedAt,
  };
  const freshBrain = lookup(brain.name) ?? brain;
  const updatedBrain: SessionRecord = {
    ...freshBrain,
    transportConfig: patchTransportConfigAdvisoryCouncil(freshBrain.transportConfig, nextConfig),
    updatedAt,
  };
  helpers.saveSessionLocalAndSync(updatedBrain, upsertFn, persistFn);
  if (!deps.suppressConfigSync) {
    helpers.emitCouncilConfigSync(link, freshBrain.name, nextConfig);
  }
  const hostWarning = await refreshHostBrainWithWarning(
    deps.refreshSessionIdentity ?? helpers.refreshSessionIdentity,
    freshBrain.name,
  );
  const refreshWarnings = hostWarning ? [hostWarning] : [];

  return {
    ok: true,
    config: nextConfig,
    removedSlots: removedSlotId ? [removedSlotId] : [],
    ...(targetName ? { detachedSessionName: targetName } : {}),
    rosterSynced: true,
    ...(refreshWarnings.length > 0 ? { refreshWarnings } : {}),
  };
}

/**
 * Unbind any council slot on `parentBrainName` still pointing at
 * `removedSessionName`. Called inside the parent Brain's council lock after
 * authoritative sub-session removal so concurrent replacements are untouched.
 */
export async function unbindRemovedAdvisorSessionUnlocked(
  parentBrainName: string,
  removedSessionName: string,
  deps: AdvisoryCouncilProvisionDeps,
  helpers: AdvisoryCouncilAdoptHelpers,
): Promise<AdvisoryCouncilManageResult | null> {
  const cleanSession = removedSessionName.trim();
  const cleanBrain = parentBrainName.trim();
  if (!cleanSession || !cleanBrain) return null;
  const lookup = deps.getSession ?? getSession;
  const brain = lookup(cleanBrain);
  if (!brain) return null;
  const cfg = getAdvisoryCouncilConfigFromSession(brain);
  if (!cfg || !cfg.slots.some((s) => s.sessionName?.trim() === cleanSession)) {
    return null;
  }
  let lastResult: AdvisoryCouncilManageResult | null = null;
  while (true) {
    const latest = lookup(cleanBrain);
    const latestCfg = latest ? getAdvisoryCouncilConfigFromSession(latest) : null;
    if (!latestCfg || !latestCfg.slots.some((s) => s.sessionName?.trim() === cleanSession)) {
      break;
    }
    const res = await detachSlotUnlocked(cleanBrain, { subSessionName: cleanSession }, deps, helpers);
    lastResult = res;
    if (!res.ok) break;
  }
  return lastResult;
}
