import { createHash, randomUUID } from 'node:crypto';
import type { Context, Input } from 'hono';
import type { Env } from '../env.js';
import {
  deleteSessionIdentityProfile,
  deleteSessionIdentityMetadata,
  getSessionIdentityProfile,
  getSessionIdentityMetadata,
  upsertSessionIdentityMetadata,
  upsertSessionIdentityProfile,
} from '../db/session-identity-queries.js';
import { WsBridge } from '../ws/bridge.js';
import { resolveHttpShareAccess } from './share-http-auth.js';
import logger from '../util/logger.js';
import { SESSION_IDENTITY_LOCAL_RPC_TIMEOUT_MS } from '../../../shared/session-identity-ws.js';
import {
  SESSION_IDENTITY_SCOPES,
  SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS,
  isSessionIdentityScope,
  normalizeSessionIdentityContent,
  sessionIdentityContentLength,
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
  const daemon = await callDaemonLocal(c, serverId, {
    op: 'get', scope, scopeKey,
    ...(scope === SESSION_IDENTITY_SCOPES.PAIR && sessionName ? { sessionName } : {}),
  }, sessionCoveredParticipant);
  if (!daemon.ok) {
    // The daemon (the only content source for this scope) is unreachable --
    // fall back to the metadata row so the editor can at least show hash/
    // revision instead of an opaque failure, with no content.
    const metadata = scopeKey ? await getSessionIdentityMetadata(c.env.DB, ownerUserId, scope, scopeKey) : null;
    if (metadata) return c.json({ profile: metadata, contentUnavailable: true });
    return daemon.response;
  }
  const body = daemon.body;
  const returnedScopeKey = typeof body.scopeKey === 'string' && body.scopeKey ? body.scopeKey : (scopeKey || undefined);
  if (body.contentHash === undefined) {
    return c.json({ profile: null, ...(returnedScopeKey ? { scopeKey: returnedScopeKey } : {}) });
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
    return c.json({ profile: result });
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
  // The daemon-local write already succeeded -- a metadata-projection hiccup
  // here must never surface as a write failure to the caller. A stale
  // metadata row self-heals on the daemon's next LOCAL_REPORT or the next
  // write; losing that report entirely would need the daemon to also be
  // unreachable for its whole session, which callDaemonLocal above already
  // guards against for the write itself.
  try {
    const metadata = await upsertSessionIdentityMetadata(c.env.DB, {
      userId: ownerUserId, scope, scopeKey, contentHash,
      contentLength: sessionIdentityContentLength(content),
      source: 'web',
      sourceFile: sourceFile || undefined,
    });
    return c.json({ profile: { ...metadata, content } });
  } catch (err) {
    logger.warn({ err, scope, scopeKey }, 'session identity metadata projection write failed after a successful daemon-local save');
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
    }
    return c.json({ deleted: result === 'deleted' });
  }
  const daemon = await callDaemonLocal(c, serverId, {
    op: 'delete', scope, scopeKey,
    ...(scope === SESSION_IDENTITY_SCOPES.PAIR && sessionName ? { sessionName } : {}),
  }, sessionCoveredParticipant);
  if (!daemon.ok) return daemon.response;
  const deletedScopeKey = typeof daemon.body.scopeKey === 'string' && daemon.body.scopeKey ? daemon.body.scopeKey : scopeKey;
  const deleted = deletedScopeKey ? await deleteSessionIdentityMetadata(c.env.DB, ownerUserId, scope, deletedScopeKey) : false;
  return c.json({ deleted });
}
