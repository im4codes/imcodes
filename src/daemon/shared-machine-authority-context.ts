import { createHash } from 'node:crypto';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import {
  OWNER_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_ACTIVITY_KIND,
  SHARED_MACHINE_AUTHORITY_ACTOR_KIND,
  type SharedMachineActivity,
  type SharedMachineAuthorityActorKind,
} from '../../shared/shared-machine-authority.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';
import * as sessionStore from '../store/session-store.js';
import { getActiveServerLink } from './active-server-link.js';
import {
  hasActiveSharedParticipantTurnInSessions,
  verifyCliControlExternalTurnBypassable,
  verifyDaemonAbsentOwnerOfflineFallbackAllowed,
  type CliControlVerifyResult,
  type TurnParticipantSummary,
} from './cli-control-state.js';
import { scrubLoadedTransportQueueMemoryAuthorities } from './transport-queue-store.js';

const getSession = (sessionName: string) => sessionStore.getSession(sessionName);
const listSessions = () => sessionStore.listSessions();

const MAX_ROOT_TREE_DEPTH = 16;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Resolve the canonical root session name for any session in a tree (walking
 * `parentSession` bounded against cycles; standalone sessions return themselves).
 */
export function resolveDaemonRootSessionName(sessionName: string): string {
  let current = sessionName;
  const visited = new Set<string>();
  for (let depth = 0; depth < MAX_ROOT_TREE_DEPTH; depth += 1) {
    if (visited.has(current)) break;
    visited.add(current);
    const parent = getSession(current)?.parentSession;
    if (!parent) break;
    current = parent;
  }
  return current;
}

export interface TreeSessionActorBinding {
  kind: 'owner' | 'participant';
  actorUserId: string | null;
}

function bindingHasHumanParticipant(actor: TreeSessionActorBinding | undefined): boolean {
  return Boolean(actor && actor.kind === 'participant' && actor.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER);
}

const MAX_SUPERSEDED_HASHES_PER_TREE = 64;

function recordSupersededHash(set: Set<string>, tokenHash: string | null | undefined): void {
  if (!tokenHash) return;
  if (set.has(tokenHash)) {
    set.delete(tokenHash);
  } else if (set.size >= MAX_SUPERSEDED_HASHES_PER_TREE) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(tokenHash);
}

export interface TreeAuthorityState {
  rootSessionName: string;
  generation: number;
  kind: 'owner' | 'participant' | 'mixed';
  actorUserId: string | null;
  authority: string | null;
  pureExternalCli?: boolean;
  hasHumanParticipant?: boolean;
  tokenHash: string | null;
  tokenIssueSeq: number;
  linkGeneration?: number;
  activeSessions: Set<string>;
  sessionActors: Map<string, TreeSessionActorBinding>;
  supersededTokenHashes: Set<string>;
  pendingRevokeHashes: Map<string, number | undefined>;
  ownerRefreshState?: 'pending' | 'denied';
  ownerRefreshReason?: string | null;
  ownerRefreshStaleHash?: string | null;
  ownerRefreshSessionName?: string | null;
  ownerRefreshIdentity?: RuntimeIdentity | null;
  updatedAt: number;
}

let globalTreeGeneration = 0;
let globalActivityEpoch = 0;
let globalTurnAuthorityIssueSeq = 0;
let globalTurnAuthorityDisconnectGeneration = 0;
const treeAuthorities = new Map<string, TreeAuthorityState>();
/**
 * Pure-RAM connection-generation-scoped revoke outbox that survives `treeAuthorities.delete`
 * and local disconnect security scrubs while the failed link generation remains active.
 */
const pendingIdleRevokeHashes = new Map<string, { rootSessionName: string; linkGeneration: number | undefined }>();
export type TreeSessionActivityProbe = (sessionName: string) => boolean;
const treeActivityProbes = new Set<TreeSessionActivityProbe>();
const idleGuardTimers = new Map<string, ReturnType<typeof setTimeout>>();

export type RefreshOwnerTurnAuthorityResult =
  | { retry: true; authority: string | null; source: 'cached' | 'ws_refresh' | 'absent_fallback' }
  | { retry: false; reason: string };

type CoalescedWsRefreshOutcome = {
  wsResult: { ok: boolean; mode?: 'trg' | 'absent_owner'; authority?: string; reason?: string };
  disconnected: boolean;
  evictedGeneration: number | null;
  wsBoundAuthority: string | null;
};

interface OwnerGrantLineage {
  rootSessionName: string;
  issueSeq: number;
  linkGeneration?: number;
}

const MAX_OWNER_LINEAGE_HASHES = 256;
const ownerGrantLineageByHash = new Map<string, OwnerGrantLineage>();

function recordOwnerGrantLineage(
  rootSessionName: string,
  tokenHash: string | null | undefined,
  issueSeq: number,
  linkGeneration?: number,
): void {
  if (!tokenHash) return;
  if (ownerGrantLineageByHash.has(tokenHash)) {
    ownerGrantLineageByHash.delete(tokenHash);
  } else if (ownerGrantLineageByHash.size >= MAX_OWNER_LINEAGE_HASHES) {
    const oldest = ownerGrantLineageByHash.keys().next().value;
    if (oldest !== undefined) ownerGrantLineageByHash.delete(oldest);
  }
  ownerGrantLineageByHash.set(tokenHash, { rootSessionName, issueSeq, linkGeneration });
}

function purgeOwnerGrantLineageForTree(rootSessionName: string): void {
  for (const [hash, entry] of ownerGrantLineageByHash.entries()) {
    if (entry.rootSessionName === rootSessionName) {
      ownerGrantLineageByHash.delete(hash);
    }
  }
}

const inflightOwnerAuthorityRefreshes = new Map<string, Promise<CoalescedWsRefreshOutcome>>();

export function allocateTurnAuthorityIssueSeq(): number {
  return ++globalTurnAuthorityIssueSeq;
}

export function getTurnAuthorityDisconnectGeneration(): number {
  return globalTurnAuthorityDisconnectGeneration;
}

export interface TurnAuthorityFence {
  isCurrent(): boolean;
}

export function captureTurnAuthorityFence(): TurnAuthorityFence {
  const capturedDisconnectGen = globalTurnAuthorityDisconnectGeneration;
  const capturedLink = getActiveServerLink();
  const capturedLinkGen = capturedLink?.getConnectionGeneration?.();
  const hadConnectedLink = Boolean(capturedLink && (!capturedLink.isConnected || capturedLink.isConnected()));
  return {
    isCurrent(): boolean {
      if (globalTurnAuthorityDisconnectGeneration !== capturedDisconnectGen) return false;
      const link = getActiveServerLink();
      const currentLinkGen = link?.getConnectionGeneration?.();
      if (capturedLinkGen !== undefined && currentLinkGen !== undefined && currentLinkGen !== capturedLinkGen) {
        return false;
      }
      if (hadConnectedLink && !link) return false;
      if (link?.isConnected !== undefined && !link.isConnected()) return false;
      return true;
    },
  };
}

function recordIdleRevokeFallback(
  rootSessionName: string,
  hash: string | null | undefined,
  linkGeneration: number | undefined,
): void {
  if (!hash) return;
  pendingIdleRevokeHashes.set(hash, { rootSessionName, linkGeneration });
}

function flushRetainedIdleRevokes(): void {
  if (pendingIdleRevokeHashes.size === 0) return;
  const link = getActiveServerLink();
  const currentLinkGeneration = link?.getConnectionGeneration?.();
  let needsForceReconnect = false;
  for (const [hash, item] of [...pendingIdleRevokeHashes.entries()]) {
    if (
      item.linkGeneration !== undefined
      && currentLinkGeneration !== undefined
      && item.linkGeneration !== currentLinkGeneration
    ) {
      pendingIdleRevokeHashes.delete(hash);
      continue;
    }
    if (sendTurnAuthorityRevoke(item.rootSessionName, hash, item.linkGeneration)) {
      pendingIdleRevokeHashes.delete(hash);
    } else if (link && (!link.isConnected || link.isConnected())) {
      needsForceReconnect = true;
    }
  }
  if (needsForceReconnect && link?.forceReconnect) {
    try {
      link.forceReconnect('turn_authority_revoke_send_failed');
    } catch {
      // Retain hashes in pure RAM until send succeeds or link generation advances.
    }
  }
}

export function registerTreeSessionActivityProbe(probe: TreeSessionActivityProbe): () => void {
  treeActivityProbes.add(probe);
  return () => {
    treeActivityProbes.delete(probe);
  };
}

function clearIdleGuardTimer(sessionName: string): void {
  const existing = idleGuardTimers.get(sessionName);
  if (existing) {
    clearTimeout(existing);
    idleGuardTimers.delete(sessionName);
  }
}

function sendTurnAuthorityRevoke(
  rootSessionName: string,
  tokenHash: string,
  expectedLinkGeneration?: number,
): boolean {
  const link = getActiveServerLink();
  if (!link || (link.isConnected && !link.isConnected())) return false;
  if (
    expectedLinkGeneration !== undefined
    && link.getConnectionGeneration
    && link.getConnectionGeneration() !== expectedLinkGeneration
  ) {
    return false;
  }
  try {
    const frame = {
      type: DAEMON_MSG.TURN_AUTHORITY_REVOKE,
      rootSessionName,
      tokenHash,
    };
    if (link.trySend) return link.trySend(frame) !== false;
    link.send(frame);
    return true;
  } catch {
    // Socket unavailable: server WS disconnect handler sweeps all grants for this serverId.
    return false;
  }
}

function isSessionItselfActive(sessionName: string): boolean {
  const win = windows.get(sessionName);
  if (win && win.turns > 0) return true;
  const record = getSession(sessionName);
  if (record?.state === 'running') return true;
  for (const probe of treeActivityProbes) {
    try {
      if (probe(sessionName)) return true;
    } catch {
      // Ignore probe errors; fall through conservatively only when positive.
    }
  }
  return false;
}

function isAnyTreeSessionStillActive(rootSessionName: string, entry: TreeAuthorityState): boolean {
  if (entry.activeSessions.size > 0) return true;
  const candidateSessions = new Set<string>();
  for (const s of listSessions()) {
    if (resolveDaemonRootSessionName(s.name) === rootSessionName) candidateSessions.add(s.name);
  }
  for (const sName of windows.keys()) {
    if (resolveDaemonRootSessionName(sName) === rootSessionName) candidateSessions.add(sName);
  }
  for (const sessionName of candidateSessions) {
    if (isSessionItselfActive(sessionName)) return true;
  }
  return false;
}

function doesOwnerRefreshTreePersistAcrossDisconnect(rootSessionName: string, entry: TreeAuthorityState): boolean {
  if (entry.activeSessions.size > 0) return true;
  const originName = entry.ownerRefreshSessionName ?? rootSessionName;
  const originRecord = getSession(originName);
  if (originRecord) {
    if (originRecord.state === 'stopped') return false;
    if (entry.ownerRefreshIdentity) {
      return Boolean(
        originRecord.sessionInstanceId
        && originRecord.runtimeEpoch
        && originRecord.sessionInstanceId === entry.ownerRefreshIdentity.sessionInstanceId
        && originRecord.runtimeEpoch === entry.ownerRefreshIdentity.runtimeEpoch,
      );
    }
    return true;
  }
  for (const s of listSessions()) {
    if (s.state !== 'stopped' && resolveDaemonRootSessionName(s.name) === rootSessionName) {
      if (
        entry.ownerRefreshSessionName === s.name
        && entry.ownerRefreshIdentity
        && (
          s.sessionInstanceId !== entry.ownerRefreshIdentity.sessionInstanceId
          || s.runtimeEpoch !== entry.ownerRefreshIdentity.runtimeEpoch
        )
      ) {
        return false;
      }
      return true;
    }
  }
  for (const sName of windows.keys()) {
    if (resolveDaemonRootSessionName(sName) === rootSessionName) return true;
  }
  return false;
}

function isOwnerRefreshLockActiveForCaller(
  tree: {
    ownerRefreshState?: 'pending' | 'denied';
    ownerRefreshSessionName?: string | null;
    ownerRefreshIdentity?: RuntimeIdentity | null;
  },
  sessionName: string,
  identity: RuntimeIdentity | null,
): boolean {
  if (tree.ownerRefreshState !== 'pending' && tree.ownerRefreshState !== 'denied') return false;
  if (tree.ownerRefreshSessionName && tree.ownerRefreshIdentity && identity && sessionName === tree.ownerRefreshSessionName) {
    return sameIdentity(tree.ownerRefreshIdentity, identity);
  }
  return true;
}

function hasParticipantWindowInTree(rootSessionName: string): boolean {
  for (const [sName, win] of windows.entries()) {
    if (win.participants.size > 0 && resolveDaemonRootSessionName(sName) === rootSessionName) {
      return true;
    }
  }
  return false;
}

function revokeTreeAuthorityEntry(
  rootSessionName: string,
  entry: TreeAuthorityState,
): void {
  treeAuthorities.delete(rootSessionName);
  const queued = new Set<string>();
  if (entry.tokenHash) {
    queued.add(entry.tokenHash);
    recordIdleRevokeFallback(rootSessionName, entry.tokenHash, entry.linkGeneration);
  }
  for (const [hash, linkGen] of entry.pendingRevokeHashes) {
    if (queued.has(hash)) continue;
    queued.add(hash);
    recordIdleRevokeFallback(rootSessionName, hash, linkGen);
  }
  flushRetainedIdleRevokes();
}

function maybeRevokeIdleTreeAuthority(
  rootSessionName: string,
  expectedTokenHash: string | null,
  expectedGeneration?: number,
): void {
  const entry = treeAuthorities.get(rootSessionName);
  if (!entry) return;
  if (expectedGeneration !== undefined && entry.generation !== expectedGeneration) return;
  if (entry.tokenHash !== expectedTokenHash) return;
  if (entry.kind === 'owner' && !hasParticipantWindowInTree(rootSessionName)) {
    if (entry.pendingRevokeHashes.size > 0) {
      flushConflictRevokeHashes(
        rootSessionName,
        entry.supersededTokenHashes,
        entry.pendingRevokeHashes,
        getActiveServerLink()?.getConnectionGeneration?.(),
        [],
      );
    }
    return;
  }
  if (isAnyTreeSessionStillActive(rootSessionName, entry)) return;
  revokeTreeAuthorityEntry(rootSessionName, entry);
}

export interface SdkTurnOriginInput {
  sharedActor?: { effectiveActorRole?: string; actorUserId?: string };
  sharedMachineAuthority?: string;
  ownerMachineAuthority?: string;
  authorityIssueSeq?: number;
}

export interface SdkTurnOriginSummary {
  state: 'none' | 'owner' | 'participant' | 'mixed';
  actorUserId: string | null;
  authority: string | null;
  authorityIssueSeq: number | null;
  pureExternalCli?: boolean;
  hasHumanParticipant?: boolean;
  /**
   * Non-callable SHA-256 hashes of every valid token in `origins` that is not the active authority:
   * - when `state === 'mixed'`: all valid tokens across conflicting/unstamped entries so every one is revoked;
   * - when single-sender multiple-turn merge: earlier superseded tokens replaced by the latest token.
   */
  revokeTokenHashes: string[];
}

function selectLatestIssuedOrigin(
  origins: ReadonlyArray<SdkTurnOriginInput>,
  readToken: (entry: SdkTurnOriginInput) => string | undefined,
): { authority: string | null; authorityIssueSeq: number | null } {
  let bestToken: string | null = null;
  let bestSeq: number | undefined;
  for (const entry of origins) {
    const raw = readToken(entry);
    const trimmed = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    if (!trimmed) continue;
    const seq = typeof entry.authorityIssueSeq === 'number' ? entry.authorityIssueSeq : undefined;
    const shouldReplace = bestToken === null
      || (seq !== undefined && bestSeq !== undefined && seq >= bestSeq)
      || (seq !== undefined && bestSeq === undefined)
      || (seq === undefined && bestSeq === undefined);
    if (shouldReplace) {
      bestToken = trimmed;
      if (seq !== undefined) bestSeq = seq;
    }
  }
  return {
    authority: bestToken,
    authorityIssueSeq: bestSeq ?? null,
  };
}

/**
 * Shared origin summarizer used by both `onTurnAdmitted` (session-manager) and canonical
 * local runtime reading (`transport-session-runtime` / `readLocalTurnAuthorityView`).
 */
export function summarizeSdkTurnOrigins(origins: ReadonlyArray<SdkTurnOriginInput>): SdkTurnOriginSummary {
  if (origins.length === 0) {
    return { state: 'none', actorUserId: null, authority: null, authorityIssueSeq: null, revokeTokenHashes: [] };
  }

  const allTokenHashes: string[] = [];
  const seenHashes = new Set<string>();
  const addTokenHash = (token: string | undefined | null) => {
    const trimmed = typeof token === 'string' ? token.trim() : '';
    if (!trimmed) return;
    const hash = sha256Hex(trimmed);
    if (!seenHashes.has(hash)) {
      seenHashes.add(hash);
      allTokenHashes.push(hash);
    }
  };
  for (const entry of origins) {
    addTokenHash(entry.sharedMachineAuthority);
    addTokenHash(entry.ownerMachineAuthority);
  }

  const hasParticipant = origins.some((entry) => entry.sharedActor?.effectiveActorRole === 'participant');
  if (hasParticipant) {
    const actors = [...new Set(
      origins
        .filter((entry) => entry.sharedActor?.effectiveActorRole === 'participant')
        .map((entry) => entry.sharedActor?.actorUserId?.trim() ?? '')
        .filter(Boolean),
    )];
    const hasOwnerEntry = origins.some((entry) => entry.sharedActor?.effectiveActorRole !== 'participant');
    const allEntriesValidParticipant = origins.every(
      (entry) => entry.sharedActor?.effectiveActorRole === 'participant'
        && Boolean(entry.sharedActor.actorUserId?.trim())
        && Boolean(entry.sharedMachineAuthority?.trim()),
    );
    if (!hasOwnerEntry && actors.length === 1 && allEntriesValidParticipant) {
      const selected = selectLatestIssuedOrigin(origins, (entry) => entry.sharedMachineAuthority);
      const liveHash = selected.authority ? sha256Hex(selected.authority) : null;
      return {
        state: 'participant',
        actorUserId: actors[0]!,
        authority: selected.authority,
        authorityIssueSeq: selected.authorityIssueSeq,
        revokeTokenHashes: allTokenHashes.filter((hash) => hash !== liveHash),
      };
    }
    const hasHumanParticipant = origins.some(
      (entry) => entry.sharedActor?.effectiveActorRole === 'participant'
        && entry.sharedActor.actorUserId?.trim() !== IMCODES_EXTERNAL_CLI_SENDER,
    );
    const pureExternalCli = !hasOwnerEntry
      && actors.length === 1
      && actors[0] === IMCODES_EXTERNAL_CLI_SENDER
      && allTokenHashes.length === 0
      && origins.every(
        (entry) => entry.sharedActor?.effectiveActorRole === 'participant'
          && entry.sharedActor.actorUserId?.trim() === IMCODES_EXTERNAL_CLI_SENDER,
      );
    return {
      state: 'mixed',
      actorUserId: actors.length === 1 ? actors[0]! : AMBIGUOUS_TREE_PARTICIPANT_ACTOR,
      authority: null,
      authorityIssueSeq: null,
      ...(pureExternalCli
        ? { pureExternalCli: true }
        : !hasHumanParticipant
          ? { hasHumanParticipant: false }
          : {}),
      revokeTokenHashes: allTokenHashes,
    };
  }

  const allHaveOwnerToken = origins.every(
    (entry) => typeof entry.ownerMachineAuthority === 'string' && entry.ownerMachineAuthority.trim().length > 0,
  );
  const selectedOwner = allHaveOwnerToken
    ? selectLatestIssuedOrigin(origins, (entry) => entry.ownerMachineAuthority)
    : { authority: null, authorityIssueSeq: null };
  const liveHash = selectedOwner.authority ? sha256Hex(selectedOwner.authority) : null;
  return {
    state: 'owner',
    actorUserId: null,
    authority: selectedOwner.authority,
    authorityIssueSeq: selectedOwner.authorityIssueSeq,
    revokeTokenHashes: allTokenHashes.filter((hash) => hash !== liveHash),
  };
}

/**
 * Production `onTurnAdmitted` handler binding summarized SDK turn origins into
 * `treeAuthorities`, advancing same-sender tokens and revoking all conflicting hashes.
 */
export function bindSdkTurnOriginsAuthority(
  sessionName: string,
  origins: ReadonlyArray<SdkTurnOriginInput>,
  opts: { now?: number } = {},
): number | null {
  const summary = summarizeSdkTurnOrigins(origins);
  if (summary.state === 'none') return null;
  if (summary.state === 'mixed') {
    return bindTreeTurnAuthority(sessionName, {
      kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT,
      actorUserId: summary.actorUserId === AMBIGUOUS_TREE_PARTICIPANT_ACTOR ? '' : (summary.actorUserId ?? ''),
    }, {
      ...opts,
      markActive: true,
      conflict: !summary.pureExternalCli,
      ...(summary.pureExternalCli ? { pureExternalCli: true } : {}),
      ...(summary.pureExternalCli || summary.hasHumanParticipant === false ? { hasHumanParticipant: false } : {}),
      conflictRevokeHashes: summary.revokeTokenHashes,
    });
  }
  if (summary.state === 'participant') {
    return bindTreeTurnAuthority(sessionName, {
      kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT,
      actorUserId: summary.actorUserId ?? '',
      ...(summary.authority ? { authority: summary.authority } : {}),
    }, {
      ...opts,
      markActive: true,
      ...(summary.authorityIssueSeq !== null ? { issueSeq: summary.authorityIssueSeq } : {}),
      ...(summary.revokeTokenHashes.length > 0 ? { supersededHashes: summary.revokeTokenHashes } : {}),
    });
  }
  return bindTreeTurnAuthority(sessionName, {
    kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER,
    ...(summary.authority ? { authority: summary.authority } : {}),
  }, {
    ...opts,
    markActive: true,
    ...(summary.authorityIssueSeq !== null ? { issueSeq: summary.authorityIssueSeq } : {}),
    ...(summary.revokeTokenHashes.length > 0 ? { supersededHashes: summary.revokeTokenHashes } : {}),
  });
}

function sameStableSender(
  a: { kind: 'owner' | 'participant' | 'mixed'; actorUserId: string | null },
  b: { kind: 'owner' | 'participant' | 'mixed'; actorUserId: string | null },
): boolean {
  if (a.kind === 'mixed' || b.kind === 'mixed') return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'participant') {
    return a.actorUserId === b.actorUserId && !!a.actorUserId;
  }
  return true;
}

function pruneInactiveOtherSessions(entry: TreeAuthorityState, currentSessionName: string): void {
  for (const sName of [...entry.sessionActors.keys()]) {
    if (sName === currentSessionName) continue;
    if (!entry.activeSessions.has(sName) && !isSessionItselfActive(sName)) {
      entry.sessionActors.delete(sName);
    }
  }
}

function hasOtherActiveConflictingSession(
  entry: TreeAuthorityState,
  currentSessionName: string,
  incoming: TreeSessionActorBinding,
): boolean {
  for (const otherName of entry.activeSessions) {
    if (otherName === currentSessionName) continue;
    const otherActor = entry.sessionActors.get(otherName) ?? {
      kind: entry.kind === 'mixed' ? 'participant' : entry.kind,
      actorUserId: entry.actorUserId,
    };
    if (!sameStableSender(otherActor, incoming)) return true;
  }
  return false;
}

function flushConflictRevokeHashes(
  rootSessionName: string,
  supersededTokenHashes: Set<string>,
  pendingRevokeHashes: Map<string, number | undefined>,
  currentLinkGeneration: number | undefined,
  extraHashes: ReadonlyArray<[string | null | undefined, number | undefined]>,
): void {
  const link = getActiveServerLink();
  for (const [hash, linkGen] of extraHashes) {
    if (!hash) continue;
    recordSupersededHash(supersededTokenHashes, hash);
    pendingRevokeHashes.set(hash, linkGen);
  }
  let needsForceReconnect = false;
  for (const [hash, linkGen] of [...pendingRevokeHashes.entries()]) {
    if (
      linkGen !== undefined
      && currentLinkGeneration !== undefined
      && linkGen !== currentLinkGeneration
    ) {
      // Previous WS connection generation already disconnected and wiped all grants on the server.
      pendingRevokeHashes.delete(hash);
      continue;
    }
    if (sendTurnAuthorityRevoke(rootSessionName, hash, linkGen)) {
      pendingRevokeHashes.delete(hash);
    } else if (link && (!link.isConnected || link.isConnected())) {
      needsForceReconnect = true;
    }
  }
  if (needsForceReconnect && link?.forceReconnect) {
    try {
      link.forceReconnect('turn_authority_revoke_send_failed');
    } catch {
      // Pending hashes stay in RAM for retry on the same link generation.
    }
  }
}

/**
 * Update or establish the unified in-memory grant for a session's root tree.
 * Separating stable sender identity from replaceable turn tokens lets the same
 * sender (`O` or `P1`) start follow-up turns across active sessions in one tree
 * while immediately replacing the tree token and fencing stale callbacks.
 */
export function bindTreeTurnAuthority(
  sessionName: string,
  activity: SharedMachineActivity,
  opts: {
    now?: number;
    markActive?: boolean;
    conflict?: boolean;
    conflictRevokeHashes?: ReadonlyArray<string>;
    supersededHashes?: ReadonlyArray<string>;
    issueSeq?: number;
    pureExternalCli?: boolean;
    hasHumanParticipant?: boolean;
  } = {},
): number {
  const now = opts.now ?? Date.now();
  const rootSessionName = resolveDaemonRootSessionName(sessionName);
  flushRetainedIdleRevokes();
  const existing = treeAuthorities.get(rootSessionName);
  const markActive = opts.markActive !== false;
  const currentLinkGeneration = getActiveServerLink()?.getConnectionGeneration?.();

  const incomingAuthority = typeof activity.authority === 'string' && activity.authority.trim()
    ? activity.authority.trim()
    : null;
  const incomingIssueSeq = typeof opts.issueSeq === 'number'
    ? opts.issueSeq
    : (incomingAuthority && opts.conflict !== true ? allocateTurnAuthorityIssueSeq() : 0);
  const normalizedIncoming: TreeSessionActorBinding = activity.kind === SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT
    ? {
        kind: 'participant',
        actorUserId: activity.actorUserId?.trim() || null,
      }
    : {
        kind: 'owner',
        actorUserId: null,
      };
  const incomingSessionActor: TreeSessionActorBinding = normalizedIncoming.kind === 'participant'
    && !normalizedIncoming.actorUserId
    && opts.hasHumanParticipant === false
    ? { kind: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER }
    : normalizedIncoming;
  const incomingHasHumanParticipant = normalizedIncoming.kind === 'participant'
    && normalizedIncoming.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER
    && opts.hasHumanParticipant !== false;

  const incomingHash = incomingAuthority ? sha256Hex(incomingAuthority) : null;
  const incomingInvalidParticipant = normalizedIncoming.kind === 'participant'
    && (!normalizedIncoming.actorUserId || !incomingAuthority);
  const explicitConflict = opts.conflict === true;
  const conflictHashesFromOpts = (opts.conflictRevokeHashes ?? [])
    .map((hash) => [hash, currentLinkGeneration] as [string, number | undefined]);

  if (existing) {
    pruneInactiveOtherSessions(existing, sessionName);
    if (opts.supersededHashes?.length) {
      for (const hash of opts.supersededHashes) {
        recordSupersededHash(existing.supersededTokenHashes, hash);
      }
    }
    const otherActiveExists = [...existing.activeSessions].some((name) => name !== sessionName);
    const sameSenderAsTree = !explicitConflict
      && existing.kind !== 'mixed'
      && sameStableSender(existing, normalizedIncoming);
    const currentActorOnSameSession = existing.activeSessions.has(sessionName)
      ? existing.sessionActors.get(sessionName)
      : undefined;
    const sameSessionConflict = Boolean(
      currentActorOnSameSession
      && !sameStableSender(currentActorOnSameSession, normalizedIncoming),
    );
    const existingMixedSticky = existing.kind === 'mixed' && (otherActiveExists || existing.activeSessions.has(sessionName));
    const conflictsWithOther = otherActiveExists && hasOtherActiveConflictingSession(existing, sessionName, normalizedIncoming);
    const incomingIsStaleSuperseded = Boolean(incomingHash && existing.supersededTokenHashes.has(incomingHash));
    const canRecoverNonHumanMixedToOwner = !explicitConflict
      && !incomingIsStaleSuperseded
      && normalizedIncoming.kind === 'owner'
      && Boolean(incomingAuthority)
      && existing.kind === 'mixed'
      && existing.hasHumanParticipant !== true
      && !conflictsWithOther
      && (!existing.activeSessions.has(sessionName) || currentActorOnSameSession?.kind === 'owner');

    if (explicitConflict || incomingInvalidParticipant || (existingMixedSticky && !canRecoverNonHumanMixedToOwner) || conflictsWithOther || sameSessionConflict) {
      const generation = ++globalTreeGeneration;
      const activeSessions = existing.activeSessions;
      if (markActive) activeSessions.add(sessionName);
      const sessionActors = existing.sessionActors;
      sessionActors.set(sessionName, incomingSessionActor);
      flushConflictRevokeHashes(
        rootSessionName,
        existing.supersededTokenHashes,
        existing.pendingRevokeHashes,
        currentLinkGeneration,
        [
          [existing.tokenHash, existing.linkGeneration],
          [incomingHash, currentLinkGeneration],
          ...conflictHashesFromOpts,
        ],
      );
      const preservePureExternalCli = opts.pureExternalCli === true
        && !explicitConflict
        && !incomingHash
        && existing.kind === 'mixed'
        && existing.pureExternalCli === true
        && !conflictsWithOther
        && !sameSessionConflict
        && ![...sessionActors.values()].some((a) => a.kind !== 'participant' || a.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER);
      const nextMixedHasHumanParticipant = !preservePureExternalCli && (
        incomingHasHumanParticipant
        || [...sessionActors.values()].some(bindingHasHumanParticipant)
        || (existing.hasHumanParticipant === true && (otherActiveExists || existing.activeSessions.has(sessionName)))
      );
      const nextMixedActor = preservePureExternalCli
        ? IMCODES_EXTERNAL_CLI_SENDER
        : normalizedIncoming.kind === 'participant'
          ? (normalizedIncoming.actorUserId === IMCODES_EXTERNAL_CLI_SENDER
              ? (existing.actorUserId && existing.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER
                  ? existing.actorUserId
                  : AMBIGUOUS_TREE_PARTICIPANT_ACTOR)
              : normalizedIncoming.actorUserId)
          : existing.actorUserId;
      if (nextMixedHasHumanParticipant) {
        purgeOwnerGrantLineageForTree(rootSessionName);
      }
      treeAuthorities.set(rootSessionName, {
        rootSessionName,
        generation,
        kind: 'mixed',
        actorUserId: nextMixedActor,
        authority: null,
        ...(preservePureExternalCli ? { pureExternalCli: true } : {}),
        hasHumanParticipant: nextMixedHasHumanParticipant,
        tokenHash: null,
        tokenIssueSeq: Math.max(existing.tokenIssueSeq, incomingIssueSeq),
        linkGeneration: currentLinkGeneration,
        activeSessions,
        sessionActors,
        supersededTokenHashes: existing.supersededTokenHashes,
        pendingRevokeHashes: existing.pendingRevokeHashes,
        updatedAt: now,
      });
      return generation;
    }

    if (incomingHash && existing.supersededTokenHashes.has(incomingHash)) {
      if (sameSenderAsTree && markActive) {
        existing.activeSessions.add(sessionName);
      }
      return existing.generation;
    }

    if (sameSenderAsTree) {
      if (markActive) existing.activeSessions.add(sessionName);
      if (incomingHash && incomingHash !== existing.tokenHash) {
        if (existing.tokenHash && incomingIssueSeq < existing.tokenIssueSeq) {
          // Out-of-order delayed admission (e.g. an older SDK active-turn append completing AFTER
          // another sub-session already advanced the tree to a newer token) must NEVER regress the tree.
          recordSupersededHash(existing.supersededTokenHashes, incomingHash);
          existing.sessionActors.set(sessionName, {
            kind: existing.kind === 'participant' ? 'participant' : 'owner',
            actorUserId: existing.actorUserId,
          });
          existing.updatedAt = now;
          return existing.generation;
        }
        recordSupersededHash(existing.supersededTokenHashes, existing.tokenHash);
        existing.generation = ++globalTreeGeneration;
        existing.authority = incomingAuthority;
        existing.tokenHash = incomingHash;
        existing.tokenIssueSeq = incomingIssueSeq;
        existing.linkGeneration = currentLinkGeneration;
        delete existing.ownerRefreshState;
        delete existing.ownerRefreshReason;
        delete existing.ownerRefreshStaleHash;
        delete existing.ownerRefreshSessionName;
        delete existing.ownerRefreshIdentity;
        if (existing.kind === 'owner' && !hasParticipantWindowInTree(rootSessionName)) {
          recordOwnerGrantLineage(rootSessionName, incomingHash, incomingIssueSeq, currentLinkGeneration);
        }
      } else if (incomingAuthority && !existing.authority) {
        existing.authority = incomingAuthority;
        existing.tokenHash = incomingHash;
        existing.tokenIssueSeq = incomingIssueSeq;
        existing.linkGeneration = currentLinkGeneration;
        delete existing.ownerRefreshState;
        delete existing.ownerRefreshReason;
        delete existing.ownerRefreshStaleHash;
        delete existing.ownerRefreshSessionName;
        delete existing.ownerRefreshIdentity;
        if (existing.kind === 'owner' && !hasParticipantWindowInTree(rootSessionName)) {
          recordOwnerGrantLineage(rootSessionName, incomingHash, incomingIssueSeq, currentLinkGeneration);
        }
      }
      existing.sessionActors.set(sessionName, normalizedIncoming);
      if (existing.pendingRevokeHashes.size > 0) {
        flushConflictRevokeHashes(
          rootSessionName,
          existing.supersededTokenHashes,
          existing.pendingRevokeHashes,
          currentLinkGeneration,
          [],
        );
      }
      existing.updatedAt = now;
      return existing.generation;
    }
  }

  const activeSessions = existing?.activeSessions ?? new Set<string>();
  const sessionActors = existing?.sessionActors ?? new Map<string, TreeSessionActorBinding>();
  const supersededTokenHashes = existing?.supersededTokenHashes ?? new Set<string>();
  const pendingRevokeHashes = existing?.pendingRevokeHashes ?? new Map<string, number | undefined>();
  if (opts.supersededHashes?.length) {
    for (const hash of opts.supersededHashes) {
      recordSupersededHash(supersededTokenHashes, hash);
    }
  }
  if (existing && (existing.tokenHash || pendingRevokeHashes.size > 0)) {
    flushConflictRevokeHashes(
      rootSessionName,
      supersededTokenHashes,
      pendingRevokeHashes,
      currentLinkGeneration,
      existing.tokenHash ? [[existing.tokenHash, existing.linkGeneration]] : [],
    );
  }
  if (markActive) activeSessions.add(sessionName);
  sessionActors.set(sessionName, incomingSessionActor);

  if (explicitConflict || incomingInvalidParticipant || (incomingHash && supersededTokenHashes.has(incomingHash))) {
    const generation = ++globalTreeGeneration;
    flushConflictRevokeHashes(
      rootSessionName,
      supersededTokenHashes,
      pendingRevokeHashes,
      currentLinkGeneration,
      [
        [existing?.tokenHash, existing?.linkGeneration],
        [incomingHash, currentLinkGeneration],
        ...conflictHashesFromOpts,
      ],
    );
    const freshPureExternalCli = opts.pureExternalCli === true
      && !explicitConflict
      && !incomingHash
      && (!existing || (existing.kind === 'mixed' && existing.pureExternalCli === true))
      && normalizedIncoming.kind === 'participant'
      && normalizedIncoming.actorUserId === IMCODES_EXTERNAL_CLI_SENDER
      && ![...sessionActors.values()].some((a) => a.kind !== 'participant' || a.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER);
    const otherActiveAfterAdd = [...activeSessions].some((name) => name !== sessionName);
    const freshMixedHasHumanParticipant = !freshPureExternalCli && (
      incomingHasHumanParticipant
      || [...sessionActors.values()].some(bindingHasHumanParticipant)
      || Boolean(existing?.hasHumanParticipant && (otherActiveAfterAdd || existing.activeSessions.has(sessionName)))
    );
    const mixedActor = freshPureExternalCli
      ? IMCODES_EXTERNAL_CLI_SENDER
      : (normalizedIncoming.actorUserId === IMCODES_EXTERNAL_CLI_SENDER
          ? (existing?.actorUserId && existing.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER
              ? existing.actorUserId
              : AMBIGUOUS_TREE_PARTICIPANT_ACTOR)
          : normalizedIncoming.actorUserId);
    if (freshMixedHasHumanParticipant) {
      purgeOwnerGrantLineageForTree(rootSessionName);
    }
    treeAuthorities.set(rootSessionName, {
      rootSessionName,
      generation,
      kind: 'mixed',
      actorUserId: mixedActor,
      authority: null,
      ...(freshPureExternalCli ? { pureExternalCli: true } : {}),
      hasHumanParticipant: freshMixedHasHumanParticipant,
      tokenHash: null,
      tokenIssueSeq: Math.max(existing?.tokenIssueSeq ?? 0, incomingIssueSeq),
      linkGeneration: currentLinkGeneration,
      activeSessions,
      sessionActors,
      supersededTokenHashes,
      pendingRevokeHashes,
      updatedAt: now,
    });
    return generation;
  }

  if (normalizedIncoming.kind === 'participant') {
    purgeOwnerGrantLineageForTree(rootSessionName);
    const generation = ++globalTreeGeneration;
    treeAuthorities.set(rootSessionName, {
      rootSessionName,
      generation,
      kind: 'participant',
      actorUserId: normalizedIncoming.actorUserId,
      authority: incomingAuthority,
      hasHumanParticipant: incomingHasHumanParticipant,
      tokenHash: sha256Hex(incomingAuthority!),
      tokenIssueSeq: incomingIssueSeq,
      linkGeneration: currentLinkGeneration,
      activeSessions,
      sessionActors,
      supersededTokenHashes,
      pendingRevokeHashes,
      updatedAt: now,
    });
    return generation;
  }

  const generation = ++globalTreeGeneration;
  if (incomingHash && !hasParticipantWindowInTree(rootSessionName)) {
    recordOwnerGrantLineage(rootSessionName, incomingHash, incomingIssueSeq, currentLinkGeneration);
  }
  treeAuthorities.set(rootSessionName, {
    rootSessionName,
    generation,
    kind: 'owner',
    actorUserId: null,
    authority: incomingAuthority,
    hasHumanParticipant: false,
    tokenHash: incomingAuthority ? sha256Hex(incomingAuthority) : null,
    tokenIssueSeq: incomingIssueSeq,
    linkGeneration: currentLinkGeneration,
    activeSessions,
    sessionActors,
    supersededTokenHashes,
    pendingRevokeHashes,
    updatedAt: now,
  });
  return generation;
}

export function markTreeSessionActive(sessionName: string, now = Date.now()): void {
  const rootSessionName = resolveDaemonRootSessionName(sessionName);
  const entry = treeAuthorities.get(rootSessionName);
  if (!entry) return;
  entry.activeSessions.add(sessionName);
  entry.updatedAt = now;
}

const rootTreeIdleListeners = new Map<string, Set<() => void>>();
const reservedRootTurns = new Map<string, Set<string>>();
const queuedTreeTurnProbes = new Set<(rootSessionName: string) => boolean>();

function notifyRootTreeIdleListeners(rootSessionName: string): void {
  const listeners = rootTreeIdleListeners.get(rootSessionName);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Best-effort turn-idle wakeup.
    }
  }
}

export function registerQueuedTreeTurnProbe(probe: (rootSessionName: string) => boolean): () => void {
  queuedTreeTurnProbes.add(probe);
  return () => {
    queuedTreeTurnProbes.delete(probe);
  };
}

function hasQueuedTreeTurn(rootSessionName: string): boolean {
  for (const probe of queuedTreeTurnProbes) {
    try {
      if (probe(rootSessionName)) return true;
    } catch {
      // Ignore failing diagnostic probes.
    }
  }
  return false;
}

export function isRootTreeTurnActive(sessionName: string): boolean {
  const rootSessionName = resolveDaemonRootSessionName(sessionName);
  const entry = treeAuthorities.get(rootSessionName);
  return Boolean(entry && entry.activeSessions.size > 0);
}

export function isRootTreeTurnBusy(sessionName: string): boolean {
  const rootSessionName = resolveDaemonRootSessionName(sessionName);
  if (isRootTreeTurnActive(rootSessionName)) return true;
  if ((reservedRootTurns.get(rootSessionName)?.size ?? 0) > 0) return true;
  return hasQueuedTreeTurn(rootSessionName);
}

export function isRootTreeRuntimeOrQueuedBusy(sessionName: string): boolean {
  const rootSessionName = resolveDaemonRootSessionName(sessionName);
  return isRootTreeTurnActive(rootSessionName) || hasQueuedTreeTurn(rootSessionName);
}

export function reserveRootTreeTurn(sessionName: string, reservationId: string): void {
  const rootSessionName = resolveDaemonRootSessionName(sessionName);
  let set = reservedRootTurns.get(rootSessionName);
  if (!set) {
    set = new Set();
    reservedRootTurns.set(rootSessionName, set);
  }
  set.add(reservationId);
}

export function releaseRootTreeTurn(sessionName: string, reservationId: string): void {
  const rootSessionName = resolveDaemonRootSessionName(sessionName);
  const set = reservedRootTurns.get(rootSessionName);
  if (set) {
    set.delete(reservationId);
    if (set.size === 0) reservedRootTurns.delete(rootSessionName);
  }
  if (!isRootTreeTurnBusy(rootSessionName)) {
    queueMicrotask(() => notifyRootTreeIdleListeners(rootSessionName));
  }
}

export function clearAllReservedRootTreeTurns(): void {
  const roots = [...reservedRootTurns.keys()];
  reservedRootTurns.clear();
  for (const rootSessionName of roots) {
    notifyRootTreeIdleListeners(rootSessionName);
  }
}

export function notifyRootTreeBusyReleased(sessionName: string): void {
  const rootSessionName = resolveDaemonRootSessionName(sessionName);
  queueMicrotask(() => {
    notifyRootTreeIdleListeners(rootSessionName);
  });
}

export function onRootTreeIdle(sessionName: string, listener: () => void): () => void {
  const rootSessionName = resolveDaemonRootSessionName(sessionName);
  let set = rootTreeIdleListeners.get(rootSessionName);
  if (!set) {
    set = new Set();
    rootTreeIdleListeners.set(rootSessionName, set);
  }
  set.add(listener);
  return () => {
    const cur = rootTreeIdleListeners.get(rootSessionName);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) rootTreeIdleListeners.delete(rootSessionName);
  };
}

export function markTreeSessionIdle(sessionName: string, now = Date.now()): void {
  const rootSessionName = resolveDaemonRootSessionName(sessionName);
  const entry = treeAuthorities.get(rootSessionName);
  if (!entry) {
    queueMicrotask(() => notifyRootTreeIdleListeners(rootSessionName));
    return;
  }
  entry.activeSessions.delete(sessionName);
  entry.sessionActors.delete(sessionName);
  entry.updatedAt = now;
  const expectedTokenHash = entry.tokenHash;
  const expectedGeneration = entry.generation;
  const becameIdle = entry.activeSessions.size === 0;
  queueMicrotask(() => {
    maybeRevokeIdleTreeAuthority(rootSessionName, expectedTokenHash, expectedGeneration);
    if (becameIdle || !treeAuthorities.get(rootSessionName)?.activeSessions.size) {
      notifyRootTreeIdleListeners(rootSessionName);
    }
  });
}

/**
 * Clean up `target` from tree `activeSessions` ONLY if the session has no active local or queued work
 * (e.g. a failed/skipped task-pair dispatch). Keeps delivered or active turns bound until idle.
 */
export function markTreeSessionIdleIfInactive(sessionName: string, now = Date.now()): void {
  if (isSessionItselfActive(sessionName)) return;
  markTreeSessionIdle(sessionName, now);
}

export function readActiveTreeAuthorityForSession(
  sessionName: string,
): {
  kind: 'owner' | 'participant' | 'mixed';
  actorUserId: string | null;
  authority: string | null;
  rootSessionName: string;
  generation: number;
  pureExternalCli?: boolean;
  hasHumanParticipant?: boolean;
  ownerRefreshState?: 'pending' | 'denied';
  ownerRefreshReason?: string | null;
  ownerRefreshSessionName?: string | null;
  ownerRefreshIdentity?: RuntimeIdentity | null;
  activeSessionCount: number;
} | null {
  const rootSessionName = resolveDaemonRootSessionName(sessionName);
  const entry = treeAuthorities.get(rootSessionName);
  if (!entry) return null;
  return {
    kind: entry.kind,
    actorUserId: entry.actorUserId,
    authority: entry.authority,
    rootSessionName: entry.rootSessionName,
    generation: entry.generation,
    ...(entry.pureExternalCli ? { pureExternalCli: true } : {}),
    ...(entry.hasHumanParticipant !== undefined ? { hasHumanParticipant: entry.hasHumanParticipant } : {}),
    ...(entry.ownerRefreshState ? { ownerRefreshState: entry.ownerRefreshState } : {}),
    ...(entry.ownerRefreshReason !== undefined ? { ownerRefreshReason: entry.ownerRefreshReason } : {}),
    ...(entry.ownerRefreshSessionName !== undefined ? { ownerRefreshSessionName: entry.ownerRefreshSessionName } : {}),
    ...(entry.ownerRefreshIdentity !== undefined ? { ownerRefreshIdentity: entry.ownerRefreshIdentity } : {}),
    activeSessionCount: entry.activeSessions.size,
  };
}

export function readTreeSessionActorsForTests(sessionName: string): TreeSessionActorBinding[] {
  const rootSessionName = resolveDaemonRootSessionName(sessionName);
  const entry = treeAuthorities.get(rootSessionName);
  return entry ? [...entry.sessionActors.values()] : [];
}

type RuntimeIdentity = { sessionInstanceId: string; runtimeEpoch: string };
type Window = {
  /** null when the session record carried no runtime identity: every read then fails closed. */
  identity: RuntimeIdentity | null;
  /** The owner (or any non-participant source) fed this session during the window. */
  owner: boolean;
  /** Distinct participant users that fed this session during the window. */
  participants: Set<string>;
  /** Latest server-minted token of the (single) participant; the server re-verifies it on every use. */
  authority: string | null;
  /** Latest server-minted owner-turn authority token when only authenticated owner activity ran in this window. */
  ownerAuthority: string | null;
  treeGeneration: number | null;
  activityEpoch: number;
  lastActivityAt: number;
  turns: number;
  undelivered: number;
};

const windows = new Map<string, Window>();

export const PROCESS_SHARED_MACHINE_WINDOW_QUIET_MS = 10 * 60 * 1000;

function sameIdentity(a: RuntimeIdentity | null, b: RuntimeIdentity | null): boolean {
  return !!a && !!b && a.sessionInstanceId === b.sessionInstanceId && a.runtimeEpoch === b.runtimeEpoch;
}

function quietAndIdle(window: Window, now: number, sessionRunning: boolean): boolean {
  return !sessionRunning && now - window.lastActivityAt >= PROCESS_SHARED_MACHINE_WINDOW_QUIET_MS;
}

export interface ProcessSharedMachineBinding {
  typed(at?: number): void;
  settle(): void;
}

const NO_BINDING: ProcessSharedMachineBinding = { typed() { /* not a turn */ }, settle() { /* not a turn */ } };

/** Record who just fed a process session. Runs per keystroke: a Map lookup, no I/O. */
export function bindProcessSharedMachineActivity(
  sessionName: string,
  identity: RuntimeIdentity | null,
  activity: SharedMachineActivity,
  opts: {
    now?: number;
    sessionRunning?: boolean;
    startsTurn?: boolean;
    issueSeq?: number;
  } = {},
): ProcessSharedMachineBinding {
  const now = opts.now ?? Date.now();
  clearIdleGuardTimer(sessionName);
  let window = windows.get(sessionName);
  if (window && window.identity && identity && !sameIdentity(window.identity, identity)) window = undefined;
  if (window && quietAndIdle(window, now, opts.sessionRunning ?? false)) window = undefined;
  if (!window) {
    window = {
      identity,
      owner: false,
      participants: new Set(),
      authority: null,
      ownerAuthority: null,
      treeGeneration: null,
      activityEpoch: ++globalActivityEpoch,
      lastActivityAt: now,
      turns: opts.sessionRunning ? 1 : 0,
      undelivered: 0,
    };
    windows.set(sessionName, window);
  }
  window.lastActivityAt = now;
  window.activityEpoch = ++globalActivityEpoch;
  const startsTurn = opts.startsTurn ?? true;
  if (startsTurn) {
    window.turns += 1;
    window.undelivered += 1;
  }
  const priorWindowAuthorityHash = window.authority ? sha256Hex(window.authority) : null;
  const priorWindowOwnerAuthorityHash = window.ownerAuthority ? sha256Hex(window.ownerAuthority) : null;
  const incomingAuthorityHash = activity.authority ? sha256Hex(activity.authority) : null;
  if (!identity) window.identity = null;
  if (activity.kind === SHARED_MACHINE_ACTIVITY_KIND.OWNER) {
    window.owner = true;
    const rootTree = treeAuthorities.get(resolveDaemonRootSessionName(sessionName));
    if (incomingAuthorityHash && rootTree?.supersededTokenHashes.has(incomingAuthorityHash)) {
      window.ownerAuthority = rootTree.kind === 'owner' ? rootTree.authority : null;
    } else {
      window.ownerAuthority = activity.authority ?? null;
    }
  } else {
    window.participants.add(activity.actorUserId);
    window.ownerAuthority = null;
    if (activity.authority) window.authority = activity.authority;
    if (activity.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER) {
      purgeOwnerGrantLineageForTree(resolveDaemonRootSessionName(sessionName));
    }
  }
  const pureExternalCliWindow = window.participants.size === 1
    && window.participants.has(IMCODES_EXTERNAL_CLI_SENDER)
    && !window.owner
    && !window.authority
    && !priorWindowAuthorityHash
    && !priorWindowOwnerAuthorityHash
    && !incomingAuthorityHash;
  const windowHasHumanParticipant = [...window.participants].some((id) => id !== IMCODES_EXTERNAL_CLI_SENDER);
  const hasConflictInWindow = window.participants.size > 0 && (window.owner || window.participants.size > 1 || !window.authority);
  const conflictRevokeHashes = hasConflictInWindow
    ? [...new Set([priorWindowAuthorityHash, priorWindowOwnerAuthorityHash, incomingAuthorityHash].filter((hash): hash is string => Boolean(hash)))]
    : undefined;
  if (startsTurn || activity.authority || hasConflictInWindow) {
    const treeActivity: SharedMachineActivity = hasConflictInWindow && !pureExternalCliWindow
      ? {
          kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT,
          actorUserId: !windowHasHumanParticipant ? IMCODES_EXTERNAL_CLI_SENDER : '',
        }
      : activity;
    window.treeGeneration = bindTreeTurnAuthority(sessionName, treeActivity, {
      now,
      markActive: startsTurn || hasConflictInWindow,
      ...(opts.issueSeq !== undefined ? { issueSeq: opts.issueSeq } : {}),
      ...(hasConflictInWindow
        ? {
            conflict: !pureExternalCliWindow,
            ...(pureExternalCliWindow ? { pureExternalCli: true } : {}),
            ...(!windowHasHumanParticipant ? { hasHumanParticipant: false } : {}),
            conflictRevokeHashes,
          }
        : {}),
    });
  }
  if (!startsTurn) return NO_BINDING;
  const bound = window;
  let pending = true;
  return {
    typed(at = Date.now()) {
      if (!pending) return;
      pending = false;
      if (windows.get(sessionName) !== bound || bound.undelivered <= 0) return;
      bound.undelivered -= 1;
      bound.lastActivityAt = at;
      bound.activityEpoch = ++globalActivityEpoch;
      clearIdleGuardTimer(sessionName);
    },
    settle() {
      if (!pending) return;
      pending = false;
      if (windows.get(sessionName) !== bound || bound.undelivered <= 0) return;
      bound.undelivered -= 1;
      bound.turns = Math.max(0, bound.turns - 1);
      if (bound.turns === 0) {
        clearIdleGuardTimer(sessionName);
        if (windows.get(sessionName) === bound) windows.delete(sessionName);
        markTreeSessionIdleIfInactive(sessionName);
      }
    },
  };
}

export function bindProcessSharedMachineCommand(
  sessionName: string,
  record: { sessionInstanceId?: string; runtimeEpoch?: string; state?: string } | undefined,
  cmd: Record<string, unknown>,
  now?: number,
  issueSeq?: number,
): ProcessSharedMachineBinding {
  const identity = record?.sessionInstanceId && record.runtimeEpoch
    ? { sessionInstanceId: record.sessionInstanceId, runtimeEpoch: record.runtimeEpoch }
    : null;
  const actor = cmd.sharedActor && typeof cmd.sharedActor === 'object'
    ? cmd.sharedActor as Partial<SharedActorEnvelope>
    : undefined;
  const authority = typeof cmd.sharedMachineAuthority === 'string' && cmd.sharedMachineAuthority.trim()
    ? cmd.sharedMachineAuthority.trim()
    : undefined;
  const ownerAuthority = typeof cmd[OWNER_MACHINE_AUTHORITY_FIELD] === 'string' && String(cmd[OWNER_MACHINE_AUTHORITY_FIELD]).trim()
    ? String(cmd[OWNER_MACHINE_AUTHORITY_FIELD]).trim()
    : undefined;
  const activity: SharedMachineActivity = actor?.effectiveActorRole === 'participant'
    ? {
        kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT,
        actorUserId: typeof actor.actorUserId === 'string' ? actor.actorUserId : '',
        authority,
      }
    : {
        kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER,
        ...(ownerAuthority ? { authority: ownerAuthority } : {}),
      };
  const startsTurn = cmd.type === DAEMON_COMMAND_TYPES.SESSION_INPUT
    ? typeof cmd.data === 'string' && /[\r\n]/.test(cmd.data)
    : true;
  return bindProcessSharedMachineActivity(sessionName, identity, activity, {
    startsTurn,
    sessionRunning: record?.state === 'running',
    ...(now === undefined ? {} : { now }),
    ...(issueSeq === undefined ? {} : { issueSeq }),
  });
}

export const PROCESS_SHARED_MACHINE_IDLE_GUARD_MS = 1_500;

export interface ReleaseProcessSharedMachineAuthorityOptions {
  now?: number;
  /** Completion epoch snapshot captured at timer/completion start (`null` = no active window at start). */
  expectedActivityEpoch?: number | null;
  /** Terminate/error settlement: immediately clear local process window and tree active marker. */
  forceSettle?: boolean;
}

export function readProcessSharedMachineActivityEpoch(sessionName: string): number | null {
  return windows.get(sessionName)?.activityEpoch ?? null;
}

const timelineEventActivityEpochs = new WeakMap<object, number | null>();

export function recordTimelineEventActivityEpoch(event: object, activityEpoch: number | null): void {
  timelineEventActivityEpochs.set(event, activityEpoch);
}

export function readTimelineEventActivityEpoch(event: object): number | null | undefined {
  return timelineEventActivityEpochs.get(event);
}

export function releaseProcessSharedMachineAuthority(
  sessionName: string,
  nowOrOptions: number | ReleaseProcessSharedMachineAuthorityOptions = Date.now(),
): void {
  const opts: ReleaseProcessSharedMachineAuthorityOptions = typeof nowOrOptions === 'number'
    ? { now: nowOrOptions }
    : nowOrOptions;
  const now = opts.now ?? Date.now();
  const window = windows.get(sessionName);

  if (opts.forceSettle) {
    clearIdleGuardTimer(sessionName);
    windows.delete(sessionName);
    markTreeSessionIdle(sessionName, now);
    return;
  }

  if (window) {
    if (opts.expectedActivityEpoch !== undefined) {
      if (opts.expectedActivityEpoch === null || window.activityEpoch !== opts.expectedActivityEpoch) {
        return; // Stale idle edge from an empty pre-window timer or earlier activity epoch must never affect a newer turn.
      }
    } else {
      const elapsed = now - window.lastActivityAt;
      if (elapsed < PROCESS_SHARED_MACHINE_IDLE_GUARD_MS) {
        clearIdleGuardTimer(sessionName);
        const expectedEpoch = window.activityEpoch;
        const delayMs = Math.max(1, PROCESS_SHARED_MACHINE_IDLE_GUARD_MS - elapsed + 5);
        const timer = setTimeout(() => {
          idleGuardTimers.delete(sessionName);
          const live = windows.get(sessionName);
          if (!live || live !== window || live.activityEpoch !== expectedEpoch) return;
          if (getSession(sessionName)?.state === 'running') return;
          releaseProcessSharedMachineAuthority(sessionName, { now: Date.now(), expectedActivityEpoch: expectedEpoch });
        }, delayMs);
        timer.unref?.();
        idleGuardTimers.set(sessionName, timer);
        return;
      }
    }
    if (window.undelivered > 0 && window.turns - window.undelivered <= 0) return;
    if (window.turns > 1) {
      window.turns -= 1;
      window.owner = false;
      if (window.participants.size > 0) window.ownerAuthority = null;
      window.lastActivityAt = now;
      window.activityEpoch = ++globalActivityEpoch;
      clearIdleGuardTimer(sessionName);
      return;
    }
    clearIdleGuardTimer(sessionName);
    windows.delete(sessionName);
  }
  markTreeSessionIdle(sessionName, now);
}

/**
 * Clean up authority state at explicit session removal (`removeSession` / `stopProject` /
 * `dropLocalSession` / fresh session replace).
 * - Pure `owner` root removal (with no participant window in the tree) revokes only that root's
 *   tree authority & `pendingRevokeHashes` via the retained revoke outbox without disturbing other roots.
 * - `participant` / `mixed` trees (or trees with an active participant window) defer strictly to
 *   `maybeRevokeIdleTreeAuthority` so surviving/unclosed child sessions never lose their fail-closed
 *   provenance until all active descendants settle.
 * - Removing only a child sub-session settles that child while leaving pure-owner root authority
 *   intact, and lets participant/mixed trees idle-revoke once all sessions settle.
 */
export function cleanupSessionSharedMachineAuthorityOnRemoval(
  sessionName: string,
  now = Date.now(),
): void {
  clearIdleGuardTimer(sessionName);
  windows.delete(sessionName);

  const directRootEntry = treeAuthorities.get(sessionName);
  if (directRootEntry) {
    purgeOwnerGrantLineageForTree(sessionName);
    directRootEntry.activeSessions.delete(sessionName);
    directRootEntry.sessionActors.delete(sessionName);
    directRootEntry.updatedAt = now;
    if (directRootEntry.kind === 'owner' && !hasParticipantWindowInTree(sessionName)) {
      revokeTreeAuthorityEntry(sessionName, directRootEntry);
    } else {
      maybeRevokeIdleTreeAuthority(sessionName, directRootEntry.tokenHash, directRootEntry.generation);
    }
    return;
  }

  for (const [rootSessionName, entry] of [...treeAuthorities.entries()]) {
    const isDescendant = entry.activeSessions.has(sessionName)
      || entry.sessionActors.has(sessionName)
      || resolveDaemonRootSessionName(sessionName) === rootSessionName;
    if (!isDescendant) continue;
    entry.activeSessions.delete(sessionName);
    entry.sessionActors.delete(sessionName);
    entry.updatedAt = now;
    maybeRevokeIdleTreeAuthority(rootSessionName, entry.tokenHash, entry.generation);
  }
}

// Guard with Object.keys so partial vi.mock('../store/session-store.js') factories without
// onSessionRemoved never trip Vitest's missing-export Proxy trap at module load time.
if (Object.keys(sessionStore).includes('onSessionRemoved') && typeof sessionStore.onSessionRemoved === 'function') {
  sessionStore.onSessionRemoved((sessionName) => {
    cleanupSessionSharedMachineAuthorityOnRemoval(sessionName);
  });
}

/**
 * Scrub all pure-RAM turn grants and tree authorities on ServerLink disconnect.
 * Active participant contexts keep their participant provenance with `authority = null`
 * (fail closed) until their turns finish so in-flight turns cannot downgrade to owner.
 */
export function clearAllDaemonTurnAuthoritiesOnDisconnect(hooks?: {
  scrubTransportRuntimes?: () => void;
  scrubResendQueues?: () => void;
  clearTaskPairAuthorities?: () => void;
  scrubQueueStore?: () => void;
}): void {
  globalTurnAuthorityDisconnectGeneration += 1;
  inflightOwnerAuthorityRefreshes.clear();
  for (const timer of idleGuardTimers.values()) clearTimeout(timer);
  idleGuardTimers.clear();

  for (const [sessionName, window] of [...windows.entries()]) {
    if (window.participants.size > 0 && (window.turns > 0 || getSession(sessionName)?.state === 'running')) {
      window.authority = null;
      window.ownerAuthority = null;
      window.treeGeneration = null;
    } else {
      windows.delete(sessionName);
    }
  }

  const currentLinkGeneration = getActiveServerLink()?.getConnectionGeneration?.();
  for (const [hash, item] of [...pendingIdleRevokeHashes.entries()]) {
    if (
      item.linkGeneration !== undefined
      && currentLinkGeneration !== undefined
      && item.linkGeneration !== currentLinkGeneration
    ) {
      pendingIdleRevokeHashes.delete(hash);
    }
  }

  for (const [rootSessionName, entry] of [...treeAuthorities.entries()]) {
    for (const [hash, linkGen] of entry.pendingRevokeHashes) {
      if (
        linkGen === undefined
        || currentLinkGeneration === undefined
        || linkGen === currentLinkGeneration
      ) {
        recordIdleRevokeFallback(rootSessionName, hash, linkGen);
      }
    }
    entry.pendingRevokeHashes.clear();
    const preserveOwnerRefreshLock = Boolean(
      entry.kind === 'owner'
      && (entry.ownerRefreshState === 'pending' || entry.ownerRefreshState === 'denied')
      && doesOwnerRefreshTreePersistAcrossDisconnect(rootSessionName, entry),
    );
    if ((entry.kind === 'owner' && !preserveOwnerRefreshLock) || (!preserveOwnerRefreshLock && !isAnyTreeSessionStillActive(rootSessionName, entry))) {
      treeAuthorities.delete(rootSessionName);
      if (!preserveOwnerRefreshLock) {
        purgeOwnerGrantLineageForTree(rootSessionName);
      }
    } else if (preserveOwnerRefreshLock) {
      entry.authority = null;
      entry.tokenHash = null;
      entry.linkGeneration = undefined;
      if (entry.ownerRefreshState === 'pending') {
        entry.ownerRefreshState = 'denied';
        entry.ownerRefreshReason = 'ws_disconnected';
      }
      entry.generation = ++globalTreeGeneration;
      entry.updatedAt = Date.now();
    } else {
      entry.authority = null;
      entry.tokenHash = null;
      entry.linkGeneration = undefined;
    }
  }

  hooks?.scrubTransportRuntimes?.();
  hooks?.scrubResendQueues?.();
  (hooks?.scrubQueueStore ?? scrubLoadedTransportQueueMemoryAuthorities)();
  hooks?.clearTaskPairAuthorities?.();
  clearAllReservedRootTreeTurns();
}

export interface CanonicalRuntimeAuthorityAdapter {
  sending?: boolean;
  activeDispatchEntries?: ReadonlyArray<{ sharedActor?: { effectiveActorRole?: string; actorUserId?: string } }>;
  getTurnOriginSummary?: () => SdkTurnOriginSummary;
  requiresSharedMachineAuthority?: () => boolean;
  getActiveSharedMachineAuthority?: () => string | null;
  getActiveOwnerMachineAuthority?: () => string | null;
  activeTurnParticipantUserIds?: () => string[];
  getActiveTreeGeneration?: () => number | null;
}

export interface CanonicalTurnAuthorityResolution {
  required: boolean;
  isParticipantScoped: boolean;
  actorKind?: SharedMachineAuthorityActorKind;
  actorUserId: string | null;
  authority: string | null;
  pureExternalCli?: boolean;
  hasHumanParticipant?: boolean;
}

export const AMBIGUOUS_TREE_PARTICIPANT_ACTOR = 'participant';

type LocalTurnAuthorityView =
  | { state: 'none' }
  | { state: 'mixed'; actorUserId: string; pureExternalCli?: boolean; hasHumanParticipant?: boolean }
  | {
      state: 'participant';
      actorUserId: string | null;
      authority: string | null;
      treeGeneration: number | null;
      hasHumanParticipant?: boolean;
    }
  | {
      state: 'owner';
      authority: string | null;
      treeGeneration: number | null;
    };

function readLocalTurnAuthorityView(input: {
  sessionName: string;
  identity: RuntimeIdentity | null;
  sessionRunning: boolean;
  now: number;
  runtime?: CanonicalRuntimeAuthorityAdapter | null;
}): LocalTurnAuthorityView {
  if (input.runtime) {
    const rt = input.runtime;
    const localTreeGen = rt.getActiveTreeGeneration?.() ?? null;
    const hasDispatchEntries = (rt.activeDispatchEntries?.length ?? 0) > 0;
    if (rt.getTurnOriginSummary) {
      const summary = rt.getTurnOriginSummary();
      if (summary.state === 'mixed') {
        return {
          state: 'mixed',
          actorUserId: summary.actorUserId ?? AMBIGUOUS_TREE_PARTICIPANT_ACTOR,
          ...(summary.pureExternalCli ? { pureExternalCli: true } : {}),
          ...(summary.pureExternalCli || summary.hasHumanParticipant === false ? { hasHumanParticipant: false } : {}),
        };
      }
      if (summary.state === 'participant') {
        if (!summary.authority || !summary.actorUserId) {
          const isExternalCliOnly = summary.actorUserId === IMCODES_EXTERNAL_CLI_SENDER
            || summary.pureExternalCli === true
            || summary.hasHumanParticipant === false;
          const pureExternalCli = summary.pureExternalCli === true
            || (summary.actorUserId === IMCODES_EXTERNAL_CLI_SENDER && !summary.authority && summary.hasHumanParticipant !== true);
          return {
            state: 'mixed',
            actorUserId: summary.actorUserId ?? AMBIGUOUS_TREE_PARTICIPANT_ACTOR,
            ...(pureExternalCli ? { pureExternalCli: true } : {}),
            ...(isExternalCliOnly ? { hasHumanParticipant: false } : {}),
          };
        }
        return {
          state: 'participant',
          actorUserId: summary.actorUserId,
          authority: summary.authority,
          treeGeneration: localTreeGen,
          ...(summary.hasHumanParticipant === false || summary.actorUserId === IMCODES_EXTERNAL_CLI_SENDER
            ? { hasHumanParticipant: false }
            : {}),
        };
      }
      if (summary.state === 'owner') {
        if (summary.authority || hasDispatchEntries || rt.sending) {
          return {
            state: 'owner',
            authority: summary.authority,
            treeGeneration: localTreeGen,
          };
        }
      }
      if (rt.sending || hasDispatchEntries) {
        return {
          state: 'owner',
          authority: null,
          treeGeneration: localTreeGen,
        };
      }
      return { state: 'none' };
    }

    const localRequired = rt.requiresSharedMachineAuthority?.() === true;
    const localSharedAuth = rt.getActiveSharedMachineAuthority?.() ?? null;
    const localOwnerAuth = rt.getActiveOwnerMachineAuthority?.() ?? null;
    const actors = rt.activeTurnParticipantUserIds?.()
      ?? (rt.activeDispatchEntries ?? [])
        .filter((entry) => entry.sharedActor?.effectiveActorRole === 'participant')
        .map((entry) => entry.sharedActor?.actorUserId ?? '')
        .filter((id) => id.length > 0);
    const singleActor = actors.length === 1 ? actors[0]! : null;

    if (localRequired) {
      if (!localSharedAuth || actors.length > 1) {
        const entries = rt.activeDispatchEntries ?? [];
        const allEntriesExternalCli = entries.length > 0 && entries.every(
          (entry) => entry.sharedActor?.effectiveActorRole === 'participant'
            && entry.sharedActor.actorUserId?.trim() === IMCODES_EXTERNAL_CLI_SENDER,
        );
        const noHumanInEntries = entries.length > 0 && entries.every(
          (entry) => entry.sharedActor?.effectiveActorRole !== 'participant'
            || entry.sharedActor.actorUserId?.trim() === IMCODES_EXTERNAL_CLI_SENDER,
        ) && entries.some(
          (entry) => entry.sharedActor?.effectiveActorRole === 'participant'
            && entry.sharedActor.actorUserId?.trim() === IMCODES_EXTERNAL_CLI_SENDER,
        );
        const pureExternalCli = !localSharedAuth
          && !localOwnerAuth
          && !rt.sending
          && allEntriesExternalCli;
        return {
          state: 'mixed',
          actorUserId: singleActor ?? AMBIGUOUS_TREE_PARTICIPANT_ACTOR,
          ...(pureExternalCli ? { pureExternalCli: true } : {}),
          ...(pureExternalCli || noHumanInEntries ? { hasHumanParticipant: false } : {}),
        };
      }
      return {
        state: 'participant',
        actorUserId: singleActor,
        authority: localSharedAuth,
        treeGeneration: localTreeGen,
      };
    }

    if (localOwnerAuth || hasDispatchEntries || rt.sending) {
      return {
        state: 'owner',
        authority: localOwnerAuth,
        treeGeneration: localTreeGen,
      };
    }
    return { state: 'none' };
  }

  const window = windows.get(input.sessionName);
  if (!window) return { state: 'none' };
  if (quietAndIdle(window, input.now, input.sessionRunning)) {
    clearIdleGuardTimer(input.sessionName);
    windows.delete(input.sessionName);
    return { state: 'none' };
  }
  if (!sameIdentity(window.identity, input.identity)) {
    if (window.participants.size > 0) {
      const actors = [...window.participants];
      const hasHumanParticipant = actors.some((id) => id !== IMCODES_EXTERNAL_CLI_SENDER);
      return {
        state: 'mixed',
        actorUserId: actors.length === 1 ? actors[0]! : AMBIGUOUS_TREE_PARTICIPANT_ACTOR,
        ...(!hasHumanParticipant ? { hasHumanParticipant: false } : {}),
      };
    }
    return { state: 'none' };
  }
  if (window.participants.size > 0) {
    const actors = [...window.participants];
    const singleActor = actors.length === 1 ? actors[0]! : AMBIGUOUS_TREE_PARTICIPANT_ACTOR;
    if (window.owner || window.participants.size > 1 || !window.authority) {
      const hasHumanParticipant = [...window.participants].some((id) => id !== IMCODES_EXTERNAL_CLI_SENDER);
      const pureExternalCli = window.participants.size === 1
        && window.participants.has(IMCODES_EXTERNAL_CLI_SENDER)
        && !window.owner
        && !window.authority;
      return {
        state: 'mixed',
        actorUserId: singleActor,
        ...(pureExternalCli ? { pureExternalCli: true } : {}),
        ...(!hasHumanParticipant ? { hasHumanParticipant: false } : {}),
      };
    }
    return {
      state: 'participant',
      actorUserId: singleActor,
      authority: window.authority,
      treeGeneration: window.treeGeneration,
    };
  }
  if (window.owner || window.ownerAuthority) {
    return {
      state: 'owner',
      authority: window.ownerAuthority,
      treeGeneration: window.treeGeneration,
    };
  }
  return { state: 'none' };
}

/**
 * Single canonical authority resolver used by hook resolution, agent-to-agent participant/owner
 * stamping, and task-pair delivery. Cross-checks `(local, tree, treeGeneration)` and fails
 * closed on any actor, kind, token, or generation conflict.
 */
export function resolveCanonicalTurnAuthority(input: {
  sessionName: string;
  identity: RuntimeIdentity | null;
  sessionRunning?: boolean;
  now?: number;
  runtime?: CanonicalRuntimeAuthorityAdapter | null;
}): CanonicalTurnAuthorityResolution {
  const now = input.now ?? Date.now();
  const sessionRunning = input.sessionRunning ?? false;
  const local = readLocalTurnAuthorityView({
    sessionName: input.sessionName,
    identity: input.identity,
    sessionRunning,
    now,
    runtime: input.runtime,
  });

  const tree = readActiveTreeAuthorityForSession(input.sessionName);
  const treeHasHumanParticipant = Boolean(
    tree
    && (
      (tree.kind === 'participant' && tree.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER && tree.hasHumanParticipant !== false)
      || (tree.kind === 'mixed' && !tree.pureExternalCli && tree.hasHumanParticipant !== false)
    ),
  );
  const localHasHumanParticipant = Boolean(
    (local.state === 'participant' && local.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER && local.hasHumanParticipant !== false)
    || (local.state === 'mixed' && !local.pureExternalCli && local.hasHumanParticipant !== false),
  );
  if (local.state === 'mixed') {
    const pureExternalCli = Boolean(
      local.pureExternalCli
      && (!tree || (tree.kind === 'mixed' && tree.pureExternalCli === true)),
    );
    const hasHumanParticipant = localHasHumanParticipant || treeHasHumanParticipant;
    const nonPureActor = local.actorUserId === IMCODES_EXTERNAL_CLI_SENDER
      ? AMBIGUOUS_TREE_PARTICIPANT_ACTOR
      : local.actorUserId;
    return {
      required: true,
      isParticipantScoped: true,
      actorUserId: pureExternalCli ? IMCODES_EXTERNAL_CLI_SENDER : nonPureActor,
      authority: null,
      ...(pureExternalCli
        ? { pureExternalCli: true }
        : !hasHumanParticipant
          ? { hasHumanParticipant: false }
          : {}),
    };
  }

  if (tree) {
    if (tree.kind === 'mixed' || (tree.kind === 'participant' && !tree.authority)) {
      const pureExternalCli = Boolean(
        tree.kind === 'mixed'
        && tree.pureExternalCli === true
        && local.state === 'none',
      );
      const hasHumanParticipant = treeHasHumanParticipant || localHasHumanParticipant;
      const rawActor = tree.actorUserId ?? (local.state === 'participant' ? local.actorUserId : null) ?? AMBIGUOUS_TREE_PARTICIPANT_ACTOR;
      const safeActor = pureExternalCli
        ? IMCODES_EXTERNAL_CLI_SENDER
        : (rawActor === IMCODES_EXTERNAL_CLI_SENDER ? AMBIGUOUS_TREE_PARTICIPANT_ACTOR : rawActor);
      return {
        required: true,
        isParticipantScoped: true,
        actorUserId: safeActor,
        authority: null,
        ...(pureExternalCli
          ? { pureExternalCli: true }
          : !hasHumanParticipant
            ? { hasHumanParticipant: false }
            : {}),
      };
    }

    if (local.state === 'participant') {
      const combinedHasHuman = localHasHumanParticipant || treeHasHumanParticipant;
      if (tree.kind !== 'participant') {
        return {
          required: true,
          isParticipantScoped: true,
          actorUserId: local.actorUserId ?? AMBIGUOUS_TREE_PARTICIPANT_ACTOR,
          authority: null,
          ...(!combinedHasHuman ? { hasHumanParticipant: false } : {}),
        };
      }
      if (local.actorUserId && tree.actorUserId && local.actorUserId !== tree.actorUserId) {
        return {
          required: true,
          isParticipantScoped: true,
          actorUserId: AMBIGUOUS_TREE_PARTICIPANT_ACTOR,
          authority: null,
          ...(!combinedHasHuman ? { hasHumanParticipant: false } : {}),
        };
      }
      // Same verified participant in the same tree inherits the live tree authority
      // even when the same sender started a newer turn on another session in the tree.
      return {
        required: true,
        isParticipantScoped: true,
        actorKind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT,
        actorUserId: tree.actorUserId ?? local.actorUserId ?? AMBIGUOUS_TREE_PARTICIPANT_ACTOR,
        authority: tree.authority,
        ...(!combinedHasHuman ? { hasHumanParticipant: false } : {}),
      };
    }

    if (local.state === 'owner') {
      if (tree.kind === 'participant') {
        return {
          required: true,
          isParticipantScoped: true,
          actorUserId: tree.actorUserId ?? AMBIGUOUS_TREE_PARTICIPANT_ACTOR,
          authority: null,
          ...(!treeHasHumanParticipant ? { hasHumanParticipant: false } : {}),
        };
      }
      if (isOwnerRefreshLockActiveForCaller(tree, input.sessionName, input.identity)) {
        return {
          required: true,
          isParticipantScoped: false,
          actorKind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER,
          actorUserId: null,
          authority: null,
        };
      }
      // Same verified owner in the same tree inherits the live tree authority across turns.
      return tree.authority
        ? {
            required: false,
            isParticipantScoped: false,
            actorKind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER,
            actorUserId: null,
            authority: tree.authority,
          }
        : { required: false, isParticipantScoped: false, actorUserId: null, authority: null };
    }

    // No active local turn on this session: inherit active tree grant.
    if (tree.kind === 'participant') {
      return {
        required: true,
        isParticipantScoped: true,
        actorKind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT,
        actorUserId: tree.actorUserId ?? AMBIGUOUS_TREE_PARTICIPANT_ACTOR,
        authority: tree.authority,
        ...(!treeHasHumanParticipant ? { hasHumanParticipant: false } : {}),
      };
    }
    if (isOwnerRefreshLockActiveForCaller(tree, input.sessionName, input.identity)) {
      return {
        required: true,
        isParticipantScoped: false,
        actorKind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER,
        actorUserId: null,
        authority: null,
      };
    }
    return tree.authority
      ? {
          required: false,
          isParticipantScoped: false,
          actorKind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER,
          actorUserId: null,
          authority: tree.authority,
        }
      : { required: false, isParticipantScoped: false, actorUserId: null, authority: null };
  }

  if (local.state === 'participant') {
    return {
      required: true,
      isParticipantScoped: true,
      actorKind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT,
      actorUserId: local.actorUserId ?? AMBIGUOUS_TREE_PARTICIPANT_ACTOR,
      authority: local.authority,
      ...(!localHasHumanParticipant ? { hasHumanParticipant: false } : {}),
    };
  }
  if (local.state === 'owner' && local.authority) {
    return {
      required: false,
      isParticipantScoped: false,
      actorKind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER,
      actorUserId: null,
      authority: local.authority,
    };
  }
  return { required: false, isParticipantScoped: false, actorUserId: null, authority: null };
}

export function resolveSessionEffectiveSharedMachineAuthority(input: {
  sessionName: string;
  identity: RuntimeIdentity;
  sessionRunning?: boolean;
  now?: number;
  runtime?: CanonicalRuntimeAuthorityAdapter | null;
}): {
  required: boolean;
  isParticipantScoped?: boolean;
  actorKind?: SharedMachineAuthorityActorKind;
  actorUserId?: string | null;
  authority: string | null;
  pureExternalCli?: boolean;
  hasHumanParticipant?: boolean;
} {
  const resolved = resolveCanonicalTurnAuthority({
    sessionName: input.sessionName,
    identity: input.identity,
    sessionRunning: input.sessionRunning,
    now: input.now,
    runtime: input.runtime,
  });
  return {
    required: resolved.required,
    isParticipantScoped: resolved.isParticipantScoped,
    ...(resolved.actorKind ? { actorKind: resolved.actorKind } : {}),
    ...(resolved.actorUserId ? { actorUserId: resolved.actorUserId } : {}),
    ...(resolved.pureExternalCli ? { pureExternalCli: true } : {}),
    ...(resolved.required && resolved.hasHumanParticipant === false && !resolved.pureExternalCli
      ? { hasHumanParticipant: false }
      : {}),
    authority: resolved.authority,
  };
}

export function readProcessSharedMachineAuthority(
  sessionName: string,
  identity: RuntimeIdentity,
  now = Date.now(),
  sessionRunning = false,
): { required: boolean; actorKind?: SharedMachineAuthorityActorKind; authority: string | null } {
  const local = readLocalTurnAuthorityView({ sessionName, identity, sessionRunning, now });
  if (local.state === 'mixed') return { required: true, authority: null };
  if (local.state === 'participant') {
    return {
      required: true,
      authority: local.authority,
    };
  }
  const tree = readActiveTreeAuthorityForSession(sessionName);
  if (tree?.kind === 'owner' && isOwnerRefreshLockActiveForCaller(tree, sessionName, identity)) {
    return { required: true, authority: null };
  }
  if (local.state === 'owner' && local.authority) {
    return { required: false, actorKind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER, authority: local.authority };
  }
  return { required: false, authority: null };
}

/** The participant users that fed the session during the current window (empty for owner-only or no window). */
export function readProcessSharedMachineParticipants(sessionName: string): string[] {
  return [...(windows.get(sessionName)?.participants ?? [])];
}

export interface RefreshOwnerTurnAuthorityRuntimeCheck {
  ok: boolean;
  identity?: RuntimeIdentity;
  sessionRunning?: boolean;
  runtime?: CanonicalRuntimeAuthorityAdapter | null;
}

export interface RefreshOwnerTurnAuthorityInput {
  sessionName: string;
  identity: RuntimeIdentity;
  usedAuthority: string | null;
  sessionRunning?: boolean;
  runtime?: CanonicalRuntimeAuthorityAdapter | null;
  getRuntime?: (sessionName: string) => CanonicalRuntimeAuthorityAdapter | null | undefined;
  verifyRuntimeIdentity?: () => RefreshOwnerTurnAuthorityRuntimeCheck;
  verifyCliControl?: () => Promise<CliControlVerifyResult>;
  requestWsRefresh?: (params: {
    sessionName: string;
    rootSessionName: string;
    staleTokenHash?: string;
  }) => Promise<{ ok: boolean; mode?: 'trg' | 'absent_owner'; authority?: string; reason?: string }>;
}

function beginOwnerAuthorityRefreshIfMatches(
  rootSessionName: string,
  usedAuthority: string | null,
  usedHash: string,
  originSessionName: string,
  originIdentity: RuntimeIdentity | null,
): number | null {
  const entry = treeAuthorities.get(rootSessionName);
  if (entry && entry.kind === 'owner' && !hasParticipantWindowInTree(rootSessionName)) {
    if (entry.tokenHash === usedHash) {
      recordSupersededHash(entry.supersededTokenHashes, entry.tokenHash);
      entry.authority = null;
      entry.tokenHash = null;
      entry.ownerRefreshState = 'pending';
      entry.ownerRefreshReason = null;
      entry.ownerRefreshStaleHash = usedHash;
      entry.ownerRefreshSessionName = originSessionName;
      entry.ownerRefreshIdentity = originIdentity;
      entry.generation = ++globalTreeGeneration;
      entry.updatedAt = Date.now();
    } else if (
      entry.tokenHash === null
      && (entry.ownerRefreshState === 'pending' || entry.ownerRefreshState === 'denied')
      && entry.supersededTokenHashes.has(usedHash)
    ) {
      entry.ownerRefreshState = 'pending';
      entry.ownerRefreshReason = null;
      entry.ownerRefreshStaleHash = usedHash;
      entry.ownerRefreshSessionName = originSessionName;
      entry.ownerRefreshIdentity = originIdentity;
      entry.generation = ++globalTreeGeneration;
      entry.updatedAt = Date.now();
    }
  }
  if (usedAuthority) {
    for (const [windowSession, window] of windows.entries()) {
      if (resolveDaemonRootSessionName(windowSession) !== rootSessionName) continue;
      if (window.participants.size === 0 && window.ownerAuthority === usedAuthority) {
        window.ownerAuthority = null;
      }
    }
  }
  return entry?.generation ?? null;
}

function finalizeOwnerAuthorityRefreshIfMatches(
  rootSessionName: string,
  expectedEvictedGeneration: number | null,
  usedAuthority: string | null,
  outcomeState: 'confirmed_absent' | 'denied',
  reason?: string,
): void {
  const entry = treeAuthorities.get(rootSessionName);
  const canFinalize = Boolean(
    entry
    && entry.kind === 'owner'
    && !hasParticipantWindowInTree(rootSessionName)
    && entry.tokenHash === null
    && entry.generation === expectedEvictedGeneration,
  );
  if (entry && canFinalize) {
    if (outcomeState === 'confirmed_absent') {
      delete entry.ownerRefreshState;
      delete entry.ownerRefreshReason;
      delete entry.ownerRefreshStaleHash;
      delete entry.ownerRefreshSessionName;
      delete entry.ownerRefreshIdentity;
      entry.generation = ++globalTreeGeneration;
      entry.updatedAt = Date.now();
    } else {
      entry.ownerRefreshState = 'denied';
      entry.ownerRefreshReason = reason ?? null;
      entry.updatedAt = Date.now();
    }
  }
  if (usedAuthority && outcomeState === 'confirmed_absent' && (!entry || canFinalize)) {
    for (const [windowSession, window] of windows.entries()) {
      if (resolveDaemonRootSessionName(windowSession) !== rootSessionName) continue;
      if (window.participants.size === 0 && window.ownerAuthority === usedAuthority) {
        window.ownerAuthority = null;
      }
    }
  }
}

function isOwnedPendingOrDeniedResolution(
  rootSessionName: string,
  resolved: ReturnType<typeof resolveSessionEffectiveSharedMachineAuthority>,
): boolean {
  if (resolved.isParticipantScoped || resolved.actorKind !== SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER) {
    return false;
  }
  const entry = treeAuthorities.get(rootSessionName);
  return Boolean(
    entry
    && entry.kind === 'owner'
    && (entry.ownerRefreshState === 'pending' || entry.ownerRefreshState === 'denied'),
  );
}

function readParticipantTurnSummaryForSession(
  sessionName: string,
  getRuntime?: (name: string) => CanonicalRuntimeAuthorityAdapter | null | undefined,
  overrideIdentity?: RuntimeIdentity | null,
  overrideRunning?: boolean,
  overrideRuntime?: CanonicalRuntimeAuthorityAdapter | null,
): TurnParticipantSummary {
  const record = getSession(sessionName);
  const identity = overrideIdentity ?? (
    record?.sessionInstanceId && record?.runtimeEpoch
      ? { sessionInstanceId: record.sessionInstanceId, runtimeEpoch: record.runtimeEpoch }
      : null
  );
  const runtime = overrideRuntime !== undefined ? overrideRuntime : (getRuntime ? getRuntime(sessionName) : null);
  const resolved = resolveCanonicalTurnAuthority({
    sessionName,
    identity,
    sessionRunning: overrideRunning ?? (record?.state === 'running'),
    runtime,
  });
  if (!resolved.isParticipantScoped && (!resolved.required || resolved.actorKind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER)) {
    return null;
  }
  return {
    actorUserId: resolved.actorUserId ?? AMBIGUOUS_TREE_PARTICIPANT_ACTOR,
    authority: resolved.authority,
    ...(resolved.pureExternalCli === true ? { pureExternalCli: true } : {}),
    ...(resolved.hasHumanParticipant === false && !resolved.pureExternalCli ? { hasHumanParticipant: false } : {}),
  };
}

function isNonHumanBypassCandidate(resolved: ReturnType<typeof resolveSessionEffectiveSharedMachineAuthority>): boolean {
  return Boolean(
    (resolved.required || resolved.isParticipantScoped)
    && (resolved.pureExternalCli === true || resolved.hasHumanParticipant === false),
  );
}

const TRANSIENT_OWNER_REFRESH_DENIAL_REASONS = new Set([
  'ws_unavailable',
  'ws_timeout',
  'ws_disconnected',
  'unavailable',
]);

/**
 * Invalidate a server-rejected stale owner `trg_` token and recover owner access over the
 * authenticated daemon WS (`absent_owner` / `trg_`, coalesced across concurrent callers),
 * or Option 1 PG-confirmed offline fallback when WS is unavailable/timed out.
 * Human participant turns, mixed human/participant trees, and unverified/stale origins ALWAYS fail closed.
 */
export async function refreshOwnerTurnAuthorityForSession(
  input: RefreshOwnerTurnAuthorityInput,
): Promise<RefreshOwnerTurnAuthorityResult> {
  const normalizedUsed = typeof input.usedAuthority === 'string' && input.usedAuthority.trim()
    ? input.usedAuthority.trim()
    : null;
  if (!normalizedUsed) {
    return { retry: false, reason: 'no_stale_authority' };
  }
  return runOwnerTurnAuthorityRefresh(input, sha256Hex(normalizedUsed), normalizedUsed);
}

/**
 * Bounded Option 1 revalidation entry point for subsequent normal calls on a same-owner tree whose
 * prior refresh settled to a transient denial (`ws_unavailable` / `ws_timeout` / `ws_disconnected` / `unavailable`).
 * Explicit refusal states (`shared_tree_turn_unverified`, `participant_turn_forbidden`, `permission_denied`,
 * `session_not_found`) and unknown/pending states NEVER unblock or auto-retry here.
 */
export async function revalidateDeniedOwnerTurnAuthorityForSession(
  input: Omit<RefreshOwnerTurnAuthorityInput, 'usedAuthority'>,
): Promise<RefreshOwnerTurnAuthorityResult> {
  const rootSessionName = resolveDaemonRootSessionName(input.sessionName);
  const entry = treeAuthorities.get(rootSessionName);
  if (!entry || entry.kind !== 'owner') {
    return { retry: false, reason: 'no_stale_authority' };
  }
  if (entry.ownerRefreshState !== 'denied') {
    return { retry: false, reason: entry.ownerRefreshReason ?? 'refresh_pending' };
  }
  const denialReason = entry.ownerRefreshReason ?? 'unknown';
  if (!TRANSIENT_OWNER_REFRESH_DENIAL_REASONS.has(denialReason)) {
    return { retry: false, reason: denialReason };
  }
  const staleHash = entry.ownerRefreshStaleHash?.trim() || null;
  if (!staleHash) {
    return { retry: false, reason: 'unverified_owner_origin' };
  }
  return runOwnerTurnAuthorityRefresh(input, staleHash, null);
}

async function runOwnerTurnAuthorityRefresh(
  input: Omit<RefreshOwnerTurnAuthorityInput, 'usedAuthority'>,
  usedHash: string,
  normalizedUsed: string | null,
): Promise<RefreshOwnerTurnAuthorityResult> {

  const preRuntime = input.verifyRuntimeIdentity
    ? input.verifyRuntimeIdentity()
    : { ok: true, identity: input.identity, sessionRunning: input.sessionRunning, runtime: input.runtime };
  if (!preRuntime.ok) {
    return { retry: false, reason: 'stale_runtime' };
  }

  const rootSessionName = resolveDaemonRootSessionName(input.sessionName);
  const readTurnForSummary = (targetSessionName: string): TurnParticipantSummary => readParticipantTurnSummaryForSession(
    targetSessionName,
    input.getRuntime,
    targetSessionName === input.sessionName ? (preRuntime.identity ?? input.identity) : undefined,
    targetSessionName === input.sessionName ? (preRuntime.sessionRunning ?? input.sessionRunning) : undefined,
    targetSessionName === input.sessionName ? (preRuntime.runtime ?? input.runtime) : undefined,
  );

  const initial = resolveSessionEffectiveSharedMachineAuthority({
    sessionName: input.sessionName,
    identity: preRuntime.identity ?? input.identity,
    sessionRunning: preRuntime.sessionRunning ?? input.sessionRunning,
    runtime: preRuntime.runtime ?? input.runtime,
  });
  if (initial.required || initial.isParticipantScoped) {
    if (
      (!isOwnedPendingOrDeniedResolution(rootSessionName, initial) && !isNonHumanBypassCandidate(initial))
      || hasActiveSharedParticipantTurnInSessions(listSessions(), readTurnForSummary)
    ) {
      return { retry: false, reason: 'participant_turn_forbidden' };
    }
  }

  const initialLineage = ownerGrantLineageByHash.get(usedHash);
  if (!initialLineage || initialLineage.rootSessionName !== rootSessionName) {
    return { retry: false, reason: 'unverified_owner_origin' };
  }

  const entryBefore = treeAuthorities.get(rootSessionName);
  if (!initial.required && !initial.isParticipantScoped && initial.authority && initial.authority !== normalizedUsed) {
    if (
      entryBefore
      && entryBefore.kind === 'owner'
      && entryBefore.authority === initial.authority
      && entryBefore.supersededTokenHashes.has(usedHash)
      && entryBefore.tokenIssueSeq >= initialLineage.issueSeq
    ) {
      return { retry: true, authority: initial.authority, source: 'cached' };
    }
    return { retry: false, reason: 'unverified_owner_origin' };
  }

  const waiterFence = captureTurnAuthorityFence();
  const coalesceKey = `${rootSessionName}\0${usedHash}`;

  let wsPromise = inflightOwnerAuthorityRefreshes.get(coalesceKey);
  if (!wsPromise) {
    const sharedFence = captureTurnAuthorityFence();
    wsPromise = (async (): Promise<CoalescedWsRefreshOutcome> => {
      const preEvictEntry = treeAuthorities.get(rootSessionName);
      if (
        preEvictEntry
        && preEvictEntry.kind === 'owner'
        && !hasParticipantWindowInTree(rootSessionName)
        && preEvictEntry.tokenHash !== null
        && preEvictEntry.tokenHash !== usedHash
      ) {
        return {
          wsResult: { ok: false, reason: 'superseded_by_newer_owner' },
          disconnected: false,
          evictedGeneration: preEvictEntry.generation,
          wsBoundAuthority: null,
        };
      }

      const evictedGeneration = beginOwnerAuthorityRefreshIfMatches(
        rootSessionName,
        normalizedUsed,
        usedHash,
        input.sessionName,
        preRuntime.identity ?? input.identity,
      );

      let wsResult: { ok: boolean; mode?: 'trg' | 'absent_owner'; authority?: string; reason?: string };
      if (input.requestWsRefresh) {
        wsResult = await input.requestWsRefresh({
          sessionName: input.sessionName,
          rootSessionName,
          staleTokenHash: usedHash,
        });
      } else {
        const link = getActiveServerLink();
        wsResult = link?.requestOwnerTurnAuthorityRefresh
          ? await link.requestOwnerTurnAuthorityRefresh({
              sessionName: input.sessionName,
              rootSessionName,
              staleTokenHash: usedHash,
            })
          : { ok: false, reason: 'ws_unavailable' };
      }

      if (!sharedFence.isCurrent()) {
        finalizeOwnerAuthorityRefreshIfMatches(
          rootSessionName,
          evictedGeneration,
          normalizedUsed,
          'denied',
          'ws_disconnected',
        );
        return {
          wsResult: { ok: false, reason: 'ws_disconnected' },
          disconnected: true,
          evictedGeneration,
          wsBoundAuthority: null,
        };
      }

      const afterWsEntry = treeAuthorities.get(rootSessionName);
      const casIntact = Boolean(
        !hasParticipantWindowInTree(rootSessionName)
        && (
          !afterWsEntry
          || (afterWsEntry.kind === 'owner' && (
            afterWsEntry.tokenHash === usedHash
            || (afterWsEntry.tokenHash === null && afterWsEntry.generation === evictedGeneration)
          ))
        ),
      );

      if (!casIntact) {
        return {
          wsResult,
          disconnected: false,
          evictedGeneration,
          wsBoundAuthority: null,
        };
      }

      if (wsResult.ok && wsResult.mode === 'absent_owner') {
        // Keep ownerRefreshState='pending' until the per-caller runtime/fence/CLI/participant
        // checks confirm before committing 'confirmed_absent'.
        return { wsResult, disconnected: false, evictedGeneration, wsBoundAuthority: null };
      }

      if (wsResult.ok && typeof wsResult.authority === 'string' && wsResult.authority.trim()) {
        const freshAuthority = wsResult.authority.trim();
        bindTreeTurnAuthority(
          input.sessionName,
          { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: freshAuthority },
          { markActive: false },
        );
        for (const [windowSession, window] of windows.entries()) {
          if (resolveDaemonRootSessionName(windowSession) !== rootSessionName) continue;
          if (window.participants.size === 0 && (window.ownerAuthority === null || (normalizedUsed !== null && window.ownerAuthority === normalizedUsed))) {
            window.ownerAuthority = freshAuthority;
          }
        }
        return { wsResult, disconnected: false, evictedGeneration, wsBoundAuthority: freshAuthority };
      }

      const failReason = wsResult.reason ?? 'ws_unavailable';
      if (failReason !== 'ws_unavailable' && failReason !== 'ws_timeout') {
        finalizeOwnerAuthorityRefreshIfMatches(
          rootSessionName,
          evictedGeneration,
          normalizedUsed,
          'denied',
          failReason,
        );
      }
      return { wsResult, disconnected: false, evictedGeneration, wsBoundAuthority: null };
    })().finally(() => {
      if (inflightOwnerAuthorityRefreshes.get(coalesceKey) === wsPromise) {
        inflightOwnerAuthorityRefreshes.delete(coalesceKey);
      }
    });
    inflightOwnerAuthorityRefreshes.set(coalesceKey, wsPromise);
  }

  const outcome = await wsPromise;
  if (outcome.disconnected || !waiterFence.isCurrent()) {
    finalizeOwnerAuthorityRefreshIfMatches(
      rootSessionName,
      outcome.evictedGeneration,
      normalizedUsed,
      'denied',
      'ws_disconnected',
    );
    return { retry: false, reason: 'ws_disconnected' };
  }

  const liveLineage = ownerGrantLineageByHash.get(usedHash);
  if (!liveLineage || liveLineage.rootSessionName !== rootSessionName) {
    return { retry: false, reason: 'participant_turn_forbidden' };
  }

  const readLive = (): {
    ok: boolean;
    postCheck?: ReturnType<typeof resolveSessionEffectiveSharedMachineAuthority>;
    readSummary: (targetSessionName: string) => TurnParticipantSummary;
  } => {
    const live = input.verifyRuntimeIdentity
      ? input.verifyRuntimeIdentity()
      : { ok: true, identity: input.identity, sessionRunning: input.sessionRunning, runtime: input.runtime };
    if (!live.ok) {
      return {
        ok: false,
        readSummary: (targetSessionName) => readParticipantTurnSummaryForSession(targetSessionName, input.getRuntime),
      };
    }
    const postCheck = resolveSessionEffectiveSharedMachineAuthority({
      sessionName: input.sessionName,
      identity: live.identity ?? input.identity,
      sessionRunning: live.sessionRunning ?? input.sessionRunning,
      runtime: live.runtime ?? input.runtime,
    });
    const readSummary = (targetSessionName: string): TurnParticipantSummary => readParticipantTurnSummaryForSession(
      targetSessionName,
      input.getRuntime,
      targetSessionName === input.sessionName ? (live.identity ?? input.identity) : undefined,
      targetSessionName === input.sessionName ? (live.sessionRunning ?? input.sessionRunning) : undefined,
      targetSessionName === input.sessionName ? (live.runtime ?? input.runtime) : undefined,
    );
    return { ok: true, postCheck, readSummary };
  };

  const firstLive = readLive();
  if (!firstLive.ok || !firstLive.postCheck) {
    return { retry: false, reason: 'stale_runtime' };
  }
  const postCheck = firstLive.postCheck;

  const { wsResult } = outcome;
  if (postCheck.required || postCheck.isParticipantScoped) {
    if (
      (!isOwnedPendingOrDeniedResolution(rootSessionName, postCheck) && !isNonHumanBypassCandidate(postCheck))
      || hasActiveSharedParticipantTurnInSessions(listSessions(), firstLive.readSummary)
    ) {
      finalizeOwnerAuthorityRefreshIfMatches(
        rootSessionName,
        outcome.evictedGeneration,
        normalizedUsed,
        'denied',
        'participant_turn_forbidden',
      );
      return { retry: false, reason: 'participant_turn_forbidden' };
    }
  }

  // If a newer verified owner grant arrived concurrently (different from the stale token AND not bound by this WS RPC),
  // adopt it strictly without letting a late absent_owner/stale response clobber it.
  if (
    !postCheck.required
    && !postCheck.isParticipantScoped
    && postCheck.authority
    && postCheck.authority !== normalizedUsed
    && postCheck.authority !== outcome.wsBoundAuthority
  ) {
    const liveEntry = treeAuthorities.get(rootSessionName);
    if (
      liveEntry
      && liveEntry.kind === 'owner'
      && liveEntry.authority === postCheck.authority
      && liveEntry.supersededTokenHashes.has(usedHash)
      && liveEntry.tokenIssueSeq >= liveLineage.issueSeq
    ) {
      return { retry: true, authority: postCheck.authority, source: 'cached' };
    }
  }

  if (wsResult.ok && wsResult.mode === 'absent_owner') {
    if (
      (postCheck.required || postCheck.isParticipantScoped)
      && !isOwnedPendingOrDeniedResolution(rootSessionName, postCheck)
    ) {
      const cliVerified = await verifyCliControlExternalTurnBypassable(
        () => firstLive.readSummary(input.sessionName),
        listSessions,
        firstLive.readSummary,
        input.verifyCliControl ? { verifyCliControl: input.verifyCliControl } : undefined,
      );
      if (!cliVerified) {
        finalizeOwnerAuthorityRefreshIfMatches(
          rootSessionName,
          outcome.evictedGeneration,
          normalizedUsed,
          'denied',
          'participant_turn_forbidden',
        );
        return { retry: false, reason: 'participant_turn_forbidden' };
      }
      if (!waiterFence.isCurrent()) {
        return { retry: false, reason: 'ws_disconnected' };
      }
      if (!ownerGrantLineageByHash.has(usedHash)) {
        return { retry: false, reason: 'participant_turn_forbidden' };
      }
      const afterCli = readLive();
      if (!afterCli.ok || !afterCli.postCheck) {
        return { retry: false, reason: 'stale_runtime' };
      }
      if (hasActiveSharedParticipantTurnInSessions(listSessions(), afterCli.readSummary)) {
        finalizeOwnerAuthorityRefreshIfMatches(
          rootSessionName,
          outcome.evictedGeneration,
          normalizedUsed,
          'denied',
          'participant_turn_forbidden',
        );
        return { retry: false, reason: 'participant_turn_forbidden' };
      }
    }
    finalizeOwnerAuthorityRefreshIfMatches(
      rootSessionName,
      outcome.evictedGeneration,
      normalizedUsed,
      'confirmed_absent',
    );
    return { retry: true, authority: null, source: 'ws_refresh' };
  }

  if (wsResult.ok && typeof wsResult.authority === 'string' && wsResult.authority.trim()) {
    if (postCheck.required || postCheck.isParticipantScoped) {
      return { retry: false, reason: 'participant_turn_forbidden' };
    }
    return { retry: true, authority: outcome.wsBoundAuthority ?? wsResult.authority.trim(), source: 'ws_refresh' };
  }

  const reason = wsResult.reason ?? 'ws_unavailable';
  if (reason !== 'ws_unavailable' && reason !== 'ws_timeout') {
    finalizeOwnerAuthorityRefreshIfMatches(
      rootSessionName,
      outcome.evictedGeneration,
      normalizedUsed,
      'denied',
      reason,
    );
    return { retry: false, reason };
  }

  // WS is unavailable or timed out while fence remained intact: NEVER bypass Option 1 PG provenance.
  // Require live PG verification confirming either an unshared host (sharedHost === false) or
  // host CLI control enabled with zero active personal shares (personalSharesPresent === false),
  // plus zero active human participant turns and unchanged live runtime identity & owner lineage.
  const offlinePgConfirmed = await verifyDaemonAbsentOwnerOfflineFallbackAllowed(
    input.verifyCliControl ? { verifyCliControl: input.verifyCliControl } : undefined,
  );
  if (!offlinePgConfirmed) {
    finalizeOwnerAuthorityRefreshIfMatches(
      rootSessionName,
      outcome.evictedGeneration,
      normalizedUsed,
      'denied',
      reason,
    );
    return { retry: false, reason };
  }
  if (
    (postCheck.required || postCheck.isParticipantScoped)
    && !isOwnedPendingOrDeniedResolution(rootSessionName, postCheck)
  ) {
    const extVerified = await verifyCliControlExternalTurnBypassable(
      () => {
        const cur = readLive();
        return cur.ok ? cur.readSummary(input.sessionName) : null;
      },
      listSessions,
      (targetSessionName) => {
        const cur = readLive();
        return cur.readSummary(targetSessionName);
      },
      input.verifyCliControl ? { verifyCliControl: input.verifyCliControl } : undefined,
    );
    if (!extVerified) {
      finalizeOwnerAuthorityRefreshIfMatches(
        rootSessionName,
        outcome.evictedGeneration,
        normalizedUsed,
        'denied',
        'participant_turn_forbidden',
      );
      return { retry: false, reason: 'participant_turn_forbidden' };
    }
  }
  if (!waiterFence.isCurrent()) {
    return { retry: false, reason: 'ws_disconnected' };
  }
  if (!ownerGrantLineageByHash.has(usedHash)) {
    return { retry: false, reason: 'participant_turn_forbidden' };
  }
  const afterFallback = readLive();
  if (!afterFallback.ok || !afterFallback.postCheck) {
    return { retry: false, reason: 'stale_runtime' };
  }
  if (
    hasActiveSharedParticipantTurnInSessions(listSessions(), afterFallback.readSummary)
    || ((afterFallback.postCheck.required || afterFallback.postCheck.isParticipantScoped)
      && !isOwnedPendingOrDeniedResolution(rootSessionName, afterFallback.postCheck)
      && !isNonHumanBypassCandidate(afterFallback.postCheck))
  ) {
    finalizeOwnerAuthorityRefreshIfMatches(
      rootSessionName,
      outcome.evictedGeneration,
      normalizedUsed,
      'denied',
      'participant_turn_forbidden',
    );
    return { retry: false, reason: 'participant_turn_forbidden' };
  }
  finalizeOwnerAuthorityRefreshIfMatches(
    rootSessionName,
    outcome.evictedGeneration,
    normalizedUsed,
    'confirmed_absent',
  );
  return { retry: true, authority: null, source: 'absent_fallback' };
}

export function clearProcessSharedMachineAuthoritiesForTests(): void {
  for (const timer of idleGuardTimers.values()) clearTimeout(timer);
  idleGuardTimers.clear();
  inflightOwnerAuthorityRefreshes.clear();
  windows.clear();
  treeAuthorities.clear();
  pendingIdleRevokeHashes.clear();
  ownerGrantLineageByHash.clear();
  reservedRootTurns.clear();
  rootTreeIdleListeners.clear();
}
