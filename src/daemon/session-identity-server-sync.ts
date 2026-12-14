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
  SESSION_IDENTITY_WS,
  type SessionIdentityProjectSyncCandidate,
} from '../../shared/session-identity-ws.js';
import {
  SESSION_IDENTITY_SCOPES,
  SESSION_IDENTITY_SYNC_MAX_PROFILES,
  isCanonicalProjectIdentityKey,
  isLocalProjectIdentityOverrideKey,
  sessionIdentityCanonicalProjectKey,
  sessionIdentityProjectKey,
  sessionIdentitySessionKey,
  truncateSessionIdentityForSync,
  type SessionIdentityScope,
} from '../../shared/session-identity.js';
import { listSessions, type SessionRecord } from '../store/session-store.js';
import type { ServerLink } from './server-link.js';
import {
  getLocalSessionIdentityProfile,
  isSessionIdentityMigrated,
  listLocalSessionIdentityMetadata,
  markSessionIdentityMigrated,
  putLocalSessionIdentityProfile,
  putLocalSessionIdentityProfileExact,
  removeLocalSessionIdentityProfile,
  removeLocalSessionIdentityProfileQuiet,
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
    reply({ status: 'error', error: 'identity_op_invalid' });
  } catch (err) {
    reply({ status: 'error', error: err instanceof Error ? err.message : String(err) });
  }
}

/** Server -> daemon: USER or canonical PROJECT content changed (or was cleared) -- apply it locally. */
export async function handleSessionIdentityPush(cmd: Record<string, unknown>): Promise<void> {
  if (cmd.scope === SESSION_IDENTITY_SCOPES.PROJECT) {
    const scopeKey = typeof cmd.scopeKey === 'string' ? cmd.scopeKey.trim() : '';
    if (!scopeKey || isLocalProjectIdentityOverrideKey(scopeKey) || !isCanonicalProjectIdentityKey(scopeKey)) {
      return;
    }
    try {
      const existing = await getLocalSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PROJECT, scopeKey);
      if (cmd.deleted === true) {
        if (typeof cmd.updatedAt === 'number' && Number.isFinite(cmd.updatedAt) && existing && existing.updatedAt > cmd.updatedAt) {
          return;
        }
        await removeLocalSessionIdentityProfileQuiet(SESSION_IDENTITY_SCOPES.PROJECT, scopeKey);
        await syncSessionIdentities();
        return;
      }
      if (typeof cmd.content !== 'string') return;
      const revision = typeof cmd.revision === 'number' && Number.isFinite(cmd.revision) ? cmd.revision : 1;
      const updatedAt = typeof cmd.updatedAt === 'number' && Number.isFinite(cmd.updatedAt) ? cmd.updatedAt : Date.now();
      const { content, truncated } = truncateSessionIdentityForSync(cmd.content, SESSION_IDENTITY_SCOPES.PROJECT);
      if (!content) return;
      const contentHash = !truncated && typeof cmd.contentHash === 'string' && cmd.contentHash
        ? cmd.contentHash
        : createHash('sha256').update(content, 'utf8').digest('hex');
      if (existing) {
        if (existing.contentHash === contentHash && existing.revision === revision) {
          return;
        }
        if (updatedAt < existing.updatedAt || (updatedAt === existing.updatedAt && revision < existing.revision)) {
          return;
        }
      }
      await putLocalSessionIdentityProfileExact({
        scope: SESSION_IDENTITY_SCOPES.PROJECT,
        scopeKey,
        content,
        contentHash,
        revision,
        updatedAt,
        source: 'web',
      });
      await syncSessionIdentities();
    } catch {
      // Best-effort: reconnect delta sync catches up cleanly.
    }
    return;
  }
  if (cmd.scope !== 'user') return;
  try {
    if (cmd.deleted === true) {
      const currentGlobalEpoch = Math.max(getKnownServerAclEpochWatermark(), getLastKnownEffectiveAclEpoch());
      const pushEpoch = typeof cmd.aclEpoch === 'number' && Number.isFinite(cmd.aclEpoch)
        ? Math.trunc(cmd.aclEpoch)
        : undefined;
      if (pushEpoch !== undefined && pushEpoch < currentGlobalEpoch) {
        return;
      }
      setLiveProtectedUserIdentityOverlay(null);
      await removeLocalSessionIdentityProfileQuiet(SESSION_IDENTITY_SCOPES.USER, '');
    } else if (typeof cmd.content === 'string' && typeof cmd.contentHash === 'string'
      && typeof cmd.revision === 'number' && typeof cmd.updatedAt === 'number') {
      const { stripped, protectedOverlay } = stripProtectedCloudDocsFromUserIdentity(cmd.content);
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
      await putLocalSessionIdentityProfileExact({
        scope: SESSION_IDENTITY_SCOPES.USER, scopeKey: '', content: stripped, contentHash: cmd.contentHash,
        revision: cmd.revision, updatedAt: cmd.updatedAt, source: 'web',
      });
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
}

/** Daemon -> server, once at startup: propose the scope keys this daemon owns for migration. */
export async function requestSessionIdentityMigration(serverLink: ServerLink): Promise<void> {
  if (await isSessionIdentityMigrated()) return;
  const sessions = listSessions().filter((session) => session.state !== 'stopped');
  const candidates = new Map<string, { scope: SessionIdentityScope; scopeKey: string }>();
  for (const session of sessions) {
    const projectKey = sessionIdentityProjectKey({ contextNamespace: session.contextNamespace, project: session.projectName });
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
    // Never clobber content this daemon already has locally (e.g. it wrote
    // its own copy between requesting and receiving this migrate response).
    const existing = await getLocalSessionIdentityProfile(scope, scopeKey);
    if (existing) continue;
    const { content: syncedContent, truncated } = truncateSessionIdentityForSync(content, scope);
    if (!syncedContent) continue;
    const effectiveHash = truncated
      ? createHash('sha256').update(syncedContent, 'utf8').digest('hex')
      : contentHash;
    const persisted = await putLocalSessionIdentityProfileExact({
      scope, scopeKey, content: syncedContent, contentHash: effectiveHash, revision, updatedAt, source: 'mcp',
    });
    if (persisted.contentHash === contentHash) confirmed.push({ scope, scopeKey, contentHash });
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

export function resetSyncedCanonicalProjectCache(): void {
  syncedCanonicalProjectsOnLink.clear();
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
): Promise<void> {
  const sessions = (deps.listLocalSessions ?? listSessions)().filter((session) => session.state !== 'stopped');
  const canonicalKeys: string[] = [];
  const seen = new Set<string>();
  for (const session of sessions) {
    const projectKey = sessionIdentityCanonicalProjectKey({ contextNamespace: session.contextNamespace });
    if (!projectKey || seen.has(projectKey)) continue;
    seen.add(projectKey);
    canonicalKeys.push(projectKey);
    if (canonicalKeys.length >= SESSION_IDENTITY_SYNC_MAX_PROFILES) break;
  }
  if (canonicalKeys.length === 0) return;

  const metadataRows = await (deps.listLocalMetadata ?? listLocalSessionIdentityMetadata)().catch(() => []);
  const projectMetaByKey = new Map<string, { contentHash: string; revision: number }>();
  for (const row of metadataRows) {
    if (row.scope === SESSION_IDENTITY_SCOPES.PROJECT && !isLocalProjectIdentityOverrideKey(row.scopeKey)) {
      projectMetaByKey.set(row.scopeKey, { contentHash: row.contentHash, revision: row.revision });
    }
  }

  const projects: SessionIdentityProjectSyncCandidate[] = canonicalKeys.map((scopeKey) => {
    syncedCanonicalProjectsOnLink.add(scopeKey);
    const meta = projectMetaByKey.get(scopeKey);
    return meta
      ? { scopeKey, contentHash: meta.contentHash, revision: meta.revision }
      : { scopeKey };
  });

  serverLink.send({
    type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
    projects,
  });
}

export function maybeSyncCanonicalProjectForSession(
  session: Pick<SessionRecord, 'state' | 'contextNamespace'> | null | undefined,
  serverLink: Pick<ServerLink, 'send'> | null | undefined,
): void {
  if (!session || !serverLink || session.state === 'stopped') return;
  const projectKey = sessionIdentityCanonicalProjectKey({ contextNamespace: session.contextNamespace });
  if (!projectKey || syncedCanonicalProjectsOnLink.has(projectKey)) return;
  syncedCanonicalProjectsOnLink.add(projectKey);
  void requestProjectIdentitySync(serverLink).catch(() => {});
}
