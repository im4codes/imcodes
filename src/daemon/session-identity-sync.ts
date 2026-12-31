import { applyEffectiveSessionIdentity } from '../agent/session-manager.js';
import { listSessions, onSessionRemoved } from '../store/session-store.js';
import { runPeriodicPass } from './event-loop-watchdog.js';
import {
  getLocalSessionIdentityProfilesByKeys,
  listLocalSessionIdentityMetadata,
  listLocalSessionIdentityProfiles,
  pruneOrphanedSessionIdentityProfiles,
  removeSessionIdentitiesForSession,
} from './session-identity-local-store.js';
import { identityPromptHash } from '../util/identity-prompt-hash.js';
import { ensureLegacyPreferencesMigratedInBackground } from './preference-identity-bridge.js';
import {
  hasSessionIdentityProofChanged,
  isIdentityAuthorizationSnapshotCurrent,
  materializeSessionIdentityPrompt,
  recordAppliedSessionIdentityProof,
  resetLiveOverlayCacheForTests,
  resolveDriftedSessionIdentitiesWithSnapshot,
  type IdentityAuthorizationSnapshot,
  type IdentityDriftSessionRef,
  type IdentityResolverDeps,
  type ResolvedIdentityDetails,
} from './session-identity-resolver.js';

/**
 * Periodic LOCAL reconciliation only -- a safety net that recomputes every
 * live session's rendered identity prompt from the daemon's own local cache
 * and applies it if it drifted. No network call of any kind: PROJECT/SESSION
 * content lives on this daemon already (session-identity-local-store.ts),
 * and USER-scope content arrives by server push (see WsBridge's
 * SESSION_IDENTITY_WS.PUSH handling), never a poll. Owner rule,
 * tsk_cd_identity_daemon_storage: the daemon must never call the server over
 * HTTP for identity.
 */
export const SESSION_IDENTITY_SYNC_INTERVAL_MS = 60_000;

export interface SessionIdentitySyncResult {
  status: 'ok' | 'error' | 'skipped';
  checked: number;
  changed: number;
  message?: string;
}

export interface SessionIdentitySyncDeps {
  listLocalProfiles?: typeof listLocalSessionIdentityProfiles;
  listLocalMetadata?: typeof listLocalSessionIdentityMetadata;
  getLocalProfilesByKeys?: typeof getLocalSessionIdentityProfilesByKeys;
  listLocalSessions?: typeof listSessions;
  applyIdentity?: typeof applyEffectiveSessionIdentity;
  /** This daemon's own bound serverId (for the SESSION-scope key). */
  boundServerId?: () => Promise<string | undefined>;
  pairTaskIdForSession?: (sessionName: string) => string | undefined;
  authorizeProtectedIdentityForSessions?: IdentityResolverDeps['authorizeProtectedIdentityForSessions'];
  fetchAuthorizedCloudDocIds?: IdentityResolverDeps['fetchAuthorizedCloudDocIds'];
}

function resolverDeps(deps: SessionIdentitySyncDeps): IdentityResolverDeps {
  return {
    ...(deps.listLocalProfiles ? { listProfiles: deps.listLocalProfiles } : {}),
    ...(deps.listLocalMetadata ? { listMetadata: deps.listLocalMetadata } : {}),
    ...(deps.getLocalProfilesByKeys ? { getProfilesByKeys: deps.getLocalProfilesByKeys } : {}),
    ...(deps.boundServerId ? { boundServerId: deps.boundServerId } : {}),
    ...(deps.pairTaskIdForSession ? { pairTaskIdForSession: deps.pairTaskIdForSession } : {}),
    ...(deps.authorizeProtectedIdentityForSessions ? { authorizeProtectedIdentityForSessions: deps.authorizeProtectedIdentityForSessions } : {}),
    ...(deps.fetchAuthorizedCloudDocIds ? { fetchAuthorizedCloudDocIds: deps.fetchAuthorizedCloudDocIds } : {}),
  };
}

function liveBindingTargetForSession(session: IdentityDriftSessionRef) {
  return {
    sessionName: session.name,
    sessionInstanceId: session.sessionInstanceId,
    runtimeEpoch: session.runtimeEpoch,
    state: session.state,
    ...(session.runtime !== undefined ? { runtime: session.runtime } : {}),
    ...(session.launchToken !== undefined ? { launchToken: session.launchToken } : {}),
  };
}

async function resolveDriftedFresh(
  sessions: readonly IdentityDriftSessionRef[],
  deps: SessionIdentitySyncDeps,
): Promise<{
  details: Map<string, ResolvedIdentityDetails>;
  proofs: Map<string, IdentityAuthorizationSnapshot>;
  snapshot: IdentityAuthorizationSnapshot;
}> {
  const rDeps = resolverDeps(deps);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const resolved = await resolveDriftedSessionIdentitiesWithSnapshot(sessions, rDeps);
    const allCurrent = [...resolved.proofs.entries()].every(([name, proof]) => {
      const s = sessions.find((cand) => cand.name === name);
      return isIdentityAuthorizationSnapshotCurrent(proof, s ? liveBindingTargetForSession(s) : undefined);
    });
    if (allCurrent) {
      return { details: resolved.details, proofs: resolved.proofs, snapshot: resolved.snapshot };
    }
    resetLiveOverlayCacheForTests();
  }
  const finalResolved = await resolveDriftedSessionIdentitiesWithSnapshot(sessions, rDeps);
  return { details: finalResolved.details, proofs: finalResolved.proofs, snapshot: finalResolved.snapshot };
}

export interface SessionIdentityRefreshAck {
  commandId: string;
  sessionName: string;
  status: 'ok' | 'error';
  error?: string;
}

let syncInFlight: Promise<SessionIdentitySyncResult> | null = null;
let pendingResyncDeps: SessionIdentitySyncDeps | null = null;
let hasPendingResync = false;
let syncTimer: ReturnType<typeof setInterval> | null = null;

function applyTargetSyncIdentity(
  session: IdentityDriftSessionRef,
  identity: ResolvedIdentityDetails,
  targetProof: IdentityAuthorizationSnapshot | undefined,
  deps: SessionIdentitySyncDeps,
): boolean {
  const effectivePrompt = materializeSessionIdentityPrompt(
    identity,
    targetProof ?? null,
    liveBindingTargetForSession(session),
  );
  const effectiveHash = identityPromptHash(effectivePrompt);
  const effectiveWithProtected = Boolean(targetProof && effectivePrompt === identity.prompt && identity.protectedParts.length > 0);
  const proofChanged = hasSessionIdentityProofChanged(
    session.name,
    effectiveWithProtected ? targetProof : undefined,
    effectiveWithProtected,
    effectiveHash,
  );
  if (session.appliedIdentityHash === effectiveHash && !proofChanged) {
    return false;
  }
  const applyMeta = effectiveWithProtected || identity.plainPrompt !== effectivePrompt
    ? {
        refresh: true,
        plainPrompt: identity.plainPrompt,
        authorizationSnapshot: effectiveWithProtected ? targetProof : null,
      }
    : { refresh: true };
  if (deps.applyIdentity) {
    const res = deps.applyIdentity(session.name, effectivePrompt, applyMeta);
    if (res && res.applied !== false) {
      recordAppliedSessionIdentityProof(session.name, effectiveWithProtected ? targetProof : null);
    }
  } else {
    applyEffectiveSessionIdentity(session.name, effectivePrompt, applyMeta);
  }
  return true;
}

/**
 * Request an immediate identity resync that coalesces with any in-flight pass:
 * if a sync is already running (and may have read a stale org-unit snapshot),
 * schedules one trailing pass right after it finishes before resolving.
 */
export function requestSessionIdentityResync(
  deps: SessionIdentitySyncDeps = {},
): Promise<SessionIdentitySyncResult> {
  if (syncInFlight) {
    hasPendingResync = true;
    pendingResyncDeps = deps;
    return syncInFlight;
  }
  return syncSessionIdentities(deps);
}

/** Recompute every live session's identity prompt from the local cache and apply on drift. */
export async function syncSessionIdentities(
  deps: SessionIdentitySyncDeps = {},
): Promise<SessionIdentitySyncResult> {
  // An explicit UI/MCP refresh must join an already-running periodic sync,
  // rather than report a false success before that sync has applied anything.
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    let activeDeps = deps;
    let lastResult: SessionIdentitySyncResult = { status: 'ok', checked: 0, changed: 0 };
    do {
      hasPendingResync = false;
      pendingResyncDeps = null;
      const sessions = (activeDeps.listLocalSessions ?? listSessions)().filter((session) => session.state !== 'stopped');
      // Throws when the identity store is unreadable: nothing is applied on a failed read (never "no identity").
      const { details, proofs } = await resolveDriftedFresh(sessions, activeDeps);
      let changed = 0;
      for (const session of sessions) {
        const identity = details.get(session.name);
        if (!identity) continue;
        const targetProof = identity.proof ?? proofs.get(session.name);
        if (applyTargetSyncIdentity(session, identity, targetProof, activeDeps)) {
          changed += 1;
        }
      }
      lastResult = { status: 'ok', checked: sessions.length, changed };
      if (hasPendingResync) {
        activeDeps = pendingResyncDeps ?? activeDeps;
      }
    } while (hasPendingResync);
    return lastResult;
  })();
  try {
    return await syncInFlight;
  } finally {
    hasPendingResync = false;
    pendingResyncDeps = null;
    syncInFlight = null;
  }
}

/** Refresh one exact session from the local cache. */
export async function syncSessionIdentity(
  sessionName: string,
  deps: SessionIdentitySyncDeps = {},
): Promise<SessionIdentitySyncResult> {
  const session = (deps.listLocalSessions ?? listSessions)()
    .find((candidate) => candidate.name === sessionName && candidate.state !== 'stopped');
  if (!session) return { status: 'error', checked: 0, changed: 0, message: 'session identity target is unavailable' };
  const { details, proofs } = await resolveDriftedFresh([session], deps);
  const identity = details.get(session.name);
  if (!identity) {
    return { status: 'ok', checked: 1, changed: 0 };
  }
  const targetProof = identity.proof ?? proofs.get(session.name);
  const changed = applyTargetSyncIdentity(session, identity, targetProof, deps) ? 1 : 0;
  return { status: 'ok', checked: 1, changed };
}

/** Translate an explicit browser refresh into an acknowledgement only after
 * the runtime convergence has settled. Legacy fire-and-forget callers without
 * a command id still run the sync but do not receive an unsolicited ack. */
export async function syncSessionIdentitiesForCommand(
  command: Record<string, unknown>,
  runSync?: () => Promise<SessionIdentitySyncResult>,
): Promise<SessionIdentityRefreshAck | null> {
  const commandId = typeof command.commandId === 'string' ? command.commandId : '';
  const sessionName = typeof command.sessionName === 'string' ? command.sessionName : '';
  try {
    const result = await (runSync
      ? runSync()
      : sessionName ? syncSessionIdentity(sessionName) : syncSessionIdentities());
    if (!commandId || !sessionName) return null;
    return {
      commandId,
      sessionName,
      status: result.status === 'ok' ? 'ok' : 'error',
      ...(result.message ? { error: result.message } : {}),
    };
  } catch (reason) {
    if (!commandId || !sessionName) throw reason;
    return {
      commandId,
      sessionName,
      status: 'error',
      error: reason instanceof Error ? reason.message : String(reason),
    };
  }
}

let sessionRemovedUnsubscribe: (() => void) | null = null;

export function startSessionIdentitySync(
  onError: (message: string) => void = () => undefined,
): void {
  if (!sessionRemovedUnsubscribe) {
    sessionRemovedUnsubscribe = onSessionRemoved((sessionName) => {
      void removeSessionIdentitiesForSession(sessionName).catch(() => {});
    });
  }
  if (syncTimer) return;
  const runCycle = async () => {
    try {
      const activeNames = new Set(
        listSessions()
          .filter((s) => !s.name.startsWith('deck_sub_') || s.state !== 'stopped')
          .map((s) => s.name),
      );
      await pruneOrphanedSessionIdentityProfiles(activeNames);
    } catch {
      // Best-effort orphan cleanup
    }
    const result = await syncSessionIdentities();
    if (result.status === 'error' && result.message) onError(result.message);
  };
  const runTrackedCycle = () => {
    void runPeriodicPass('session-identity-sync', runCycle).catch((err) => {
      onError(err instanceof Error ? err.message : String(err));
    });
  };
  runTrackedCycle();
  void ensureLegacyPreferencesMigratedInBackground().catch(() => {});
  syncTimer = setInterval(runTrackedCycle, SESSION_IDENTITY_SYNC_INTERVAL_MS);
  syncTimer.unref?.();
}

export function stopSessionIdentitySync(): void {
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = null;
  if (sessionRemovedUnsubscribe) {
    sessionRemovedUnsubscribe();
    sessionRemovedUnsubscribe = null;
  }
}
