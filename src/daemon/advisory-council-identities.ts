/**
 * Two-layer identity update & runtime refresh module for Advisory Council.
 *
 * - Uses CAS (`expectedRevision` / `expectedContentHash`) on every write, delete,
 *   and rollback so concurrent user edits to individual session identities are
 *   never overwritten or lost.
 * - Uses `syncSessionIdentity` for full upper-layer resolution and reports refresh
 *   failures honestly (never silently returning ok=true).
 * - Merges all live advisors owned by the Brain via `collectCurrentSlots` so
 *   missing roster entries are healed automatically on retry.
 */

import { resolveEffectiveSessionModel } from '../../shared/session-model.js';
import {
  ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
  ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS,
  ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE,
  buildAdvisorRoleIdentity,
  composeAdvisorSessionIdentityDetailed,
  extractAdvisorIndividualIdentity,
  getAdvisorMetadataFromSession,
  getAdvisoryCouncilConfigFromSession,
  hasManagedAdvisorIndividualBlock,
  hasManagedCouncilSharedIdentityBlock,
  patchTransportConfigAdvisor,
  patchTransportConfigAdvisoryCouncil,
  resolveDriftWatchdogEffectiveState,
  sanitizeAdvisorIndividualIdentity,
  sanitizeCouncilSharedIdentity,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
  type AdvisoryCouncilSlotIdentitySnapshot,
} from '../../shared/advisory-council.js';
import {
  SESSION_IDENTITY_SCOPES,
  sessionIdentitySessionKey,
} from '../../shared/session-identity.js';
import { persistSessionRecord } from '../agent/session-manager.js';
import { getSession, listSessions, upsertSession, type SessionRecord } from '../store/session-store.js';
import { getActiveServerLink, type ActiveServerLink } from './active-server-link.js';
import { collectCurrentSlots } from './advisory-council-adopt.js';
import { isSessionOrgBound } from './advisory-council-drift-watchdog.js';
import {
  SessionIdentityRevisionConflictError,
  getLocalSessionIdentityProfileStrict,
  putLocalSessionIdentityProfile,
  removeLocalSessionIdentityProfile,
  type LocalIdentityDeleteExpected,
} from './session-identity-local-store.js';
import { syncSessionIdentity } from './session-identity-sync.js';
import type {
  AdvisoryCouncilManageResult,
  AdvisoryCouncilProvisionDeps,
} from './advisory-council-provision.js';

export interface IdentityProfileSnapshot {
  content: string;
  revision?: number;
  contentHash?: string;
}

export interface RefreshSessionIdentityResult {
  ok: boolean;
  message?: string;
}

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

export async function defaultRefreshSessionIdentity(
  sessionName: string,
): Promise<RefreshSessionIdentityResult> {
  try {
    const res = await syncSessionIdentity(sessionName);
    if (res.status !== 'ok') {
      return { ok: false, message: res.message ?? `Runtime identity sync failed for "${sessionName}"` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

export function normalizeRefreshResult(
  raw: void | RefreshSessionIdentityResult,
): RefreshSessionIdentityResult {
  if (raw && typeof raw === 'object' && typeof raw.ok === 'boolean') {
    return raw;
  }
  return { ok: true };
}

/**
 * Refresh the host Brain's runtime identity and return a formatted warning
 * string on failure (never throwing), so callers can report refresh warnings
 * without rolling back already-persisted council configuration.
 */
export async function refreshHostBrainWithWarning(
  refreshFn: ((sessionName: string) => Promise<void | RefreshSessionIdentityResult>) | undefined,
  brainSessionName: string,
): Promise<string | null> {
  if (!refreshFn) return null;
  const raw = await refreshFn(brainSessionName).catch((err) => ({
    ok: false,
    message: err instanceof Error ? err.message : String(err),
  }));
  const res = normalizeRefreshResult(raw);
  if (res.ok) return null;
  return `${brainSessionName}: ${res.message ?? 'runtime refresh failed'}`;
}

export function isIdentityConflictError(err: unknown): boolean {
  return err instanceof SessionIdentityRevisionConflictError
    || (err instanceof Error && err.name === 'SessionIdentityRevisionConflictError');
}

export function buildCasExpected(
  snapshot: IdentityProfileSnapshot | null,
): LocalIdentityDeleteExpected | undefined {
  if (snapshot === null) {
    return { expectedRevision: null, expectedContentHash: null };
  }
  const out: LocalIdentityDeleteExpected = {};
  if (snapshot.revision !== undefined) out.expectedRevision = snapshot.revision;
  if (snapshot.contentHash !== undefined) out.expectedContentHash = snapshot.contentHash;
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface AppliedIdentityWrite {
  sessionName: string;
  scopeKey: string;
  previous: IdentityProfileSnapshot | null;
  written: IdentityProfileSnapshot | null;
  escapedMarkersSet?: boolean;
  prevMarkersEscaped?: boolean;
}

/**
 * Safely revert only writes whose revision/contentHash still match what this call wrote.
 * Never overwrites a concurrent user edit made after the failed operation.
 */
export async function rollbackIdentityWritesWithCas(
  applied: readonly AppliedIdentityWrite[],
  deps: Pick<AdvisoryCouncilProvisionDeps, 'putIdentity' | 'removeIdentity'>,
): Promise<void> {
  const putIdentityFn = deps.putIdentity ?? putLocalSessionIdentityProfile;
  const removeIdentityFn = deps.removeIdentity ?? ((scope, scopeKey, expected) => (
    removeLocalSessionIdentityProfile(scope, scopeKey, expected)
  ));
  for (const entry of [...applied].reverse()) {
    const writtenCas = entry.written ? buildCasExpected(entry.written) : { expectedRevision: null, expectedContentHash: null };
    try {
      if (entry.previous !== null) {
        await putIdentityFn({
          scope: SESSION_IDENTITY_SCOPES.SESSION,
          scopeKey: entry.scopeKey,
          content: entry.previous.content,
          source: 'mcp',
          ...(writtenCas ?? {}),
        });
      } else if (entry.written !== null) {
        await removeIdentityFn(SESSION_IDENTITY_SCOPES.SESSION, entry.scopeKey, writtenCas);
      }
    } catch {
      // Skip rollback on CAS conflict or error so newer concurrent edits remain intact.
    }
  }
}

export async function writeIdentityWithCasRetry(params: {
  scopeKey: string;
  sessionName: string;
  computeNext: (current: IdentityProfileSnapshot | null) => {
    content: string;
    escapedExisting: boolean;
  };
  deps: Pick<AdvisoryCouncilProvisionDeps, 'getIdentity' | 'putIdentity' | 'removeIdentity'>;
  maxAttempts?: number;
}): Promise<
  | {
      ok: true;
      changed: boolean;
      previous: IdentityProfileSnapshot | null;
      written: IdentityProfileSnapshot | null;
      escapedExisting: boolean;
    }
  | { ok: false; conflict: boolean; message: string }
> {
  const getIdentityFn = params.deps.getIdentity ?? getLocalSessionIdentityProfileStrict;
  const putIdentityFn = params.deps.putIdentity ?? putLocalSessionIdentityProfile;
  const removeIdentityFn = params.deps.removeIdentity ?? ((scope, scopeKey, expected) => (
    removeLocalSessionIdentityProfile(scope, scopeKey, expected)
  ));
  const maxAttempts = params.maxAttempts ?? 2;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let current: IdentityProfileSnapshot | null;
    try {
      current = await getIdentityFn(SESSION_IDENTITY_SCOPES.SESSION, params.scopeKey);
    } catch (err) {
      return {
        ok: false,
        conflict: false,
        message: `Failed to read identity for "${params.sessionName}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const composed = params.computeNext(current);
    const currentContent = current?.content ?? '';
    if (composed.content === currentContent) {
      return {
        ok: true,
        changed: false,
        previous: current,
        written: current,
        escapedExisting: composed.escapedExisting,
      };
    }

    const cas = buildCasExpected(current);
    try {
      if (composed.content) {
        const res = await putIdentityFn({
          scope: SESSION_IDENTITY_SCOPES.SESSION,
          scopeKey: params.scopeKey,
          content: composed.content,
          source: 'mcp',
          ...(cas ?? {}),
        }) as { revision?: number; contentHash?: string } | undefined;
        const written: IdentityProfileSnapshot = {
          content: composed.content,
          ...(typeof res?.revision === 'number' ? { revision: res.revision } : {}),
          ...(typeof res?.contentHash === 'string' ? { contentHash: res.contentHash } : {}),
        };
        return {
          ok: true,
          changed: true,
          previous: current,
          written,
          escapedExisting: composed.escapedExisting,
        };
      } else {
        await removeIdentityFn(SESSION_IDENTITY_SCOPES.SESSION, params.scopeKey, cas);
        return {
          ok: true,
          changed: true,
          previous: current,
          written: null,
          escapedExisting: composed.escapedExisting,
        };
      }
    } catch (err) {
      if (isIdentityConflictError(err)) {
        if (attempt + 1 < maxAttempts) continue;
        return {
          ok: false,
          conflict: true,
          message: `Concurrent identity edit conflict for "${params.sessionName}"; please retry`,
        };
      }
      return {
        ok: false,
        conflict: false,
        message: `Failed to update identity for "${params.sessionName}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { ok: false, conflict: true, message: `Concurrent identity edit conflict for "${params.sessionName}"; please retry` };
}

export function isAdvisorManagedSharedBlock(
  meta: { hasManagedSharedBlock?: boolean } | null | undefined,
  content: string | null | undefined,
  configHasSharedIdentity: boolean,
): boolean {
  if (meta?.hasManagedSharedBlock === true) return true;
  if (meta?.hasManagedSharedBlock === false) return false;
  // Legacy advisors written before explicit tracking only own a shared block when
  // the Brain config actually carries sharedIdentity and the content starts with it.
  return configHasSharedIdentity && hasManagedCouncilSharedIdentityBlock(content);
}

/**
 * Determine whether an advisor's non-shared individual body is a system-generated
 * `IMCODES_ADVISOR_INDIVIDUAL_IDENTITY` wrapper (true) vs raw user-authored text (false).
 */
export function isAdvisorManagedIndividualBlock(
  meta: { adopted?: boolean; hasManagedIndividualBlock?: boolean; sharedMarkersEscaped?: boolean } | null | undefined,
  slot: { adopted?: boolean; roleGuidance?: string } | null | undefined,
): boolean {
  if (meta?.hasManagedIndividualBlock === true) return true;
  if (meta?.hasManagedIndividualBlock === false) return false;
  if (meta?.sharedMarkersEscaped === true) return false;
  const isAdopted = slot?.adopted === true || meta?.adopted === true;
  if (!isAdopted) return true;
  return Boolean(slot?.roleGuidance && slot.roleGuidance.trim());
}

export async function readSlotIdentitySnapshots(
  slots: readonly AdvisoryCouncilSlotConfig[],
  serverId: string,
  deps: Pick<AdvisoryCouncilProvisionDeps, 'getIdentity' | 'getSession'>,
  configHasSharedIdentity = false,
): Promise<Record<string, AdvisoryCouncilSlotIdentitySnapshot>> {
  const getIdentityFn = deps.getIdentity ?? getLocalSessionIdentityProfileStrict;
  const lookup = deps.getSession ?? getSession;
  const snapshots: Record<string, AdvisoryCouncilSlotIdentitySnapshot> = {};
  for (const slot of slots) {
    if (slot.roleGuidance && slot.roleGuidance.trim()) {
      const len = [...slot.roleGuidance].length;
      snapshots[slot.slotId] = {
        content: slot.roleGuidance,
        source: 'guidance',
        overLimit: len > ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS,
        sessionName: slot.sessionName ?? null,
      };
      continue;
    }
    if (!slot.sessionName) {
      snapshots[slot.slotId] = { content: '', source: 'empty', overLimit: false, sessionName: null };
      continue;
    }
    try {
      const existing = await getIdentityFn(
        SESSION_IDENTITY_SCOPES.SESSION,
        sessionIdentitySessionKey(serverId, slot.sessionName),
      );
      if (!existing?.content) {
        snapshots[slot.slotId] = {
          content: '',
          source: 'empty',
          overLimit: false,
          sessionName: slot.sessionName,
        };
        continue;
      }
      // Do not surface boilerplate generated for non-adopted (or system-managed) role identities when roleGuidance is empty.
      const meta = getAdvisorMetadataFromSession(lookup(slot.sessionName));
      const isManagedShared = isAdvisorManagedSharedBlock(meta, existing.content, configHasSharedIdentity);
      const isManagedIndividual = isAdvisorManagedIndividualBlock(meta, slot);
      if (isManagedIndividual && hasManagedAdvisorIndividualBlock(existing.content)) {
        snapshots[slot.slotId] = {
          content: '',
          source: 'empty',
          overLimit: false,
          sessionName: slot.sessionName,
        };
        continue;
      }
      const extracted = extractAdvisorIndividualIdentity(existing.content, {
        isManaged: isManagedShared,
        unescape: meta?.sharedMarkersEscaped === true,
      });
      snapshots[slot.slotId] = {
        content: extracted,
        source: extracted ? 'custom' : 'empty',
        overLimit: [...extracted].length > ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS,
        sessionName: slot.sessionName,
      };
    } catch {
      snapshots[slot.slotId] = {
        content: '',
        source: 'empty',
        overLimit: false,
        sessionName: slot.sessionName,
      };
    }
  }
  return snapshots;
}

export async function getAdvisoryCouncilIdentitiesUnlocked(
  callerName: string,
  deps: AdvisoryCouncilProvisionDeps,
  helpers: AdvisoryCouncilIdentityHelpers,
): Promise<AdvisoryCouncilManageResult> {
  const lookup = deps.getSession ?? getSession;
  const listAll = deps.listSessions ?? (() => listSessions());
  const resolveServerId = deps.resolveServerId ?? helpers.resolveServerId;

  const auth = helpers.validateBrainCaller(callerName, lookup);
  if (!auth.ok) return auth.result;
  const brain = auth.brain;
  const prevConfig = getAdvisoryCouncilConfigFromSession(lookup(brain.name) ?? brain);
  const liveAdvisors = helpers.findExistingLiveAdvisorsForBrain(brain.name, listAll());
  const mergedSlots = collectCurrentSlots(prevConfig, liveAdvisors);
  const serverId = await resolveServerId().catch(() => '');
  const slotIdentities = await readSlotIdentitySnapshots(
    mergedSlots,
    serverId,
    deps,
    Boolean(prevConfig?.sharedIdentity),
  );
  // Strictly read-only: return snapshots (and stored config ONLY if it already existed on Brain).
  return {
    ok: true,
    ...(prevConfig ? { config: { ...prevConfig, slots: mergedSlots } } : {}),
    slotIdentities,
  };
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
  // Merge orphaned live advisors owned by this Brain so missing roster rows are healed.
  const baseSlots = collectCurrentSlots(prevConfig, liveAdvisors);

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
  const candidates = nextSlots.filter((slot) => Boolean(slot.sessionName) && (hasShared || slot.slotId === cleanSlotId));
  // Write and refresh the exact same set of online (non-stopped) live advisors.
  const liveTargets: Array<{ slot: AdvisoryCouncilSlotConfig; live: SessionRecord }> = [];
  for (const slot of candidates) {
    const live = liveAdvisors.find((a) => a.name === slot.sessionName && a.state !== 'stopped');
    if (live) liveTargets.push({ slot, live });
  }

  const appliedWrites: AppliedIdentityWrite[] = [];
  const metaUpdates: Array<{
    sessionName: string;
    hasManagedSharedBlock: boolean;
    hasManagedIndividualBlock: boolean;
    sharedMarkersEscaped: boolean;
  }> = [];

  for (const { slot, live } of liveTargets) {
    const sessionName = slot.sessionName!;
    const prevMeta = getAdvisorMetadataFromSession(live);
    const prevSlot = baseSlots.find((s) => s.slotId === slot.slotId);
    const isTargetSlot = hasSlot && slot.slotId === cleanSlotId;
    const isAdopted = slot.adopted === true || prevMeta?.adopted === true;
    const scopeKey = sessionIdentitySessionKey(serverId, sessionName);

    let replacedIndividualThisSlot = false;
    let nextHasManagedIndividual = !isAdopted || prevMeta?.hasManagedIndividualBlock === true;
    const writeRes = await writeIdentityWithCasRetry({
      scopeKey,
      sessionName,
      deps,
      computeNext: (current) => {
        const previousContent = current?.content ?? '';
        const hasManagedShared = isAdvisorManagedSharedBlock(
          prevMeta,
          previousContent,
          Boolean(prevConfig?.sharedIdentity),
        );
        const hasManagedInd = isAdvisorManagedIndividualBlock(prevMeta, slot);
        nextHasManagedIndividual = hasManagedInd;
        // When a user explicitly clears roleGuidance on an adopted slot:
        //  - if it was previously managed as role guidance (wrapper or stored roleGuidance),
        //    rebuild role baseline WITHOUT the old guidance so old instructions are actually removed;
        //  - if it was pure raw custom text with no roleGuidance, rebuild baseline without old text.
        const shouldReplaceIndividual = isTargetSlot && (
          !isAdopted
          || nextIndividualGuidance !== undefined
          || Boolean(prevSlot?.roleGuidance)
          || hasManagedInd
          || Boolean(previousContent.trim())
        );

        if (shouldReplaceIndividual) {
          replacedIndividualThisSlot = true;
          nextHasManagedIndividual = true;
          const detailed = composeAdvisorSessionIdentityDetailed({
            sharedIdentity: nextSharedIdentity,
            individualIdentity: buildAdvisorRoleIdentity({
              roleLabel: slot.roleLabel,
              roleKey: slot.roleKey,
              stance: slot.stance,
              roleGuidance: nextIndividualGuidance,
              parentBrainSession: brain.name,
              templateId: prevConfig?.templateId ?? null,
            }),
          });
          return { content: detailed.content, escapedExisting: false };
        }

        // Updating sharedIdentity alone ALWAYS preserves every advisor's existing individual text.
        // Keep shared-block ownership and individual-body ownership strictly separate so system-
        // generated individual wrappers are NEVER backslash-escaped when injecting sharedIdentity.
        return composeAdvisorSessionIdentityDetailed({
          sharedIdentity: nextSharedIdentity,
          existingContent: previousContent,
          existingIsManaged: hasManagedShared,
          existingIndividualIsManaged: hasManagedInd,
          existingBodyAlreadyEscaped: prevMeta?.sharedMarkersEscaped === true,
          unescapeBodyWhenUnwrapped: prevMeta?.sharedMarkersEscaped === true && !nextSharedIdentity,
        });
      },
    });

    if (!writeRes.ok) {
      await rollbackIdentityWritesWithCas(appliedWrites, deps);
      return {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
        message: writeRes.message,
      };
    }
    if (writeRes.changed) {
      appliedWrites.push({
        sessionName,
        scopeKey,
        previous: writeRes.previous,
        written: writeRes.written,
        prevMarkersEscaped: prevMeta?.sharedMarkersEscaped === true,
      });
    }
    const nextHasManaged = Boolean(nextSharedIdentity);
    const nextEscaped = (replacedIndividualThisSlot || !nextSharedIdentity)
      ? false
      : Boolean(prevMeta?.sharedMarkersEscaped || writeRes.escapedExisting);
    if (
      prevMeta?.hasManagedSharedBlock !== nextHasManaged
      || prevMeta?.hasManagedIndividualBlock !== nextHasManagedIndividual
      || Boolean(prevMeta?.sharedMarkersEscaped) !== nextEscaped
    ) {
      metaUpdates.push({
        sessionName,
        hasManagedSharedBlock: nextHasManaged,
        hasManagedIndividualBlock: nextHasManagedIndividual,
        sharedMarkersEscaped: nextEscaped,
      });
    }
  }

  for (const metaUpd of metaUpdates) {
    const cur = lookup(metaUpd.sessionName);
    const meta = cur ? getAdvisorMetadataFromSession(cur) : null;
    if (!cur || !meta) continue;
    const {
      sharedMarkersEscaped: _oldEscaped,
      hasManagedSharedBlock: _oldManaged,
      hasManagedIndividualBlock: _oldInd,
      ...restMeta
    } = meta;
    const nextMeta = {
      ...restMeta,
      hasManagedSharedBlock: metaUpd.hasManagedSharedBlock,
      hasManagedIndividualBlock: metaUpd.hasManagedIndividualBlock,
      ...(metaUpd.sharedMarkersEscaped ? { sharedMarkersEscaped: true } : {}),
    };
    const nextTc = patchTransportConfigAdvisor(
      cur.transportConfig,
      nextMeta,
      { pin: true },
    );
    helpers.saveSessionLocalAndSync({ ...cur, transportConfig: nextTc, updatedAt: now }, upsertFn, persistFn);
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

  // Always refresh EVERY online live advisor targeted by this update (even when disk bytes
  // already matched) so retrying after a transient runtime refresh failure heals convergence.
  const refreshFailures: string[] = [];
  for (const { slot } of liveTargets) {
    const sessionName = slot.sessionName!;
    const rawRes = await refreshFn(sessionName).catch((err) => ({
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    }));
    const res = normalizeRefreshResult(rawRes);
    if (!res.ok) {
      refreshFailures.push(`${slot.slotId}: ${res.message ?? 'runtime refresh failed'}`);
    }
  }

  const slotIdentities = await readSlotIdentitySnapshots(
    nextSlots,
    serverId,
    deps,
    Boolean(nextSharedIdentity),
  );
  if (refreshFailures.length > 0) {
    return {
      ok: false,
      error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
      message: `Identity saved, but runtime refresh failed: ${refreshFailures.join('; ')}`,
      config: nextConfig,
      slotIdentities,
    };
  }

  return {
    ok: true,
    config: nextConfig,
    slotIdentities,
    rosterSynced: true,
  };
}

export function isAdvisorCompatibleWithSlot(
  advisor: SessionRecord,
  slot: AdvisoryCouncilSlotConfig,
  prevSlot?: AdvisoryCouncilSlotConfig,
): boolean {
  if (slot.agentType && advisor.agentType !== slot.agentType) return false;
  if (slot.model) {
    const effectiveModel = resolveEffectiveSessionModel(advisor);
    const modelMatchesLive = advisor.requestedModel === slot.model || effectiveModel === slot.model;
    const unchangedPrevBinding = Boolean(
      prevSlot
      && prevSlot.slotId === slot.slotId
      && prevSlot.sessionName === advisor.name
      && (prevSlot.agentType ?? undefined) === (slot.agentType ?? undefined)
      && (prevSlot.model ?? undefined) === (slot.model ?? undefined),
    );
    if (!modelMatchesLive && !unchangedPrevBinding) return false;
  }
  return true;
}

export function advisorMetadataNeedsUpdate(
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

/**
 * Exact 1:1 matching between desired council slots and existing live advisors.
 * Preserves unchanged previously saved bindings (including adopted slots whose
 * saved model matches an effective model while `requestedModel` is an alias)
 * and never claims the same advisor session twice.
 */
export function matchExistingAdvisorsToSlots(
  existingAdvisors: readonly SessionRecord[],
  desiredSlots: readonly AdvisoryCouncilSlotConfig[],
  prevSlots: readonly AdvisoryCouncilSlotConfig[] = [],
): {
  prevSlotBySession: Map<string, AdvisoryCouncilSlotConfig>;
  prevSlotById: Map<string, AdvisoryCouncilSlotConfig>;
  matchedBySlot: Map<string, SessionRecord>;
  claimedNames: Set<string>;
} {
  const existingBySlotId = new Map<string, SessionRecord>();
  const existingByName = new Map<string, SessionRecord>();
  for (const adv of existingAdvisors) {
    existingByName.set(adv.name, adv);
    const meta = getAdvisorMetadataFromSession(adv);
    if (meta?.slotId && !existingBySlotId.has(meta.slotId)) {
      existingBySlotId.set(meta.slotId, adv);
    }
  }

  const prevSlotBySession = new Map<string, AdvisoryCouncilSlotConfig>();
  const prevSlotById = new Map<string, AdvisoryCouncilSlotConfig>();
  for (const prevSlot of prevSlots) {
    if (prevSlot.sessionName) prevSlotBySession.set(prevSlot.sessionName, prevSlot);
    prevSlotById.set(prevSlot.slotId, prevSlot);
  }

  const matchedBySlot = new Map<string, SessionRecord>();
  const claimedNames = new Set<string>();
  for (const slot of desiredSlots) {
    const candidateByName = slot.sessionName ? existingByName.get(slot.sessionName) : undefined;
    if (candidateByName && !claimedNames.has(candidateByName.name)) {
      const prevSlot = prevSlotBySession.get(candidateByName.name) ?? prevSlotById.get(slot.slotId);
      if (isAdvisorCompatibleWithSlot(candidateByName, slot, prevSlot)) {
        matchedBySlot.set(slot.slotId, candidateByName);
        claimedNames.add(candidateByName.name);
        continue;
      }
    }
    const candidateBySlot = existingBySlotId.get(slot.slotId);
    if (candidateBySlot && !claimedNames.has(candidateBySlot.name)) {
      const prevSlot = prevSlotBySession.get(candidateBySlot.name) ?? prevSlotById.get(slot.slotId);
      if (isAdvisorCompatibleWithSlot(candidateBySlot, slot, prevSlot)) {
        matchedBySlot.set(slot.slotId, candidateBySlot);
        claimedNames.add(candidateBySlot.name);
      }
    }
  }

  return { prevSlotBySession, prevSlotById, matchedBySlot, claimedNames };
}
