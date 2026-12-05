import { Hono } from 'hono';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { randomHex } from '../security/crypto.js';
import {
  deleteVerificationMachine,
  getVerificationMachine,
  listVerificationMachines,
  listVerificationMachinesPage,
  recordVerificationMachineStatus,
  upsertVerificationMachine,
  type VerificationMachineCursor,
} from '../db/verification-machine-queries.js';
import {
  resolveControlledMachineOperatorAccess,
  resolveHostCliControlledMachineOperatorAccess,
  resolveMachineTargetServerId,
} from '../share/machine-access.js';
import {
  isControlledTargetWithinHostCliControlPolicy,
  resolveHostCliControlPolicy,
  type HostCliControlPolicy,
} from '../share/host-cli-control.js';

async function resolveRouteHostCliPolicy(
  db: Env['DB'],
  authServerId: string | undefined,
  sourceOwnerUserId: string,
  authorityKind: 'absent' | 'owner' | 'participant' | undefined,
  now: number,
): Promise<HostCliControlPolicy> {
  if (!authServerId) return { enabled: false };
  return resolveHostCliControlPolicy(db, {
    sourceServerId: authServerId,
    sourceOwnerUserId,
    authorityKind,
    now,
  });
}

async function authorizeControlledProfileTarget(
  db: Env['DB'],
  target: string,
  opts: {
    userId: string;
    authServerId?: string;
    cliPolicy: HostCliControlPolicy;
    now: number;
    enforceOperateAccess: boolean;
  },
): Promise<{ ok: true } | { ok: false; status: 403; error: string; reason?: string }> {
  const targetServerId = await resolveMachineTargetServerId(db, target);
  if (opts.cliPolicy.enabled) {
    if (!targetServerId) {
      return { ok: false, status: 403, error: 'verification_machine_target_unauthorized' };
    }
    if (opts.enforceOperateAccess) {
      const access = await resolveHostCliControlledMachineOperatorAccess(db, opts.cliPolicy, targetServerId);
      if (!access || access.node_id !== target) {
        return { ok: false, status: 403, error: 'verification_machine_target_unauthorized' };
      }
      return { ok: true };
    }
    const withinScope = await isControlledTargetWithinHostCliControlPolicy(db, opts.cliPolicy, targetServerId);
    return withinScope
      ? { ok: true }
      : { ok: false, status: 403, error: 'verification_machine_target_unauthorized' };
  }
  if (opts.enforceOperateAccess) {
    const access = targetServerId
      ? await resolveControlledMachineOperatorAccess(db, opts.userId, targetServerId, opts.now)
      : null;
    if (!targetServerId || !access || access.node_id !== target) {
      return { ok: false, status: 403, error: 'verification_machine_target_unauthorized' };
    }
    if (
      opts.authServerId
      && await isPrivateDeviceBlockedForActorOnSource(db, {
        sourceServerId: opts.authServerId,
        actingUserId: opts.userId,
        targetServerId,
        targetOwnerUserId: access.user_id,
        now: opts.now,
      })
    ) {
      return { ok: false, status: 403, error: 'private_device_blocked_for_host', reason: 'private_device_blocked_for_host' };
    }
    return { ok: true };
  }
  if (
    opts.authServerId
    && targetServerId
    && await isPrivateDeviceBlockedForActorOnSource(db, {
      sourceServerId: opts.authServerId,
      actingUserId: opts.userId,
      targetServerId,
      now: opts.now,
    })
  ) {
    return { ok: false, status: 403, error: 'private_device_blocked_for_host', reason: 'private_device_blocked_for_host' };
  }
  return { ok: true };
}
import {
  getServerPrivateDeviceBlock,
  isPrivateDeviceBlockedForActorOnSource,
} from '../security/server-share-boundary.js';
import { aliasExistsById } from '../db/alias-queries.js';
import {
  VERIFICATION_MACHINE_KINDS,
  VERIFICATION_MACHINE_LIMITS,
  VERIFICATION_MACHINE_SCOPES,
  VERIFICATION_MACHINE_STATUS_LIST,
  isVerificationMachineId,
  isVerificationMachineKind,
  isVerificationMachineScope,
  normalizeVerificationMachineAlias,
  normalizeVerificationMachineTarget,
  verificationMachineAliasError,
  verificationMachineScopeKeyError,
  verificationMachineTargetError,
  type VerificationMachineScope,
} from '../../../shared/verification-machine.js';
import { SERVER_ID_HEADER } from '../../../shared/http-header-names.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';

export const verificationMachineRoutes = new Hono<{
  Bindings: Env;
  Variables: {
    userId: string;
    authServerId?: string;
    nodeRole?: string;
    effectiveActorUserId?: string;
    authorityKind?: 'absent' | 'owner' | 'participant';
  };
}>();

verificationMachineRoutes.use('/*', requireAuth());
verificationMachineRoutes.use('/*', async (c, next) => {
  if (c.get('nodeRole') === NODE_ROLE.CONTROLLED) {
    return c.json({ error: 'forbidden', reason: 'controlled_node_forbidden' }, 403);
  }
  const authority = await resolveDaemonCallerAuthority(c);
  if (!authority.ok) return daemonScopeFailure(c, authority);
  c.set('effectiveActorUserId', authority.actorUserId);
  c.set('authorityKind', authority.kind === 'participant_daemon' ? 'participant' : authority.kind === 'owner_daemon' ? (authority.hasTurnAuthority ? 'owner' : 'absent') : undefined);
  await next();
  return;
});

function normalizedScopeKey(scope: VerificationMachineScope, value: unknown): string | null {
  if (verificationMachineScopeKeyError(scope, value) !== null) return null;
  return scope === VERIFICATION_MACHINE_SCOPES.USER ? '' : String(value).trim();
}

// Worst-case unpadded base64url cursor size for legal values:
// 77-byte JSON envelope + 4 UTF-8 bytes per code point for scopeKey (512) and alias (80).
const CURSOR_JSON_OVERHEAD_BYTES = 80;
const MAX_CURSOR_JSON_BYTES = CURSOR_JSON_OVERHEAD_BYTES
  + VERIFICATION_MACHINE_LIMITS.SCOPE_KEY_MAX_CHARS * 4
  + VERIFICATION_MACHINE_LIMITS.ALIAS_MAX_CHARS * 4;
const MAX_CURSOR_ENCODED_CHARS = Math.ceil((MAX_CURSOR_JSON_BYTES * 4) / 3);

function encodeCursor(cursor: VerificationMachineCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): VerificationMachineCursor | null {
  if (!raw || raw.length > MAX_CURSOR_ENCODED_CHARS || !/^[A-Za-z0-9_-]+$/u.test(raw)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.bucket !== 'number' || !Number.isInteger(parsed.bucket) || parsed.bucket < 0 || parsed.bucket > 2) {
      return null;
    }
    if (typeof parsed.scopeKey !== 'string'
      || Array.from(parsed.scopeKey).length > VERIFICATION_MACHINE_LIMITS.SCOPE_KEY_MAX_CHARS) {
      return null;
    }
    if (typeof parsed.alias !== 'string'
      || Array.from(parsed.alias).length > VERIFICATION_MACHINE_LIMITS.ALIAS_MAX_CHARS) {
      return null;
    }
    if (!isVerificationMachineId(parsed.id)) return null;
    return {
      bucket: parsed.bucket,
      scopeKey: parsed.scopeKey,
      alias: parsed.alias,
      id: parsed.id,
    };
  } catch {
    return null;
  }
}

verificationMachineRoutes.get('/', async (c) => {
  const projectKey = c.req.query('projectKey')?.trim() || undefined;
  const includeAllProjects = c.req.query('includeAllProjects') === '1'
    || c.req.query('includeAllProjects') === 'true';
  const userId = c.get('effectiveActorUserId') ?? (c.get('userId' as never) as string);
  const authServerId = c.get('authServerId' as never) as string | undefined;
  const cliPolicy = await resolveRouteHostCliPolicy(
    c.env.DB,
    authServerId,
    c.get('userId' as never) as string,
    c.get('authorityKind'),
    Date.now(),
  );
  const excludePrivateControlledOnSourceServerId = (
    !cliPolicy.enabled
    && authServerId
    && await getServerPrivateDeviceBlock(c.env.DB, authServerId, userId)
  ) ? authServerId : undefined;
  if (includeAllProjects) {
    const rawCursor = c.req.query('cursor');
    const cursor = rawCursor === undefined ? null : decodeCursor(rawCursor);
    if (rawCursor !== undefined && !cursor) {
      return c.json({ error: 'verification_machine_cursor_invalid' }, 400);
    }
    const rawLimit = c.req.query('limit');
    let limit: number = VERIFICATION_MACHINE_LIMITS.MAX_ITEMS;
    if (rawLimit !== undefined) {
      if (!/^\d+$/u.test(rawLimit)) {
        return c.json({ error: 'verification_machine_limit_invalid' }, 400);
      }
      const parsed = Number(rawLimit);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > VERIFICATION_MACHINE_LIMITS.MAX_ITEMS) {
        return c.json({ error: 'verification_machine_limit_invalid' }, 400);
      }
      limit = parsed;
    }
    const page = await listVerificationMachinesPage(c.env.DB, userId, {
      projectKey,
      limit,
      cursor,
      excludePrivateControlledOnSourceServerId,
      hostCliPolicy: cliPolicy,
    });
    return c.json({
      profiles: page.profiles,
      ...(page.nextCursor ? { nextCursor: encodeCursor(page.nextCursor) } : {}),
    });
  }
  const profiles = await listVerificationMachines(c.env.DB, userId, projectKey, {
    excludePrivateControlledOnSourceServerId,
    hostCliPolicy: cliPolicy,
  });
  if (profiles.length > VERIFICATION_MACHINE_LIMITS.MAX_ITEMS) {
    return c.json({ error: 'verification_machine_list_over_limit' }, 413);
  }
  return c.json({ profiles });
});

verificationMachineRoutes.put('/', async (c) => {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return c.json({ error: 'verification_machine_request_invalid' }, 400);
  const scope = isVerificationMachineScope(body.scope) ? body.scope : null;
  const kind = isVerificationMachineKind(body.kind) ? body.kind : null;
  if (!scope) return c.json({ error: 'verification_machine_scope_invalid' }, 400);
  if (!kind) return c.json({ error: 'verification_machine_kind_invalid' }, 400);
  const scopeKey = normalizedScopeKey(scope, body.scopeKey);
  if (scopeKey === null) return c.json({ error: 'verification_machine_scope_key_invalid' }, 400);
  const aliasReason = verificationMachineAliasError(body.alias);
  if (aliasReason) return c.json({ error: aliasReason }, 400);
  const targetReason = verificationMachineTargetError(kind, body.target);
  if (targetReason) return c.json({ error: targetReason }, 400);
  const userId = c.get('effectiveActorUserId') ?? (c.get('userId' as never) as string);
  const authServerId = c.get('authServerId' as never) as string | undefined;
  const now = Date.now();
  const cliPolicy = await resolveRouteHostCliPolicy(
    c.env.DB,
    authServerId,
    c.get('userId' as never) as string,
    c.get('authorityKind'),
    now,
  );
  const id = body.id === undefined ? randomHex(16) : body.id;
  if (!isVerificationMachineId(id)) return c.json({ error: 'verification_machine_id_invalid' }, 400);
  const existing = await getVerificationMachine(c.env.DB, userId, id);
  if (existing === null && body.id !== undefined) {
    return c.json({ error: 'verification_machine_not_found' }, 404);
  }
  if (existing && authServerId && existing.kind === VERIFICATION_MACHINE_KINDS.CONTROLLED_NODE) {
    const existingCheck = await authorizeControlledProfileTarget(c.env.DB, existing.target, {
      userId,
      authServerId,
      cliPolicy,
      now,
      enforceOperateAccess: false,
    });
    if (!existingCheck.ok) {
      return c.json(
        { error: existingCheck.error, ...(existingCheck.reason ? { reason: existingCheck.reason } : {}) },
        existingCheck.status,
      );
    }
  }
  if (kind === VERIFICATION_MACHINE_KINDS.CONTROLLED_NODE) {
    const target = normalizeVerificationMachineTarget(String(body.target));
    const targetCheck = await authorizeControlledProfileTarget(c.env.DB, target, {
      userId,
      authServerId,
      cliPolicy,
      now,
      enforceOperateAccess: true,
    });
    if (!targetCheck.ok) {
      return c.json(
        { error: targetCheck.error, ...(targetCheck.reason ? { reason: targetCheck.reason } : {}) },
        targetCheck.status,
      );
    }
  } else {
    const target = normalizeVerificationMachineTarget(String(body.target));
    if (!(await aliasExistsById(c.env.DB, userId, target))) {
      return c.json({ error: 'verification_machine_target_unauthorized' }, 403);
    }
  }
  const expectedRevision = typeof body.expectedRevision === 'number'
    && Number.isSafeInteger(body.expectedRevision) && body.expectedRevision >= 0
    ? body.expectedRevision
    : undefined;
  const result = await upsertVerificationMachine(c.env.DB, {
    id,
    userId,
    scope,
    scopeKey,
    alias: normalizeVerificationMachineAlias(String(body.alias)),
    kind,
    target: normalizeVerificationMachineTarget(String(body.target)),
    enabled: body.enabled !== false,
    source: c.req.header(SERVER_ID_HEADER) ? 'mcp' : 'web',
    expectedRevision,
  });
  if (result === 'not_found') {
    return c.json({ error: 'verification_machine_not_found' }, 404);
  }
  if (result === 'revision_conflict' || result === 'alias_conflict') {
    return c.json({ error: result }, 409);
  }
  return c.json({ profile: result });
});

verificationMachineRoutes.delete('/:id', async (c) => {
  const id = c.req.param('id');
  if (!isVerificationMachineId(id)) return c.json({ error: 'verification_machine_id_invalid' }, 400);
  const userId = c.get('effectiveActorUserId') ?? (c.get('userId' as never) as string);
  const authServerId = c.get('authServerId' as never) as string | undefined;
  if (authServerId) {
    const existing = await getVerificationMachine(c.env.DB, userId, id);
    if (existing && existing.kind === VERIFICATION_MACHINE_KINDS.CONTROLLED_NODE) {
      const now = Date.now();
      const cliPolicy = await resolveRouteHostCliPolicy(
        c.env.DB,
        authServerId,
        c.get('userId' as never) as string,
        c.get('authorityKind'),
        now,
      );
      const existingCheck = await authorizeControlledProfileTarget(c.env.DB, existing.target, {
        userId,
        authServerId,
        cliPolicy,
        now,
        enforceOperateAccess: false,
      });
      if (!existingCheck.ok) {
        return c.json(
          { error: existingCheck.error, ...(existingCheck.reason ? { reason: existingCheck.reason } : {}) },
          existingCheck.status,
        );
      }
    }
  }
  const revisionText = c.req.query('expectedRevision');
  const expectedRevision = revisionText && /^\d+$/u.test(revisionText) ? Number(revisionText) : undefined;
  const result = await deleteVerificationMachine(
    c.env.DB,
    userId,
    id,
    expectedRevision,
  );
  if (result === 'revision_conflict') return c.json({ error: result }, 409);
  return c.json({ deleted: result === 'deleted' });
});

verificationMachineRoutes.post('/:id/verification', async (c) => {
  // Only a full daemon can attest a real-machine probe. A browser may manage
  // registrations, but it must never be able to forge a "verified" result.
  const authServerId = c.get('authServerId' as never) as string | undefined;
  if (!authServerId) return c.json({ error: 'verification_machine_daemon_required' }, 403);
  const id = c.req.param('id');
  if (!isVerificationMachineId(id)) return c.json({ error: 'verification_machine_id_invalid' }, 400);
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const status = typeof body?.status === 'string'
    && (VERIFICATION_MACHINE_STATUS_LIST as readonly string[]).includes(body.status)
    ? body.status as (typeof VERIFICATION_MACHINE_STATUS_LIST)[number]
    : null;
  if (!status) return c.json({ error: 'verification_machine_status_invalid' }, 400);
  const userId = c.get('userId' as never) as string;
  const existing = await getVerificationMachine(c.env.DB, userId, id);
  if (!existing) return c.json({ error: 'verification_machine_not_found' }, 404);
  if (existing.kind === VERIFICATION_MACHINE_KINDS.CONTROLLED_NODE) {
    const targetServerId = await resolveMachineTargetServerId(c.env.DB, existing.target);
    const cliPolicy = await resolveHostCliControlPolicy(c.env.DB, {
      sourceServerId: authServerId,
      sourceOwnerUserId: userId,
      authorityKind: c.get('authorityKind'),
      now: Date.now(),
    });
    if (cliPolicy.enabled) {
      if (!targetServerId || !(await isControlledTargetWithinHostCliControlPolicy(c.env.DB, cliPolicy, targetServerId))) {
        return c.json({ error: 'verification_machine_target_unauthorized' }, 403);
      }
    } else if (
      targetServerId
      && await isPrivateDeviceBlockedForActorOnSource(c.env.DB, {
        sourceServerId: authServerId,
        actingUserId: userId,
        targetServerId,
        now: Date.now(),
      })
    ) {
      return c.json({ error: 'private_device_blocked_for_host', reason: 'private_device_blocked_for_host' }, 403);
    }
  }
  const profile = await recordVerificationMachineStatus(
    c.env.DB,
    userId,
    id,
    status,
  );
  return profile ? c.json({ profile }) : c.json({ error: 'verification_machine_not_found' }, 404);
});
