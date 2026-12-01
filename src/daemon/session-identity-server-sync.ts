/**
 * Daemon-side handling of the server<->daemon WS identity protocol
 * (shared/session-identity-ws.ts). Never HTTP (owner rule,
 * tsk_cd_identity_daemon_storage) -- the daemon is the sole content owner
 * for PROJECT/SESSION scope and answers the server's requests locally; for
 * USER scope (content stays server-side) it applies whatever the server
 * pushes and reports its own local writes back.
 */
import { SESSION_IDENTITY_WS } from '../../shared/session-identity-ws.js';
import {
  SESSION_IDENTITY_SCOPES,
  sessionIdentityProjectKey,
  sessionIdentitySessionKey,
  type SessionIdentityScope,
} from '../../shared/session-identity.js';
import { listSessions } from '../store/session-store.js';
import type { ServerLink } from './server-link.js';
import {
  getLocalSessionIdentityProfile,
  isSessionIdentityMigrated,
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
      });
      reply({ status: 'ok', contentHash: profile.contentHash, revision: profile.revision, updatedAt: profile.updatedAt });
      void syncSessionIdentities();
      return;
    }
    if (op === 'delete') {
      await removeLocalSessionIdentityProfile(scope, scopeKey);
      reply({ status: 'ok' });
      void syncSessionIdentities();
      return;
    }
    reply({ status: 'error', error: 'identity_op_invalid' });
  } catch (err) {
    reply({ status: 'error', error: err instanceof Error ? err.message : String(err) });
  }
}

/** Server -> daemon: USER-scope content changed (or was cleared) -- apply it locally. */
export async function handleSessionIdentityPush(cmd: Record<string, unknown>): Promise<void> {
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
    const persisted = await putLocalSessionIdentityProfileExact({
      scope, scopeKey, content, contentHash, revision, updatedAt, source: 'mcp',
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
