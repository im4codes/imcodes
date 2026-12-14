import { createHash, randomUUID } from 'node:crypto';
import type { Context, Input } from 'hono';
import type { Env } from '../env.js';
import {
  deleteCanonicalProjectIdentityAtomic,
  deleteSessionIdentityProfile,
  deleteSessionIdentityMetadata,
  emitSessionIdentityNotify,
  executeCanonicalProjectBackfill,
  getSessionIdentityProfile,
  getSessionIdentityProfileState,
  getSessionIdentityMetadata,
  projectProfileForSync,
  upsertCanonicalProjectIdentityAtomic,
  upsertSessionIdentityMetadata,
  upsertSessionIdentityProfile,
} from '../db/session-identity-queries.js';
import { WsBridge } from '../ws/bridge.js';
import { resolveHttpShareAccess } from './share-http-auth.js';
import { resolveServerMembershipRole } from '../security/authorization.js';
import type { Database } from '../db/client.js';
import logger from '../util/logger.js';
import { getPodIdentity } from '../util/pod-identity.js';
import {
  SESSION_IDENTITY_CAPABILITY_PROJECT_SYNC_V1,
  SESSION_IDENTITY_LOCAL_RPC_TIMEOUT_MS,
} from '../../../shared/session-identity-ws.js';
import {
  SESSION_IDENTITY_SCOPES,
  SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS,
  isCanonicalProjectIdentityKey,
  isLocalProjectIdentityOverrideKey,
  isSessionIdentityScope,
  normalizeSessionIdentityContent,
  parseLocalProjectIdentityOverrideKey,
  sessionIdentityContentLength,
  sessionIdentityLocalProjectOverrideKey,
  type SessionIdentityScope,
  sessionIdentityContentError,
  sessionIdentityScopeKeyError,
} from '../../../shared/session-identity.js';

type IdentityHttpEnv<TVariables extends object> = { Bindings: Env; Variables: TVariables };

function readScope<TVariables extends object, TPath extends string, TInput extends Input>(
  c: Context<IdentityHttpEnv<TVariables>, TPath, TInput>,
) {
  const scope = c.req.query('scope');
  return isSessionIdentityScope(scope) ? scope : null;
}

function normalizedScopeKey(scope: ReturnType<typeof readScope>, raw: unknown): string | null {
  if (!scope || sessionIdentityScopeKeyError(scope, raw) !== null) return null;
  return scope === SESSION_IDENTITY_SCOPES.USER ? '' : String(raw).trim();
}

/**
 * Resolves the authoritative scope key for a session-bound request. A string
 * replaces whatever key the browser sent; null keeps the browser's key.
 */
export type SessionIdentityCanonicalScopeKey = (scope: SessionIdentityScope) => string | null;

function resolveScopeKey(
  scope: ReturnType<typeof readScope>,
  raw: unknown,
  canonical?: SessionIdentityCanonicalScopeKey,
  failClosedOnNullCanonical = false,
): string | null {
  const resolved = scope && canonical ? canonical(scope) : null;
  if (canonical && resolved === null && failClosedOnNullCanonical && scope !== SESSION_IDENTITY_SCOPES.PAIR && scope !== SESSION_IDENTITY_SCOPES.USER) {
    return null;
  }
  return normalizedScopeKey(scope, resolved ?? raw);
}

function isLocalOnlyFlag(raw: unknown): boolean {
  return raw === true || raw === 'true' || raw === '1';
}

function resolveProjectIdentityTarget(
  rawScopeKey: string,
  serverId: string | undefined,
  localOnly: boolean,
  bridgeCanonicalHint?: boolean,
): { ok: true; scopeKey: string; isCrossDeviceCanonical: boolean } | { ok: false; error: string } {
  if (isLocalProjectIdentityOverrideKey(rawScopeKey)) {
    const parsed = parseLocalProjectIdentityOverrideKey(rawScopeKey);
    if (!parsed) return { ok: false, error: 'identity_scope_key_invalid' };
    if (serverId && parsed.serverId !== serverId) {
      return { ok: false, error: 'identity_scope_key_invalid' };
    }
    return { ok: true, scopeKey: rawScopeKey, isCrossDeviceCanonical: false };
  }
  if (localOnly) {
    if (!serverId) {
      return { ok: false, error: 'identity_server_required' };
    }
    if (isCanonicalProjectIdentityKey(rawScopeKey) || bridgeCanonicalHint === true) {
      const overrideKey = sessionIdentityLocalProjectOverrideKey(serverId, rawScopeKey);
      if (!overrideKey) return { ok: false, error: 'identity_scope_key_invalid' };
      return { ok: true, scopeKey: overrideKey, isCrossDeviceCanonical: false };
    }
    return { ok: true, scopeKey: rawScopeKey, isCrossDeviceCanonical: false };
  }
  const isCanonical = isCanonicalProjectIdentityKey(rawScopeKey) || bridgeCanonicalHint === true;
  return { ok: true, scopeKey: rawScopeKey, isCrossDeviceCanonical: isCanonical };
}

function sessionCanonicalHint(serverId: string | undefined, sessionName: string | undefined): boolean | undefined {
  if (!serverId || !sessionName) return undefined;
  const bridge = WsBridge.get(serverId) as { resolveSessionIdentityProjectInfo?: (name: string) => { isCanonical: boolean } | null };
  return bridge.resolveSessionIdentityProjectInfo?.(sessionName)?.isCanonical;
}

function maybeSyncLegacyProjectDaemon(
  serverId: string | undefined,
  payload: { op: 'set' | 'delete'; scopeKey: string; content?: string; sourceFile?: string },
): void {
  if (!serverId) return;
  const bridge = WsBridge.get(serverId) as {
    isDaemonConnected?: () => boolean;
    hasDaemonCapability?: (cap: string) => boolean;
    sendSessionIdentityLocalRequest?: (
      requestId: string,
      req: { op: 'get' | 'set' | 'delete'; scope: 'project' | 'session' | 'pair'; scopeKey: string; content?: string; source?: 'web' | 'mcp'; sourceFile?: string },
      timeoutMs?: number,
    ) => Promise<Record<string, unknown>>;
  };
  if (bridge.isDaemonConnected?.() !== true) return;
  if (bridge.hasDaemonCapability?.(SESSION_IDENTITY_CAPABILITY_PROJECT_SYNC_V1) === true) return;
  void bridge.sendSessionIdentityLocalRequest?.(
    `identity-legacy-${randomUUID()}`,
    {
      op: payload.op,
      scope: SESSION_IDENTITY_SCOPES.PROJECT,
      scopeKey: payload.scopeKey,
      ...(payload.content !== undefined ? { content: payload.content } : {}),
      ...(payload.op === 'set' ? { source: 'web' as const } : {}),
      ...(payload.sourceFile ? { sourceFile: payload.sourceFile } : {}),
    },
    SESSION_IDENTITY_LOCAL_RPC_TIMEOUT_MS,
  ).catch(() => {});
}

/**
 * PROJECT/SESSION identity lives on the server's daemon and is rendered into the prompt of every agent of the project, so changing it is
 * as sensitive as writing to the owner's sessions. Owner, or a participant of the WHOLE server (a session-scoped share cannot edit
 * project/session identity); viewers and non-members are refused. Returns the refusal, or null when allowed.
 */
export async function denyIdentityServerAccess<
  TVariables extends object, TPath extends string, TInput extends Input,
>(
  c: Context<IdentityHttpEnv<TVariables>, TPath, TInput>,
  serverId: string,
): Promise<Response | null> {
  const actingUserId = (c as unknown as { get(name: string): unknown }).get('userId');
  if (typeof actingUserId !== 'string' || !actingUserId) {
    return c.json({ error: 'forbidden', reason: 'not_authorized_for_server' }, 403);
  }
  const access = await resolveHttpShareAccess(c.env.DB, {
    serverId,
    userId: actingUserId,
    target: { kind: 'server', serverId },
  });
  if (access.actor.kind === 'none') {
    return c.json({ error: 'forbidden', reason: 'not_authorized_for_server' }, 403);
  }
  if (access.actor.kind === 'share'
    && (access.actor.effectiveActorRole !== 'participant' || access.shareProvenance !== 'server')) {
    return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
  }
  return null;
}

/**
 * A PROJECT/SESSION daemon-local RPC call, shared by get/set/delete below.
 * Never HTTP: the daemon is reached only over its existing WebSocket, so a
 * flaky daemon<->server HTTP link can never make this hang or 502.
 */
async function callDaemonLocal<
  TVariables extends object, TPath extends string, TInput extends Input,
>(
  c: Context<IdentityHttpEnv<TVariables>, TPath, TInput>,
  serverId: string | undefined,
  payload: { op: 'get' | 'set' | 'delete'; scope: 'project' | 'session' | 'pair'; scopeKey: string; content?: string; source?: 'web' | 'mcp'; sourceFile?: string; sessionName?: string },
  sessionCoveredParticipant = false,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  if (!serverId) {
    return { ok: false, response: c.json({ error: 'identity_server_required' }, 400) };
  }
  // The ONE admission point for every route that relays to a daemon: `serverId` arrives from the request (a query string on the flat
  // route), so being logged in says nothing about this server. The acting user must be its owner or a whole-server participant;
  // without this any registered user could read/overwrite/delete PROJECT/SESSION identity on someone else's daemon.
  if (!sessionCoveredParticipant) {
    const denied = await denyIdentityServerAccess(c, serverId);
    if (denied) return { ok: false, response: denied };
  }
  const bridge = WsBridge.get(serverId);
  if (!bridge.isDaemonConnected()) {
    return { ok: false, response: c.json({ error: 'daemon_offline' }, 409) };
  }
  try {
    const body = await bridge.sendSessionIdentityLocalRequest(
      `identity-${randomUUID()}`,
      payload,
      SESSION_IDENTITY_LOCAL_RPC_TIMEOUT_MS,
    );
    if (body.status !== 'ok') {
      return { ok: false, response: c.json({ error: typeof body.error === 'string' ? body.error : 'identity_local_failed' }, 502) };
    }
    return { ok: true, body };
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'daemon_offline';
    const status = reason === 'timeout' ? 504 : 409;
    return { ok: false, response: c.json({ error: reason === 'timeout' ? 'daemon_timeout' : 'daemon_offline' }, status) };
  }
}

async function denyCrossDeviceCanonicalProjectAccess(
  db: Database,
  actingUserId: string | undefined,
  ownerUserId: string,
  serverId?: string,
): Promise<boolean> {
  if (!actingUserId || actingUserId !== ownerUserId) return true;
  if (serverId) {
    const role = await resolveServerMembershipRole(db, serverId, actingUserId);
    if (role !== 'owner') return true;
  }
  return false;
}

/** Shared HTTP implementation; callers supply the authoritative profile owner. */
export async function handleSessionIdentityGet<
  TVariables extends object,
  TPath extends string,
  TInput extends Input,
>(
  c: Context<IdentityHttpEnv<TVariables>, TPath, TInput>,
  ownerUserId: string,
  canonicalScopeKey?: SessionIdentityCanonicalScopeKey,
  serverId?: string,
  sessionCoveredParticipant = false,
  sessionName?: string,
  concreteSessionShare = false,
): Promise<Response> {
  const actingUserId = c.get('userId' as never) as string | undefined;
  const scope = readScope(c);
  if (!scope) return c.json({ error: 'identity_scope_invalid' }, 400);
  if (scope === SESSION_IDENTITY_SCOPES.USER && (!actingUserId || actingUserId !== ownerUserId)) {
    return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
  }
  if (concreteSessionShare && scope === SESSION_IDENTITY_SCOPES.PROJECT) {
    return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
  }
  const localOnly = isLocalOnlyFlag(c.req.query('localOnly'));
  let scopeKey = concreteSessionShare && scope === SESSION_IDENTITY_SCOPES.PAIR
    ? ''
    : resolveScopeKey(scope, c.req.query('scopeKey'), canonicalScopeKey, !actingUserId || actingUserId !== ownerUserId);
  if (scopeKey === null) {
    if (scope === SESSION_IDENTITY_SCOPES.PAIR && (sessionCoveredParticipant || sessionName)) {
      scopeKey = '';
    } else {
      return c.json({ error: 'identity_scope_key_invalid' }, 400);
    }
  }
  if (scope === SESSION_IDENTITY_SCOPES.USER) {
    const profile = await getSessionIdentityProfile(c.env.DB, ownerUserId, scope, scopeKey);
    return c.json({ profile });
  }
  let projectCanonicalFlag: boolean | undefined;
  if (scope === SESSION_IDENTITY_SCOPES.PROJECT) {
    const resolvedProject = resolveProjectIdentityTarget(
      scopeKey,
      serverId,
      localOnly,
      sessionCanonicalHint(serverId, sessionName),
    );
    if (!resolvedProject.ok) {
      return c.json({ error: resolvedProject.error }, 400);
    }
    scopeKey = resolvedProject.scopeKey;
    projectCanonicalFlag = resolvedProject.isCrossDeviceCanonical;
    if (resolvedProject.isCrossDeviceCanonical) {
      const canonicalScopeKey = resolvedProject.scopeKey;
      // P0: cross-device canonical PROJECT identity is strictly owner-only (including when ?serverId= is passed on /api/session-identities).
      if (await denyCrossDeviceCanonicalProjectAccess(c.env.DB, actingUserId, ownerUserId, serverId)) {
        return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
      }
      const state = await getSessionIdentityProfileState(c.env.DB, ownerUserId, scope, canonicalScopeKey);
      if (state?.isDeleted) {
        return c.json({ profile: null, scopeKey: canonicalScopeKey, canonicalProject: true });
      }
      if (state && state.hasContent) {
        const projected = projectProfileForSync(state.profile);
        return c.json({ profile: projected.profile, canonicalProject: true });
      }
      const bridge = serverId ? WsBridge.get(serverId) : null;
      if (serverId && bridge?.isDaemonConnected()) {
        let daemonFailedResponse: Response | null = null;
        const outcome = await executeCanonicalProjectBackfill(c.env.DB, {
          userId: ownerUserId,
          scopeKey: canonicalScopeKey,
          fetchLocalContent: async () => {
            const daemon = await callDaemonLocal(
              c,
              serverId,
              { op: 'get', scope, scopeKey: canonicalScopeKey },
              sessionCoveredParticipant,
            );
            if (!daemon.ok) {
              daemonFailedResponse = daemon.response;
              return null;
            }
            const raw = daemon.body.content;
            return daemon.body.contentHash !== undefined && typeof raw === 'string' && raw.trim() ? raw : null;
          },
        });
        if (outcome.status === 'deleted') {
          return c.json({ profile: null, scopeKey: canonicalScopeKey, canonicalProject: true });
        }
        if (outcome.status === 'already_populated') {
          return c.json({ profile: projectProfileForSync(outcome.state.profile).profile, canonicalProject: true });
        }
        if (outcome.status === 'backfilled') {
          WsBridge.pushProjectIdentityToLocalDaemons({
            userId: ownerUserId,
            scopeKey: canonicalScopeKey,
            deleted: false,
            content: outcome.profile.content,
            contentHash: outcome.profile.contentHash,
            revision: outcome.profile.revision,
            updatedAt: outcome.profile.updatedAt,
            excludeServerId: outcome.truncated ? undefined : serverId,
          });
          return c.json({ profile: outcome.profile, canonicalProject: true });
        }
        if (daemonFailedResponse) {
          if (state && !state.isDeleted) {
            return c.json({ profile: state.profile, contentUnavailable: true, canonicalProject: true });
          }
          const metadata = await getSessionIdentityMetadata(c.env.DB, ownerUserId, scope, canonicalScopeKey);
          if (metadata) return c.json({ profile: metadata, contentUnavailable: true, canonicalProject: true });
          return daemonFailedResponse;
        }
        if (outcome.status === 'hash_mismatch') {
          if (state && !state.isDeleted) {
            return c.json({ profile: state.profile, contentUnavailable: true, canonicalProject: true });
          }
          const metadata = await getSessionIdentityMetadata(c.env.DB, ownerUserId, scope, canonicalScopeKey);
          if (metadata) return c.json({ profile: metadata, contentUnavailable: true, canonicalProject: true });
        }
        return c.json({ profile: null, scopeKey: canonicalScopeKey, canonicalProject: true });
      }
      if (state && !state.isDeleted) {
        return c.json({ profile: state.profile, contentUnavailable: true, canonicalProject: true });
      }
      const metadata = await getSessionIdentityMetadata(c.env.DB, ownerUserId, scope, canonicalScopeKey);
      if (metadata) return c.json({ profile: metadata, contentUnavailable: true, canonicalProject: true });
      return c.json({ profile: null, scopeKey: canonicalScopeKey, canonicalProject: true });
    }
  }
  const daemon = await callDaemonLocal(c, serverId, {
    op: 'get', scope, scopeKey,
    ...(scope === SESSION_IDENTITY_SCOPES.PAIR && sessionName ? { sessionName } : {}),
  }, sessionCoveredParticipant);
  if (!daemon.ok) {
    // Non-canonical PROJECT scope never shares or reads server PG metadata.
    if (scope !== SESSION_IDENTITY_SCOPES.PROJECT) {
      const metadata = scopeKey ? await getSessionIdentityMetadata(c.env.DB, ownerUserId, scope, scopeKey) : null;
      if (metadata) return c.json({ profile: metadata, contentUnavailable: true });
    }
    return daemon.response;
  }
  const body = daemon.body;
  const returnedScopeKey = typeof body.scopeKey === 'string' && body.scopeKey ? body.scopeKey : (scopeKey || undefined);
  if (body.contentHash === undefined) {
    return c.json({
      profile: null,
      ...(returnedScopeKey ? { scopeKey: returnedScopeKey } : {}),
      ...(projectCanonicalFlag !== undefined ? { canonicalProject: projectCanonicalFlag } : {}),
    });
  }
  return c.json({
    profile: {
      scope, scopeKey: returnedScopeKey,
      content: typeof body.content === 'string' ? body.content : '',
      contentHash: body.contentHash,
      revision: typeof body.revision === 'number' ? body.revision : 1,
      updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : Date.now(),
      source: 'mcp',
    },
    ...(projectCanonicalFlag !== undefined ? { canonicalProject: projectCanonicalFlag } : {}),
  });
}

export async function handleSessionIdentityPut<
  TVariables extends object,
  TPath extends string,
  TInput extends Input,
>(
  c: Context<IdentityHttpEnv<TVariables>, TPath, TInput>,
  ownerUserId: string,
  canonicalScopeKey?: SessionIdentityCanonicalScopeKey,
  serverId?: string,
  sessionCoveredParticipant = false,
  sessionName?: string,
  concreteSessionShare = false,
): Promise<Response> {
  const actingUserId = c.get('userId' as never) as string | undefined;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return c.json({ error: 'identity_request_invalid' }, 400);
  const scope = isSessionIdentityScope(body.scope) ? body.scope : null;
  if (!scope) return c.json({ error: 'identity_scope_invalid' }, 400);
  if (scope === SESSION_IDENTITY_SCOPES.USER && (!actingUserId || actingUserId !== ownerUserId)) {
    return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
  }
  if (concreteSessionShare && scope === SESSION_IDENTITY_SCOPES.PROJECT) {
    return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
  }
  const localOnly = isLocalOnlyFlag(body.localOnly) || isLocalOnlyFlag(c.req.query('localOnly'));
  let scopeKey = concreteSessionShare && scope === SESSION_IDENTITY_SCOPES.PAIR
    ? ''
    : resolveScopeKey(scope, body.scopeKey, canonicalScopeKey, !actingUserId || actingUserId !== ownerUserId);
  if (scopeKey === null) {
    if (scope === SESSION_IDENTITY_SCOPES.PAIR && (sessionCoveredParticipant || sessionName)) {
      scopeKey = '';
    } else {
      return c.json({ error: 'identity_scope_key_invalid' }, 400);
    }
  }
  const contentReason = sessionIdentityContentError(body.content, scope);
  if (contentReason) return c.json({ error: contentReason }, 400);
  const content = normalizeSessionIdentityContent(String(body.content));
  const sourceFile = typeof body.sourceFile === 'string' ? body.sourceFile.trim() : '';
  if (Array.from(sourceFile).length > SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS || sourceFile.includes('\0')) {
    return c.json({ error: 'identity_source_file_invalid' }, 400);
  }
  if (scope === SESSION_IDENTITY_SCOPES.USER) {
    const resolvedScopeKey = scopeKey;
    const myOpSeq = WsBridge.nextUserIdentityOpSeq(ownerUserId);
    const { result, committedSeq } = await WsBridge.withUserIdentityDbMutation(ownerUserId, async () => {
      if (WsBridge.isUserIdentityOpSuperseded(ownerUserId, myOpSeq)) {
        return { result: 'revision_conflict' as const, committedSeq: null as number | null };
      }
      const row = await upsertSessionIdentityProfile(c.env.DB, {
        userId: ownerUserId,
        scope,
        scopeKey: resolvedScopeKey,
        content,
        contentHash: createHash('sha256').update(content).digest('hex'),
        source: 'web',
        sourceFile: sourceFile || undefined,
      });
      if (row === 'revision_conflict') {
        return { result: row, committedSeq: null as number | null };
      }
      const committedSeq = WsBridge.commitUserIdentityMutation(ownerUserId, myOpSeq);
      return { result: row, committedSeq };
    });
    // No expected revision is supplied: identity edits are explicit
    // last-write-wins operations. Keep the impossible defensive branch from
    // masquerading as an optimistic-lock conflict to the UI.
    if (result === 'revision_conflict' || committedSeq === null) return c.json({ error: 'identity_write_failed' }, 500);
    // Deliver to every online daemon of this account over WS -- never a
    // daemon-initiated HTTP poll (owner rule, tsk_cd_identity_daemon_storage).
    void WsBridge.pushEffectiveUserIdentityToOnlineDaemons(c.env.DB, ownerUserId, {
      preloadedPersonal: result,
      expectedCommittedSeq: committedSeq,
    }).catch(() => {});
    WsBridge.broadcastSessionIdentityChanged?.({
      ownerUserId,
      scope: SESSION_IDENTITY_SCOPES.USER,
      scopeKey: '',
      deleted: false,
      revision: result.revision,
      updatedAt: result.updatedAt,
      source: 'web',
    });
    void emitSessionIdentityNotify(c.env.DB, {
      userId: ownerUserId,
      scope: SESSION_IDENTITY_SCOPES.USER,
      scopeKey: '',
      revision: result.revision,
      deleted: false,
      source: 'web',
      updatedAt: result.updatedAt,
      originPodId: getPodIdentity(),
    }).catch(() => {});
    return c.json({ profile: result });
  }
  let putProjectCanonicalFlag: boolean | undefined;
  if (scope === SESSION_IDENTITY_SCOPES.PROJECT) {
    const resolvedProject = resolveProjectIdentityTarget(
      scopeKey,
      serverId,
      localOnly,
      sessionCanonicalHint(serverId, sessionName),
    );
    if (!resolvedProject.ok) {
      return c.json({ error: resolvedProject.error }, 400);
    }
    scopeKey = resolvedProject.scopeKey;
    putProjectCanonicalFlag = resolvedProject.isCrossDeviceCanonical;
    if (resolvedProject.isCrossDeviceCanonical) {
      if (await denyCrossDeviceCanonicalProjectAccess(c.env.DB, actingUserId, ownerUserId, serverId)) {
        return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
      }
      const resolvedScopeKey = scopeKey;
      const contentHash = createHash('sha256').update(content, 'utf8').digest('hex');
      const result = await upsertCanonicalProjectIdentityAtomic(c.env.DB, {
        userId: ownerUserId,
        scopeKey: resolvedScopeKey,
        content,
        contentHash,
        source: 'web',
        sourceFile: sourceFile || undefined,
      });
      WsBridge.pushProjectIdentityToLocalDaemons({
        userId: ownerUserId,
        scopeKey: resolvedScopeKey,
        deleted: false,
        content: result.content,
        contentHash: result.contentHash,
        revision: result.revision,
        updatedAt: result.updatedAt,
      });
      maybeSyncLegacyProjectDaemon(serverId, {
        op: 'set',
        scopeKey: resolvedScopeKey,
        content,
        ...(sourceFile ? { sourceFile } : {}),
      });
      WsBridge.broadcastSessionIdentityChanged?.({
        ownerUserId,
        scope: SESSION_IDENTITY_SCOPES.PROJECT,
        scopeKey: resolvedScopeKey,
        deleted: false,
        revision: result.revision,
        updatedAt: result.updatedAt,
        source: 'web',
      });
      return c.json({ profile: result, canonicalProject: true });
    }
  }
  const daemon = await callDaemonLocal(c, serverId, {
    op: 'set', scope, scopeKey, content, source: 'web', sourceFile: sourceFile || undefined,
    ...(scope === SESSION_IDENTITY_SCOPES.PAIR && sessionName ? { sessionName } : {}),
  }, sessionCoveredParticipant);
  if (!daemon.ok) return daemon.response;
  const daemonBody = daemon.body;
  if (typeof daemonBody.scopeKey === 'string' && daemonBody.scopeKey) {
    scopeKey = daemonBody.scopeKey;
  }
  const contentHash = typeof daemonBody.contentHash === 'string' ? daemonBody.contentHash : createHash('sha256').update(content, 'utf8').digest('hex');
  const revision = typeof daemonBody.revision === 'number' ? daemonBody.revision : 1;
  const updatedAt = typeof daemonBody.updatedAt === 'number' ? daemonBody.updatedAt : Date.now();
  // Non-canonical PROJECT and local:* overrides are strictly single-daemon local
  // and must never write into shared PG session_identity_metadata.
  if (scope === SESSION_IDENTITY_SCOPES.PROJECT) {
    WsBridge.broadcastSessionIdentityChanged?.({
      ownerUserId,
      scope,
      scopeKey,
      deleted: false,
      revision,
      updatedAt,
      source: 'web',
      localOverride: isLocalProjectIdentityOverrideKey(scopeKey),
      ...(serverId ? { serverId } : {}),
    });
    return c.json({
      profile: { scope, scopeKey, content, contentHash, revision, updatedAt, source: 'web' as const },
      canonicalProject: putProjectCanonicalFlag ?? false,
    });
  }
  try {
    const metadata = await upsertSessionIdentityMetadata(c.env.DB, {
      userId: ownerUserId, scope, scopeKey, contentHash,
      contentLength: sessionIdentityContentLength(content),
      source: 'web',
      sourceFile: sourceFile || undefined,
    });
    WsBridge.broadcastSessionIdentityChanged?.({
      ownerUserId,
      scope,
      scopeKey,
      deleted: false,
      revision: metadata.revision,
      updatedAt: metadata.updatedAt,
      source: 'web',
      ...(serverId ? { serverId } : {}),
      ...(sessionName ? { sessionName } : {}),
    });
    return c.json({ profile: { ...metadata, content } });
  } catch (err) {
    logger.warn({ err, scope, scopeKey }, 'session identity metadata projection write failed after a successful daemon-local save');
    WsBridge.broadcastSessionIdentityChanged?.({
      ownerUserId,
      scope,
      scopeKey,
      deleted: false,
      revision,
      updatedAt,
      source: 'web',
      ...(serverId ? { serverId } : {}),
      ...(sessionName ? { sessionName } : {}),
    });
    return c.json({ profile: { scope, scopeKey, content, contentHash, revision, updatedAt, source: 'web' as const } });
  }
}

export async function handleSessionIdentityDelete<
  TVariables extends object,
  TPath extends string,
  TInput extends Input,
>(
  c: Context<IdentityHttpEnv<TVariables>, TPath, TInput>,
  ownerUserId: string,
  canonicalScopeKey?: SessionIdentityCanonicalScopeKey,
  serverId?: string,
  sessionCoveredParticipant = false,
  sessionName?: string,
  concreteSessionShare = false,
): Promise<Response> {
  const actingUserId = c.get('userId' as never) as string | undefined;
  const scope = readScope(c);
  if (!scope) return c.json({ error: 'identity_scope_invalid' }, 400);
  if (scope === SESSION_IDENTITY_SCOPES.USER && (!actingUserId || actingUserId !== ownerUserId)) {
    return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
  }
  if (concreteSessionShare && scope === SESSION_IDENTITY_SCOPES.PROJECT) {
    return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
  }
  const localOnly = isLocalOnlyFlag(c.req.query('localOnly'));
  let scopeKey = concreteSessionShare && scope === SESSION_IDENTITY_SCOPES.PAIR
    ? ''
    : resolveScopeKey(scope, c.req.query('scopeKey'), canonicalScopeKey, !actingUserId || actingUserId !== ownerUserId);
  if (scopeKey === null) {
    if (scope === SESSION_IDENTITY_SCOPES.PAIR && (sessionCoveredParticipant || sessionName)) {
      scopeKey = '';
    } else {
      return c.json({ error: 'identity_scope_key_invalid' }, 400);
    }
  }
  if (scope === SESSION_IDENTITY_SCOPES.USER) {
    const resolvedScopeKey = scopeKey;
    const myOpSeq = WsBridge.nextUserIdentityOpSeq(ownerUserId);
    const { result, committedSeq } = await WsBridge.withUserIdentityDbMutation(ownerUserId, async () => {
      if (WsBridge.isUserIdentityOpSuperseded(ownerUserId, myOpSeq)) {
        return { result: 'not_found' as const, committedSeq: null as number | null };
      }
      const outcome = await deleteSessionIdentityProfile(c.env.DB, ownerUserId, scope, resolvedScopeKey);
      if (outcome === 'deleted') {
        const committedSeq = WsBridge.commitUserIdentityMutation(ownerUserId, myOpSeq);
        return { result: outcome, committedSeq };
      }
      WsBridge.markUserIdentityValidOp(ownerUserId, myOpSeq);
      return { result: outcome, committedSeq: null as number | null };
    });
    if (result === 'deleted' && committedSeq !== null) {
      void WsBridge.pushEffectiveUserIdentityToOnlineDaemons(c.env.DB, ownerUserId, {
        preloadedPersonal: null,
        expectedCommittedSeq: committedSeq,
      }).catch(() => {});
      const deletedAt = Date.now();
      WsBridge.broadcastSessionIdentityChanged?.({
        ownerUserId,
        scope: SESSION_IDENTITY_SCOPES.USER,
        scopeKey: '',
        deleted: true,
        updatedAt: deletedAt,
        source: 'web',
      });
      void emitSessionIdentityNotify(c.env.DB, {
        userId: ownerUserId,
        scope: SESSION_IDENTITY_SCOPES.USER,
        scopeKey: '',
        revision: 0,
        deleted: true,
        source: 'web',
        updatedAt: deletedAt,
        originPodId: getPodIdentity(),
      }).catch(() => {});
    }
    return c.json({ deleted: result === 'deleted' });
  }
  if (scope === SESSION_IDENTITY_SCOPES.PROJECT) {
    const resolvedProject = resolveProjectIdentityTarget(
      scopeKey,
      serverId,
      localOnly,
      sessionCanonicalHint(serverId, sessionName),
    );
    if (!resolvedProject.ok) {
      return c.json({ error: resolvedProject.error }, 400);
    }
    scopeKey = resolvedProject.scopeKey;
    if (resolvedProject.isCrossDeviceCanonical) {
      if (await denyCrossDeviceCanonicalProjectAccess(c.env.DB, actingUserId, ownerUserId, serverId)) {
        return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
      }
      const resolvedScopeKey = scopeKey;
      const outcome = await deleteCanonicalProjectIdentityAtomic(c.env.DB, {
        userId: ownerUserId,
        scopeKey: resolvedScopeKey,
        source: 'web',
      });
      if (outcome.tombstoneWritten) {
        WsBridge.pushProjectIdentityToLocalDaemons({
          userId: ownerUserId,
          scopeKey: resolvedScopeKey,
          deleted: true,
          revision: outcome.revision,
          updatedAt: outcome.deletedAt,
        });
      }
      if (outcome.deleted || outcome.tombstoneWritten) {
        maybeSyncLegacyProjectDaemon(serverId, { op: 'delete', scopeKey: resolvedScopeKey });
        WsBridge.broadcastSessionIdentityChanged?.({
          ownerUserId,
          scope: SESSION_IDENTITY_SCOPES.PROJECT,
          scopeKey: resolvedScopeKey,
          deleted: true,
          revision: outcome.revision,
          updatedAt: outcome.deletedAt,
          source: 'web',
        });
      }
      return c.json({ deleted: outcome.deleted });
    }
  }
  const daemon = await callDaemonLocal(c, serverId, {
    op: 'delete', scope, scopeKey,
    ...(scope === SESSION_IDENTITY_SCOPES.PAIR && sessionName ? { sessionName } : {}),
  }, sessionCoveredParticipant);
  if (!daemon.ok) return daemon.response;
  const deletedScopeKey = typeof daemon.body.scopeKey === 'string' && daemon.body.scopeKey ? daemon.body.scopeKey : scopeKey;
  if (scope === SESSION_IDENTITY_SCOPES.PROJECT) {
    WsBridge.broadcastSessionIdentityChanged?.({
      ownerUserId,
      scope,
      scopeKey: deletedScopeKey,
      deleted: true,
      updatedAt: Date.now(),
      source: 'web',
      localOverride: isLocalProjectIdentityOverrideKey(deletedScopeKey),
      ...(serverId ? { serverId } : {}),
    });
    return c.json({ deleted: true });
  }
  const deleted = deletedScopeKey ? await deleteSessionIdentityMetadata(c.env.DB, ownerUserId, scope, deletedScopeKey) : false;
  if (deletedScopeKey && (deleted || scope === SESSION_IDENTITY_SCOPES.PAIR)) {
    WsBridge.broadcastSessionIdentityChanged?.({
      ownerUserId,
      scope,
      scopeKey: deletedScopeKey,
      deleted: true,
      updatedAt: Date.now(),
      source: 'web',
      ...(serverId ? { serverId } : {}),
      ...(sessionName ? { sessionName } : {}),
    });
  }
  return c.json({ deleted });
}
