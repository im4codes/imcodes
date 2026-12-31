/**
 * Two-layer identity update handler for Advisory Council.
 * Extracted from `advisory-council-provision.ts` to keep modules concise.
 *
 * Updates Council Shared Identity and/or a single advisor's Individual Identity
 * in place without stopping, recreating, or restarting any live advisor session.
 */

import {
  ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
  ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE,
  buildAdvisorRoleIdentity,
  composeAdvisorSessionIdentity,
  getAdvisorMetadataFromSession,
  getAdvisoryCouncilConfigFromSession,
  patchTransportConfigAdvisoryCouncil,
  resolveDriftWatchdogEffectiveState,
  sanitizeAdvisorIndividualIdentity,
  sanitizeCouncilSharedIdentity,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
} from '../../shared/advisory-council.js';
import {
  SESSION_IDENTITY_SCOPES,
  renderSessionIdentityProfiles,
  sessionIdentityProjectKey,
  sessionIdentitySessionKey,
} from '../../shared/session-identity.js';
import { applyEffectiveSessionIdentity, persistSessionRecord } from '../agent/session-manager.js';
import { getSession, listSessions, upsertSession, type SessionRecord } from '../store/session-store.js';
import { getActiveServerLink, type ActiveServerLink } from './active-server-link.js';
import { isSessionOrgBound } from './advisory-council-drift-watchdog.js';
import {
  getLocalSessionIdentityProfileStrict,
  putLocalSessionIdentityProfile,
  removeLocalSessionIdentityProfile,
} from './session-identity-local-store.js';
import { getEffectiveSessionIdentityProfiles } from './session-identity-mcp-client.js';
import type {
  AdvisoryCouncilManageResult,
  AdvisoryCouncilProvisionDeps,
} from './advisory-council-provision.js';

export interface AdvisoryCouncilIdentityHelpers {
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
}

export async function defaultRefreshSessionIdentity(sessionName: string): Promise<void> {
  const session = getSession(sessionName);
  if (!session || session.state === 'stopped') return;
  const effective = await getEffectiveSessionIdentityProfiles({
    projectKey: sessionIdentityProjectKey({
      contextNamespace: session.contextNamespace,
      project: session.projectName,
    }),
    sessionName: session.name,
  });
  if (effective.status !== 'ok') return;
  const prompt = renderSessionIdentityProfiles(effective.profiles);
  applyEffectiveSessionIdentity(session.name, prompt, { refresh: true });
}

export async function updateAdvisoryCouncilIdentitiesUnlocked(
  callerName: string,
  input: {
    sharedIdentity?: string;
    slotId?: string;
    roleGuidance?: string;
  },
  deps: AdvisoryCouncilProvisionDeps,
  helpers: AdvisoryCouncilIdentityHelpers,
): Promise<AdvisoryCouncilManageResult> {
  const lookup = deps.getSession ?? getSession;
  const listAll = deps.listSessions ?? (() => listSessions());
  const upsertFn = deps.upsertSession ?? upsertSession;
  const persistFn = deps.persistSession ?? persistSessionRecord;
  const getIdentityFn = deps.getIdentity ?? getLocalSessionIdentityProfileStrict;
  const putIdentityFn = deps.putIdentity ?? putLocalSessionIdentityProfile;
  const removeIdentityFn = deps.removeIdentity ?? ((scope, scopeKey) => removeLocalSessionIdentityProfile(scope, scopeKey));
  const refreshFn = deps.refreshSessionIdentity ?? defaultRefreshSessionIdentity;
  const getLink = deps.getServerLink ?? (() => getActiveServerLink());
  const resolveServerId = deps.resolveServerId ?? helpers.resolveServerId;
  const orgPred = deps.isOrgBound ?? isSessionOrgBound;
  const now = (deps.now ?? Date.now)();

  const auth = helpers.validateBrainCaller(callerName, lookup);
  if (!auth.ok) return auth.result;
  const brain = auth.brain;
  const prevConfig = getAdvisoryCouncilConfigFromSession(lookup(brain.name) ?? brain);

  const hasShared = input.sharedIdentity !== undefined;
  const cleanSlotId = input.slotId?.trim() ?? '';
  const hasSlot = Boolean(cleanSlotId);
  if (!hasShared && !hasSlot) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
      message: 'sharedIdentity or slotId is required for update_identities',
    };
  }
  if (hasSlot && input.roleGuidance === undefined) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
      message: 'roleGuidance is required when slotId is provided',
    };
  }

  let nextSharedIdentity: string | undefined = prevConfig?.sharedIdentity;
  if (hasShared) {
    const sharedRes = sanitizeCouncilSharedIdentity(input.sharedIdentity);
    if (!sharedRes.ok) {
      return { ok: false, error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: sharedRes.message };
    }
    nextSharedIdentity = sharedRes.value;
  }

  let nextIndividualGuidance: string | undefined;
  if (hasSlot) {
    const indRes = sanitizeAdvisorIndividualIdentity(input.roleGuidance);
    if (!indRes.ok) {
      return { ok: false, error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: indRes.message };
    }
    nextIndividualGuidance = indRes.value;
  }

  const liveAdvisors = helpers.findExistingLiveAdvisorsForBrain(brain.name, listAll());
  const baseSlots: AdvisoryCouncilSlotConfig[] = (prevConfig?.slots ?? []).map((slot) => {
    const bound = (slot.sessionName ? liveAdvisors.find((a) => a.name === slot.sessionName) : undefined)
      ?? liveAdvisors.find((a) => getAdvisorMetadataFromSession(a)?.slotId === slot.slotId);
    return bound ? { ...slot, sessionName: bound.name } : { ...slot };
  });

  if (hasSlot && !baseSlots.some((s) => s.slotId === cleanSlotId)) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.NOT_FOUND,
      message: `Advisor slot not found: ${cleanSlotId}`,
    };
  }

  const nextSlots = baseSlots.map((slot) => {
    if (!hasSlot || slot.slotId !== cleanSlotId) return slot;
    const { roleGuidance: _prev, ...rest } = slot;
    return nextIndividualGuidance ? { ...rest, roleGuidance: nextIndividualGuidance } : rest;
  });

  const serverId = await resolveServerId().catch(() => '');
  const link = getLink();

  // Read every affected live advisor's current identity strictly BEFORE mutating anything.
  const targets = nextSlots.filter((slot) => Boolean(slot.sessionName) && (hasShared || slot.slotId === cleanSlotId));
  const plannedWrites: Array<{
    sessionName: string;
    scopeKey: string;
    previousContent: string | null;
    nextContent: string;
  }> = [];
  for (const slot of targets) {
    const sessionName = slot.sessionName!;
    const live = liveAdvisors.find((a) => a.name === sessionName);
    if (!live) continue;
    const scopeKey = sessionIdentitySessionKey(serverId, sessionName);
    let existing: { content: string } | null;
    try {
      existing = await getIdentityFn(SESSION_IDENTITY_SCOPES.SESSION, scopeKey);
    } catch (err) {
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
        message: `Failed to read identity for advisor "${slot.slotId}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const previousContent = existing?.content ?? null;
    const isTargetSlot = hasSlot && slot.slotId === cleanSlotId;
    const isAdopted = slot.adopted === true || getAdvisorMetadataFromSession(live)?.adopted === true;
    // Updating sharedIdentity alone always preserves every advisor's existing individual
    // identity verbatim. Editing a slot's individual guidance rebuilds only that slot's
    // role identity (or restores custom text when cleared on an adopted slot).
    const nextContent = isTargetSlot && (!isAdopted || nextIndividualGuidance !== undefined)
      ? composeAdvisorSessionIdentity({
          sharedIdentity: nextSharedIdentity,
          individualIdentity: buildAdvisorRoleIdentity({
            roleLabel: slot.roleLabel,
            roleKey: slot.roleKey,
            stance: slot.stance,
            roleGuidance: nextIndividualGuidance,
            parentBrainSession: brain.name,
            templateId: prevConfig?.templateId ?? null,
          }),
        })
      : composeAdvisorSessionIdentity({
          sharedIdentity: nextSharedIdentity,
          existingContent: previousContent ?? '',
        });
    if (nextContent !== (previousContent ?? '')) {
      plannedWrites.push({ sessionName, scopeKey, previousContent, nextContent });
    }
  }

  const appliedWrites: typeof plannedWrites = [];
  for (const write of plannedWrites) {
    try {
      if (write.nextContent) {
        await putIdentityFn({
          scope: SESSION_IDENTITY_SCOPES.SESSION,
          scopeKey: write.scopeKey,
          content: write.nextContent,
          source: 'mcp',
        });
      } else {
        await removeIdentityFn(SESSION_IDENTITY_SCOPES.SESSION, write.scopeKey);
      }
      appliedWrites.push(write);
    } catch (err) {
      for (const prev of appliedWrites.reverse()) {
        if (prev.previousContent !== null) {
          await putIdentityFn({
            scope: SESSION_IDENTITY_SCOPES.SESSION,
            scopeKey: prev.scopeKey,
            content: prev.previousContent,
            source: 'mcp',
          }).catch(() => undefined);
        } else {
          await removeIdentityFn(SESSION_IDENTITY_SCOPES.SESSION, prev.scopeKey).catch(() => undefined);
        }
      }
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
        message: `Failed to update identity for "${write.sessionName}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  for (const write of appliedWrites) {
    await refreshFn(write.sessionName).catch(() => undefined);
  }

  const driftMode = prevConfig?.driftWatchdogMode ?? ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE;
  const updatedAt = Math.max(now, (prevConfig?.updatedAt ?? 0) + 1);
  const nextConfig: AdvisoryCouncilConfig = {
    templateId: prevConfig?.templateId ?? null,
    slots: nextSlots,
    ...(nextSharedIdentity ? { sharedIdentity: nextSharedIdentity } : {}),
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

  return {
    ok: true,
    config: nextConfig,
    rosterSynced: true,
  };
}
