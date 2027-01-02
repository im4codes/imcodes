/**
 * Daemon-side handling of the server<->daemon WS identity protocol
 * (shared/session-identity-ws.ts). Never HTTP (owner rule,
 * tsk_cd_identity_daemon_storage) -- the daemon is the sole content owner
 * for PROJECT/SESSION scope and answers the server's requests locally; for
 * USER scope (content stays server-side) it applies whatever the server
 * pushes and reports its own local writes back.
 */
import { createHash } from 'node:crypto';
import {
  SESSION_IDENTITY_LOCAL_OPS,
  SESSION_IDENTITY_WS,
  type SessionIdentityProjectSyncCandidate,
} from '../../shared/session-identity-ws.js';
import {
  SESSION_IDENTITY_SCOPES,
  SESSION_IDENTITY_SYNC_MAX_PROFILES,
  isCanonicalProjectIdentityKey,
  isLocalProjectIdentityOverrideKey,
  sessionIdentityCanonicalProjectKey,
  sessionIdentitySessionKey,
  truncateSessionIdentityForSync,
  type SessionIdentityScope,
} from '../../shared/session-identity.js';
import { listSessions, type SessionRecord } from '../store/session-store.js';
import type { ServerLink } from './server-link.js';
import {
  applyCanonicalProjectCloudSync,
  applyUserCloudSync,
  clearUserCloudWatermark,
  getLocalSessionIdentityHistoryEntry,
  getLocalSessionIdentityProfile,
  getLocalUserIdentityDeletionSeq,
  isSessionIdentityMigrated,
  listLocalSessionIdentityHistory,
  listLocalSessionIdentityMetadata,
  markSessionIdentityMigrated,
  putLocalSessionIdentityProfile,
  putLocalSessionIdentityProfileExact,
  removeLocalSessionIdentityProfile,
  removeLocalSessionIdentityProfileQuiet,
  restoreLocalSessionIdentityFromHistory,
  stripProtectedCloudDocsFromUserIdentity,
} from './session-identity-local-store.js';
import {
  extractProtectedCloudDocEntries,
  getAclInvalidationSeq,
  getGlobalAclInvalidationSeq,
  getInvalidatedPushWatermark,
  getLastAcceptedPushWatermark,
  getLastKnownEffectiveAclEpoch,
  setLiveProtectedUserIdentityOverlay,
  type ProtectedCloudDocEntry,
} from './session-identity-resolver.js';
import { getKnownServerAclEpochWatermark } from './shared-context-acl-state.js';
import { syncSessionIdentities } from './session-identity-sync.js';

/** Server -> daemon: get/set/delete a PROJECT/SESSION profile on local disk. */
export async function handleSessionIdentityLocalRequest(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  const op = cmd.op;
  const scope = cmd.scope === 'project' || cmd.scope === 'session' || cmd.scope === 'pair' ? cmd.scope : undefined;
  let scopeKey = typeof cmd.scopeKey === 'string' && cmd.scopeKey.trim() ? cmd.scopeKey.trim() : undefined;
  const sessionName = typeof cmd.sessionName === 'string' ? cmd.sessionName.trim() : undefined;
  if (scope === 'pair' && !scopeKey && sessionName) {
    const { defaultActivePairTaskIdForSession } = await import('./session-identity-resolver.js');
    scopeKey = await defaultActivePairTaskIdForSession(sessionName);
  }
  const reply = (payload: Record<string, unknown>) => {
    serverLink.send({ type: SESSION_IDENTITY_WS.LOCAL_RESPONSE, requestId, op, scope, scopeKey, ...payload });
  };
  if (!requestId || !scope) {
    reply({ status: 'error', error: 'identity_local_request_invalid' });
    return;
  }
  if (!scopeKey) {
    if (op === 'get') {
      reply({ status: 'ok' });
    } else {
      reply({ status: 'error', error: 'identity_local_request_invalid' });
    }
    return;
  }
  try {
    if (op === 'get') {
      const profile = await getLocalSessionIdentityProfile(scope, scopeKey);
      if (!profile) { reply({ status: 'ok' }); return; }
      reply({
        status: 'ok', content: profile.content, contentHash: profile.contentHash,
        revision: profile.revision, updatedAt: profile.updatedAt,
      });
      return;
    }
    if (op === 'set') {
      if (typeof cmd.content !== 'string') { reply({ status: 'error', error: 'identity_content_required' }); return; }
      const profile = await putLocalSessionIdentityProfile({
        scope, scopeKey, content: cmd.content,
        source: cmd.source === 'mcp' ? 'mcp' : 'web',
        sourceFile: typeof cmd.sourceFile === 'string' ? cmd.sourceFile : undefined,
        skipReport: true,
      });
      reply({ status: 'ok', contentHash: profile.contentHash, revision: profile.revision, updatedAt: profile.updatedAt });
      void syncSessionIdentities();
      return;
    }
    if (op === 'delete') {
      await removeLocalSessionIdentityProfile(scope, scopeKey, { skipReport: true });
      reply({ status: 'ok' });
      void syncSessionIdentities();
      return;
    }
    if (op === SESSION_IDENTITY_LOCAL_OPS.HISTORY) {
      if (scope === SESSION_IDENTITY_SCOPES.PAIR) {
        reply({ status: 'error', error: 'identity_scope_invalid' });
        return;
      }
      if (typeof cmd.historyId === 'number' && Number.isInteger(cmd.historyId) && cmd.historyId > 0) {
        const entry = await getLocalSessionIdentityHistoryEntry(cmd.historyId);
        if (!entry || entry.scope !== scope || entry.scopeKey !== scopeKey) {
          reply({ status: 'error', error: 'not_found' });
          return;
        }
        reply({ status: 'ok', entry });
        return;
      }
      const includeContent = cmd.includeContent === true;
      const entries = await listLocalSessionIdentityHistory(scope, scopeKey, includeContent);
      reply({ status: 'ok', entries });
      return;
    }
    if (op === SESSION_IDENTITY_LOCAL_OPS.RESTORE) {
      if (scope === SESSION_IDENTITY_SCOPES.PAIR) {
        reply({ status: 'error', error: 'identity_scope_invalid' });
        return;
      }
      const historyId = typeof cmd.historyId === 'number' && Number.isInteger(cmd.historyId) && cmd.historyId > 0
        ? cmd.historyId
        : null;
      if (historyId === null) {
        reply({ status: 'error', error: 'identity_history_id_invalid' });
        return;
      }
      const expectedContentHash = cmd.expectedContentHash === undefined
        ? undefined
        : (cmd.expectedContentHash === null
          ? null
          : (typeof cmd.expectedContentHash === 'string' ? cmd.expectedContentHash.trim() || null : undefined));
      const outcome = await restoreLocalSessionIdentityFromHistory(scope, scopeKey, historyId, expectedContentHash);
      if (outcome.status === 'not_found') {
        reply({ status: 'error', error: 'not_found' });
        return;
      }
      if (outcome.status === 'conflict') {
        reply({ status: 'error', error: 'revision_conflict', currentContentHash: outcome.currentContentHash });
        return;
      }
      reply({
        status: 'ok',
        restored: true,
        deleted: outcome.deleted,
        contentHash: outcome.profile?.contentHash,
        revision: outcome.revision,
        updatedAt: outcome.updatedAt,
        previousHistoryId: outcome.previousHistoryId,
        ...(outcome.profile ? { content: outcome.profile.content } : {}),
      });
      if (scope === SESSION_IDENTITY_SCOPES.SESSION && outcome.profile) {
        serverLink.send({
          type: SESSION_IDENTITY_WS.LOCAL_REPORT,
          scope,
          scopeKey,
          contentHash: outcome.profile.contentHash,
          contentLength: outcome.profile.content.length,
          revision: outcome.revision,
          updatedAt: outcome.updatedAt,
          source: 'web',
        });
      }
      void syncSessionIdentities();
      return;
    }
    reply({ status: 'error', error: 'identity_op_invalid' });
  } catch (err) {
    reply({ status: 'error', error: err instanceof Error ? err.message : String(err) });
  }
}

const identityPushQueues = new Map<string, Promise<void>>();
const USER_PUSH_QUEUE_KEY = 'user\0';

let userPushConnectionEpoch = 0;
let lastAcceptedPlainUserPush: {
  revision: number;
  updatedAt: number;
  deleteSeq: number;
  connectionEpoch: number;
} | null = null;

/**
 * Invalidate the in-memory plain USER push watermark when the daemon WS reconnects.
 * On reconnect the server sends only the current snapshot without replaying missed deletes,
 * so a recreated profile starting at rev 1 must be accepted on the new connection.
 * Bumping userPushConnectionEpoch also ensures queued writes from the old connection
 * cannot overwrite SQLite or resurrect a stale watermark.
 */
export function resetPlainUserPushWatermark(): void {
  userPushConnectionEpoch += 1;
  lastAcceptedPlainUserPush = null;
  void clearUserCloudWatermark().catch(() => {});
}

/** Reset the in-memory plain USER push watermark (for isolated unit tests). */
export function resetUserPushWatermarkForTests(): void {
  resetPlainUserPushWatermark();
}

function recordAcceptedPlainUserPush(
  revision: number,
  updatedAt: number,
  deleteSeqBefore: number,
  connectionEpoch: number,
): void {
  if (getLocalUserIdentityDeletionSeq() === deleteSeqBefore && userPushConnectionEpoch === connectionEpoch) {
    lastAcceptedPlainUserPush = {
      revision,
      updatedAt,
      deleteSeq: deleteSeqBefore,
      connectionEpoch,
    };
  } else {
    lastAcceptedPlainUserPush = null;
  }
}

function enqueueIdentityPush(queueKey: string, fn: () => Promise<void>): Promise<void> {
  const prev = identityPushQueues.get(queueKey) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => {
      if (identityPushQueues.get(queueKey) === tail) identityPushQueues.delete(queueKey);
    },
    () => {
      if (identityPushQueues.get(queueKey) === tail) identityPushQueues.delete(queueKey);
    },
  );
  identityPushQueues.set(queueKey, tail);
  return next;
}

function enqueueProjectPush(scopeKey: string, fn: () => Promise<void>): Promise<void> {
  return enqueueIdentityPush(`project\0${scopeKey}`, fn);
}

/** Server -> daemon: USER or canonical PROJECT content changed (or was cleared) -- apply it locally. */
export async function handleSessionIdentityPush(cmd: Record<string, unknown>): Promise<void> {
  if (cmd.scope === SESSION_IDENTITY_SCOPES.PROJECT) {
    const scopeKey = typeof cmd.scopeKey === 'string' ? cmd.scopeKey.trim() : '';
    if (!scopeKey || isLocalProjectIdentityOverrideKey(scopeKey) || !isCanonicalProjectIdentityKey(scopeKey)) {
      return;
    }
    await enqueueProjectPush(scopeKey, async () => {
      try {
        const revision = typeof cmd.revision === 'number' && Number.isFinite(cmd.revision)
          ? Math.trunc(cmd.revision)
          : undefined;
        if (cmd.deleted === true) {
          const outcome = await applyCanonicalProjectCloudSync({
            scopeKey,
            deleted: true,
            revision,
            updatedAt: typeof cmd.updatedAt === 'number' && Number.isFinite(cmd.updatedAt) ? cmd.updatedAt : undefined,
          });
          if (outcome.applied) await syncSessionIdentities();
          return;
        }
        if (typeof cmd.content !== 'string') return;
        const outcome = await applyCanonicalProjectCloudSync({
          scopeKey,
          deleted: false,
          revision: revision ?? 1,
          updatedAt: typeof cmd.updatedAt === 'number' && Number.isFinite(cmd.updatedAt) ? cmd.updatedAt : Date.now(),
          content: cmd.content,
          contentHash: typeof cmd.contentHash === 'string' && cmd.contentHash ? cmd.contentHash : undefined,
        });
        if (outcome.applied) await syncSessionIdentities();
      } catch {
        // Best-effort: reconnect delta sync catches up cleanly.
      }
    });
    return;
  }
  if (cmd.scope !== 'user') return;
  const connectionEpochAtReceive = userPushConnectionEpoch;
  await enqueueIdentityPush(USER_PUSH_QUEUE_KEY, async () => {
    try {
      if (cmd.deleted === true) {
        const currentGlobalEpoch = Math.max(getKnownServerAclEpochWatermark(), getLastKnownEffectiveAclEpoch());
        const pushEpoch = typeof cmd.aclEpoch === 'number' && Number.isFinite(cmd.aclEpoch)
          ? Math.trunc(cmd.aclEpoch)
          : undefined;
        if (pushEpoch !== undefined && pushEpoch < currentGlobalEpoch) {
          return;
        }
        lastAcceptedPlainUserPush = null;
        setLiveProtectedUserIdentityOverlay(null);
        const pushRev = typeof cmd.revision === 'number' && Number.isFinite(cmd.revision) ? Math.trunc(cmd.revision) : undefined;
        if (pushRev !== undefined) {
          await applyUserCloudSync({
            deleted: true,
            revision: pushRev,
            updatedAt: typeof cmd.updatedAt === 'number' && Number.isFinite(cmd.updatedAt) ? cmd.updatedAt : undefined,
          });
        } else {
          // Legacy servers without tombstone revisions perform hard deletes that restart at rev 1;
          // clear the local watermark so same-connection recreation remains compatible.
          await removeLocalSessionIdentityProfileQuiet(SESSION_IDENTITY_SCOPES.USER, '');
          await clearUserCloudWatermark();
        }
      } else if (typeof cmd.content === 'string' && typeof cmd.contentHash === 'string'
        && typeof cmd.revision === 'number' && Number.isFinite(cmd.revision)
        && typeof cmd.updatedAt === 'number' && Number.isFinite(cmd.updatedAt)) {
        const { stripped: rawStripped, protectedOverlay } = stripProtectedCloudDocsFromUserIdentity(cmd.content);
        const { content: stripped, truncated: userTruncated } = truncateSessionIdentityForSync(rawStripped, SESSION_IDENTITY_SCOPES.USER);
        const effectiveContentHash = userTruncated
          ? createHash('sha256').update(stripped, 'utf8').digest('hex')
          : cmd.contentHash;
        const hasNonEmptyRawProtectedEntries = Array.isArray(cmd.protectedCloudDocEntries)
          && cmd.protectedCloudDocEntries.length > 0;
        const structuredEntries: ProtectedCloudDocEntry[] = [];
        if (Array.isArray(cmd.protectedCloudDocEntries)) {
          for (const rawEntry of cmd.protectedCloudDocEntries) {
            if (!rawEntry || typeof rawEntry !== 'object') continue;
            const entry = rawEntry as Record<string, unknown>;
            const docId = typeof entry.docId === 'string' ? entry.docId.trim() : '';
            const text = typeof entry.text === 'string' ? entry.text.trim() : '';
            if (!docId || !text) continue;
            structuredEntries.push({ docId, docIds: [docId], text });
          }
        }
        const explicitOverlay = typeof cmd.protectedCloudDocsOverlay === 'string' && cmd.protectedCloudDocsOverlay.trim()
          ? cmd.protectedCloudDocsOverlay.trim()
          : null;
        const legacyOverlayText = [protectedOverlay, explicitOverlay].filter(Boolean).join('\n\n').trim();
        const parsedEntries = structuredEntries.length > 0
          ? structuredEntries
          : extractProtectedCloudDocEntries(legacyOverlayText);
        // Version skew: server not sending authorizedSessionNames keeps previous safe behaviour (no protected content).
        const hasExplicitTargets = Array.isArray(cmd.authorizedSessionNames);
        const authorizedSessions = hasExplicitTargets
          ? new Set((cmd.authorizedSessionNames as unknown[]).filter((item): item is string => typeof item === 'string'))
          : null;
        // Compare ONLY against global server epoch (never mixed with local scoped invalidation counters).
        const currentGlobalEpoch = Math.max(getKnownServerAclEpochWatermark(), getLastKnownEffectiveAclEpoch());
        const seqBefore = getAclInvalidationSeq();
        const globalSeqBefore = getGlobalAclInvalidationSeq();
        const pushEpoch = typeof cmd.aclEpoch === 'number' && Number.isFinite(cmd.aclEpoch)
          ? Math.trunc(cmd.aclEpoch)
          : undefined;

        const deleteSeqBefore = getLocalUserIdentityDeletionSeq();
        const isPlainPersonalPush = pushEpoch === undefined
          && parsedEntries.length === 0
          && !hasNonEmptyRawProtectedEntries
          && !hasExplicitTargets
          && !protectedOverlay
          && !explicitOverlay;

        if (isPlainPersonalPush) {
          // Reject empty or whitespace-only plain pushes before mutating SQLite, overlay, or watermark.
          if (!stripped) {
            return;
          }
          // Drop queued plain pushes from a superseded connection so they cannot clobber the new
          // connection's snapshot or resurrect a pre-reconnect watermark.
          if (connectionEpochAtReceive !== userPushConnectionEpoch) {
            return;
          }
          // Plain personal USER pushes omit aclEpoch/authorizedSessionNames and must continue syncing
          // even after ACL invalidations raised currentGlobalEpoch/seqBefore. Guard strictly against
          // delayed out-of-order server pushes without comparing against local source='mcp' revisions.
          // If the local user row was deleted or the WS reconnected since the watermark was recorded,
          // invalidate the stale watermark so a recreated rev 1 snapshot is accepted.
          if (
            lastAcceptedPlainUserPush
            && (
              lastAcceptedPlainUserPush.deleteSeq !== deleteSeqBefore
              || lastAcceptedPlainUserPush.connectionEpoch !== connectionEpochAtReceive
            )
          ) {
            lastAcceptedPlainUserPush = null;
          }
          if (
            lastAcceptedPlainUserPush
            && (
              cmd.revision < lastAcceptedPlainUserPush.revision
              || (cmd.revision === lastAcceptedPlainUserPush.revision && cmd.updatedAt < lastAcceptedPlainUserPush.updatedAt)
            )
          ) {
            return;
          }
          // Never wipe an active protected overlay when ACL epoch state is active.
          if (currentGlobalEpoch === 0 && seqBefore === 0) {
            setLiveProtectedUserIdentityOverlay(null);
          }
          await applyUserCloudSync({
            deleted: false, content: stripped, contentHash: effectiveContentHash,
            revision: cmd.revision, updatedAt: cmd.updatedAt, source: 'web',
          });
          recordAcceptedPlainUserPush(cmd.revision, cmd.updatedAt, deleteSeqBefore, connectionEpochAtReceive);
          await syncSessionIdentities();
          return;
        }

        const watermark = getInvalidatedPushWatermark();
        const acceptedWatermark = getLastAcceptedPushWatermark();
        let isStalePush = false;
        if (pushEpoch === undefined) {
          isStalePush = currentGlobalEpoch > 0 || seqBefore > 0;
        } else if (pushEpoch < currentGlobalEpoch) {
          isStalePush = true;
        } else if (watermark && pushEpoch === watermark.globalEpoch) {
          // After a scoped or same-epoch invalidation, reject delayed pre-invalidation pushes whose server version didn't advance.
          const versionAdvanced = cmd.revision > watermark.revision || cmd.updatedAt > watermark.updatedAt;
          if (!versionAdvanced) {
            isStalePush = true;
          }
        }
        if (!isStalePush && acceptedWatermark && pushEpoch !== undefined && pushEpoch === acceptedWatermark.globalEpoch) {
          // Reject out-of-order delayed older frames arriving after an already-recovered push.
          if (cmd.revision < acceptedWatermark.revision || (cmd.revision === acceptedWatermark.revision && cmd.updatedAt < acceptedWatermark.updatedAt)) {
            isStalePush = true;
          }
        }
        if (isStalePush) {
          // Ignore stale/delayed frame cleanly WITHOUT wiping an already-recovered or unaffected overlay.
          return;
        }
        setLiveProtectedUserIdentityOverlay(
          parsedEntries.length > 0 && hasExplicitTargets
            ? {
                content: '',
                entries: parsedEntries,
                aclEpoch: pushEpoch ?? currentGlobalEpoch,
                serverRevision: cmd.revision,
                serverUpdatedAt: cmd.updatedAt,
                authorizedSessionNames: authorizedSessions!,
              }
            : null,
        );
        await applyUserCloudSync({
          deleted: false, content: stripped, contentHash: effectiveContentHash,
          revision: cmd.revision, updatedAt: cmd.updatedAt, source: 'web',
        });
        recordAcceptedPlainUserPush(cmd.revision, cmd.updatedAt, deleteSeqBefore, connectionEpochAtReceive);
        if (getGlobalAclInvalidationSeq() !== globalSeqBefore) {
          setLiveProtectedUserIdentityOverlay(null);
        }
      } else {
        return;
      }
      await syncSessionIdentities();
    } catch {
      // Best-effort: the next push or the periodic local reconciliation catches up.
    }
  });
}

/** Daemon -> server, once at startup: propose the scope keys this daemon owns for migration. */
export async function requestSessionIdentityMigration(serverLink: ServerLink): Promise<void> {
  if (await isSessionIdentityMigrated()) return;
  const sessions = listSessions().filter((session) => session.state !== 'stopped');
  const candidates = new Map<string, { scope: SessionIdentityScope; scopeKey: string }>();
  for (const session of sessions) {
    const projectKey = sessionIdentityCanonicalProjectKey({ contextNamespace: session.contextNamespace });
    if (projectKey) candidates.set(`project\0${projectKey}`, { scope: SESSION_IDENTITY_SCOPES.PROJECT, scopeKey: projectKey });
    // SESSION scope needs this daemon's own bound serverId; resolved lazily below.
  }
  const { loadCredentials } = await import('../bind/bind-flow.js');
  const serverId = (await loadCredentials().catch(() => undefined))?.serverId;
  if (serverId) {
    for (const session of sessions) {
      const sessionKey = sessionIdentitySessionKey(serverId, session.name);
      candidates.set(`session\0${sessionKey}`, { scope: SESSION_IDENTITY_SCOPES.SESSION, scopeKey: sessionKey });
    }
  }
  if (candidates.size === 0) {
    // Nothing local to migrate yet (no sessions at first boot); try again
    // once real sessions exist rather than marking done prematurely.
    return;
  }
  serverLink.send({
    type: SESSION_IDENTITY_WS.MIGRATE_REQUEST,
    requestId: `identity-migrate-${Date.now()}`,
    candidates: [...candidates.values()],
  });
}

/** Server -> daemon: the content it still had for our proposed candidates. */
export async function handleSessionIdentityMigrateResponse(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const rows = Array.isArray(cmd.rows) ? cmd.rows : [];
  const confirmed: Array<{ scope: SessionIdentityScope; scopeKey: string; contentHash: string }> = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const entry = row as Record<string, unknown>;
    const scope = entry.scope === 'project' || entry.scope === 'session' ? entry.scope : undefined;
    const scopeKey = typeof entry.scopeKey === 'string' ? entry.scopeKey : undefined;
    const content = typeof entry.content === 'string' ? entry.content : undefined;
    const contentHash = typeof entry.contentHash === 'string' ? entry.contentHash : undefined;
    const revision = typeof entry.revision === 'number' ? entry.revision : undefined;
    const updatedAt = typeof entry.updatedAt === 'number' ? entry.updatedAt : undefined;
    if (!scope || !scopeKey || content === undefined || !contentHash || revision === undefined || updatedAt === undefined) continue;
    const originalContentHash = typeof entry.originalContentHash === 'string' && entry.originalContentHash.trim()
      ? entry.originalContentHash.trim()
      : contentHash;
    if (scope === SESSION_IDENTITY_SCOPES.PROJECT) {
      if (isLocalProjectIdentityOverrideKey(scopeKey) || !isCanonicalProjectIdentityKey(scopeKey)) continue;
      let confirmedApplied = false;
      await enqueueProjectPush(scopeKey, async () => {
        const outcome = await applyCanonicalProjectCloudSync({
          scopeKey,
          deleted: false,
          revision,
          updatedAt,
          content,
          contentHash,
          onlyIfAbsent: true,
        });
        confirmedApplied = outcome.applied && Boolean(outcome.profile);
      });
      if (confirmedApplied) confirmed.push({ scope, scopeKey, contentHash: originalContentHash });
      continue;
    }
    const { content: syncedContent, truncated } = truncateSessionIdentityForSync(content, scope);
    if (!syncedContent) continue;
    const effectiveHash = truncated
      ? createHash('sha256').update(syncedContent, 'utf8').digest('hex')
      : contentHash;
    // Never clobber content this daemon already has locally (e.g. it wrote
    // its own copy between requesting and receiving this migrate response).
    const existing = await getLocalSessionIdentityProfile(scope, scopeKey);
    if (existing) continue;
    const persisted = await putLocalSessionIdentityProfileExact({
      scope, scopeKey, content: syncedContent, contentHash: effectiveHash, revision, updatedAt, source: 'mcp',
    });
    if (persisted.contentHash === effectiveHash) {
      confirmed.push({ scope, scopeKey, contentHash: originalContentHash });
    }
  }
  // Mark done regardless of `rows.length` -- an empty response means the
  // server had nothing left for these candidates, which is success too.
  await markSessionIdentityMigrated();
  if (confirmed.length > 0) {
    serverLink.send({ type: SESSION_IDENTITY_WS.MIGRATE_CONFIRM, confirmed });
  }
  void syncSessionIdentities();
}

const syncedCanonicalProjectsOnLink = new Set<string>();
let lastSyncedActiveProjectKeysSignature: string | null = null;
let projectSyncBatchSeq = 0;

export function resetSyncedCanonicalProjectCache(): void {
  syncedCanonicalProjectsOnLink.clear();
  lastSyncedActiveProjectKeysSignature = null;
}

function collectActiveCanonicalProjectKeys(listLocalSessions: typeof listSessions): string[] {
  const sessions = listLocalSessions().filter((session) => session.state !== 'stopped');
  const seen = new Set<string>();
  for (const session of sessions) {
    const projectKey = sessionIdentityCanonicalProjectKey({ contextNamespace: session.contextNamespace });
    if (projectKey) seen.add(projectKey);
  }
  return [...seen].sort();
}

/**
 * Daemon -> server: demand-filtered delta sync for canonical cross-device PROJECT
 * identities. Sends ONLY active canonical project keys held on this daemon along
 * with their locally persisted synced hashes (never local overrides or non-git names).
 */
export async function requestProjectIdentitySync(
  serverLink: Pick<ServerLink, 'send'>,
  deps: {
    listLocalSessions?: typeof listSessions;
    listLocalMetadata?: typeof listLocalSessionIdentityMetadata;
  } = {},
  options: { force?: boolean } = {},
): Promise<void> {
  const canonicalKeys = collectActiveCanonicalProjectKeys(deps.listLocalSessions ?? listSessions);
  const signature = canonicalKeys.join('\0');
  if (!options.force && lastSyncedActiveProjectKeysSignature === signature) return;

  lastSyncedActiveProjectKeysSignature = signature;
  syncedCanonicalProjectsOnLink.clear();
  for (const key of canonicalKeys) syncedCanonicalProjectsOnLink.add(key);

  if (canonicalKeys.length === 0) {
    serverLink.send({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      projects: [],
    });
    return;
  }

  const metadataRows = await (deps.listLocalMetadata ?? listLocalSessionIdentityMetadata)().catch(() => []);
  const projectMetaByKey = new Map<string, { contentHash: string; revision: number }>();
  for (const row of metadataRows) {
    if (row.scope === SESSION_IDENTITY_SCOPES.PROJECT && !isLocalProjectIdentityOverrideKey(row.scopeKey)) {
      projectMetaByKey.set(row.scopeKey, { contentHash: row.contentHash, revision: row.revision });
    }
  }

  const projects: SessionIdentityProjectSyncCandidate[] = canonicalKeys.map((scopeKey) => {
    const meta = projectMetaByKey.get(scopeKey);
    return meta
      ? { scopeKey, contentHash: meta.contentHash, revision: meta.revision }
      : { scopeKey };
  });

  if (projects.length <= SESSION_IDENTITY_SYNC_MAX_PROFILES) {
    serverLink.send({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      projects,
    });
    return;
  }

  const totalChunks = Math.ceil(projects.length / SESSION_IDENTITY_SYNC_MAX_PROFILES);
  const batchId = `psync-${Date.now()}-${++projectSyncBatchSeq}`;
  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
    const start = chunkIndex * SESSION_IDENTITY_SYNC_MAX_PROFILES;
    const chunk = projects.slice(start, start + SESSION_IDENTITY_SYNC_MAX_PROFILES);
    serverLink.send({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      projects: chunk,
      batchId,
      chunkIndex,
      totalChunks,
    });
  }
}

export async function syncActiveProjectSubscriptions(
  serverLink: Pick<ServerLink, 'send'>,
  deps: {
    listLocalSessions?: typeof listSessions;
    listLocalMetadata?: typeof listLocalSessionIdentityMetadata;
  } = {},
): Promise<void> {
  let canonicalKeys: string[];
  try {
    canonicalKeys = collectActiveCanonicalProjectKeys(deps.listLocalSessions ?? listSessions);
  } catch {
    return;
  }
  const signature = canonicalKeys.join('\0');
  if (lastSyncedActiveProjectKeysSignature === signature) return;
  await requestProjectIdentitySync(serverLink, deps, { force: true });
}

export function maybeSyncCanonicalProjectForSession(
  session: Pick<SessionRecord, 'state' | 'contextNamespace'> | null | undefined,
  serverLink: Pick<ServerLink, 'send'> | null | undefined,
  deps: {
    listLocalMetadata?: typeof listLocalSessionIdentityMetadata;
  } = {},
): void {
  if (!session || !serverLink || session.state === 'stopped') return;
  const projectKey = sessionIdentityCanonicalProjectKey({ contextNamespace: session.contextNamespace });
  if (!projectKey || syncedCanonicalProjectsOnLink.has(projectKey)) return;
  syncedCanonicalProjectsOnLink.add(projectKey);
  lastSyncedActiveProjectKeysSignature = [...syncedCanonicalProjectsOnLink].sort().join('\0');
  void (async () => {
    const metadataRows = await (deps.listLocalMetadata ?? listLocalSessionIdentityMetadata)().catch(() => []);
    const meta = metadataRows.find((row) => row.scope === SESSION_IDENTITY_SCOPES.PROJECT && row.scopeKey === projectKey);
    const candidate: SessionIdentityProjectSyncCandidate = meta
      ? { scopeKey: projectKey, contentHash: meta.contentHash, revision: meta.revision }
      : { scopeKey: projectKey };
    serverLink.send({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      projects: [candidate],
      incremental: true,
    });
  })().catch(() => {});
}
