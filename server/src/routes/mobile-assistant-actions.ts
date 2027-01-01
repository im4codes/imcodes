/**
 * Hono routes for reverse mobile assistant actions (`push_tap` + `queue`).
 * Owner-only isolation across all endpoints; daemon tokens may only access
 * settings read, trigger, list, get, and cancel (claim/ack/settings write
 * stay strictly human-authenticated).
 */

import { Hono, type Context } from 'hono';
import {
  MOBILE_ASSISTANT_ERROR,
  normalizeDeviceId,
} from '../../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_ACTION_LIMITS,
  MOBILE_ASSISTANT_ACTION_SUBPATH,
  normalizeMobileAssistantActionId,
} from '../../../shared/mobile-assistant-actions.js';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import {
  ackMobileAssistantAction,
  cancelMobileAssistantAction,
  claimMobileAssistantActions,
  getMobileAssistantActionById,
  getMobileAssistantActionSettings,
  listMobileAssistantActions,
  saveMobileAssistantActionSettings,
  triggerMobileAssistantAction,
} from '../services/mobile-assistant-actions.js';

export const mobileAssistantActionsRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string; authServerId?: string };
}>();

type RouteContext = Context<{
  Bindings: Env;
  Variables: { userId: string; role: string; authServerId?: string };
}>;

async function resolveOwnerAuthority(c: RouteContext, allowOwnerDaemon: boolean) {
  const authority = await resolveDaemonCallerAuthority(
    c as unknown as Parameters<typeof resolveDaemonCallerAuthority>[0],
    { denyParticipant: true },
  );
  if (!authority.ok) return { ok: false as const, response: daemonScopeFailure(c, authority) };
  if (!allowOwnerDaemon && authority.isDaemon) {
    return {
      ok: false as const,
      response: c.json(
        { ok: false, errorCode: MOBILE_ASSISTANT_ERROR.FORBIDDEN, error: 'human authentication required' },
        403,
      ),
    };
  }
  return {
    ok: true as const,
    actorUserId: authority.actorUserId,
    isDaemon: authority.isDaemon,
  };
}

mobileAssistantActionsRoutes.get(MOBILE_ASSISTANT_ACTION_SUBPATH.SETTINGS, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, true);
  if (!auth.ok) return auth.response;

  const settings = await getMobileAssistantActionSettings(c.env.DB, auth.actorUserId);
  return c.json({ ok: true, settings });
});

mobileAssistantActionsRoutes.put(MOBILE_ASSISTANT_ACTION_SUBPATH.SETTINGS, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await saveMobileAssistantActionSettings(c.env.DB, auth.actorUserId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, settings: result.value });
});

mobileAssistantActionsRoutes.post(MOBILE_ASSISTANT_ACTION_SUBPATH.TRIGGER, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, true);
  if (!auth.ok) return auth.response;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const originServerId = auth.isDaemon
    ? (c.get('authServerId') ?? null)
    : (typeof body.originServerId === 'string' ? body.originServerId.slice(0, 128) : null);
  const originSessionName = typeof body.originSessionName === 'string'
    ? body.originSessionName.slice(0, 128)
    : null;

  const result = await triggerMobileAssistantAction({
    db: c.env.DB,
    env: c.env,
    userId: auth.actorUserId,
    body,
    originServerId,
    originSessionName,
  });
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({
    ok: true,
    action: result.value.action,
    ...(result.value.push ? { push: result.value.push } : {}),
  }, 201);
});

mobileAssistantActionsRoutes.post(MOBILE_ASSISTANT_ACTION_SUBPATH.CLAIM, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const rawBody = await c.req.text();
  let body: Record<string, unknown>;
  if (rawBody.trim() === '') {
    body = {};
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'request body must be a JSON object' }, 400);
    }
    body = parsed as Record<string, unknown>;
  }

  let deviceId: string | null = null;
  if (body.deviceId !== undefined && body.deviceId !== null && body.deviceId !== '') {
    deviceId = normalizeDeviceId(body.deviceId);
    if (!deviceId) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' }, 400);
    }
  }

  let tag: string | null = null;
  if (body.tag !== undefined && body.tag !== null) {
    if (typeof body.tag !== 'string') {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'tag must be a string' }, 400);
    }
    const trimmedTag = body.tag.trim();
    if (trimmedTag) {
      if (trimmedTag.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_TAG_CHARS || CONTROL_CHAR_RE.test(trimmedTag)) {
        return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid tag' }, 400);
      }
      tag = trimmedTag;
    }
  }

  let limit: number | undefined;
  if (body.limit !== undefined && body.limit !== null) {
    if (
      typeof body.limit !== 'number'
      || !Number.isInteger(body.limit)
      || body.limit < 1
      || body.limit > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_CLAIM_LIMIT
    ) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid limit' }, 400);
    }
    limit = body.limit;
  }

  const result = await claimMobileAssistantActions(c.env.DB, auth.actorUserId, {
    deviceId,
    tag,
    limit,
  });
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, actions: result.value });
});

mobileAssistantActionsRoutes.get(MOBILE_ASSISTANT_ACTION_SUBPATH.LIST, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, true);
  if (!auth.ok) return auth.response;

  const status = c.req.query('status')?.trim() || null;
  const rawDeviceId = c.req.query('deviceId')?.trim();
  let deviceId: string | null = null;
  if (rawDeviceId) {
    deviceId = normalizeDeviceId(rawDeviceId);
    if (!deviceId) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' }, 400);
    }
  }
  const rawLimit = c.req.query('limit');
  const limit = rawLimit !== undefined && rawLimit !== '' ? Number(rawLimit) : undefined;

  const actions = await listMobileAssistantActions(c.env.DB, auth.actorUserId, {
    status,
    deviceId,
    limit,
  });
  return c.json({ ok: true, actions });
});

mobileAssistantActionsRoutes.get(MOBILE_ASSISTANT_ACTION_SUBPATH.BY_ID, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, true);
  if (!auth.ok) return auth.response;

  const actionId = normalizeMobileAssistantActionId(c.req.param('id'));
  if (!actionId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid action id' }, 400);
  }

  const action = await getMobileAssistantActionById(c.env.DB, auth.actorUserId, actionId);
  if (!action) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'action not found' }, 404);
  }
  return c.json({ ok: true, action });
});

mobileAssistantActionsRoutes.post(MOBILE_ASSISTANT_ACTION_SUBPATH.CANCEL, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, true);
  if (!auth.ok) return auth.response;

  const actionId = normalizeMobileAssistantActionId(c.req.param('id'));
  if (!actionId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid action id' }, 400);
  }

  const result = await cancelMobileAssistantAction(c.env.DB, auth.actorUserId, actionId);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, action: result.value });
});

mobileAssistantActionsRoutes.post(MOBILE_ASSISTANT_ACTION_SUBPATH.ACK, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const actionId = normalizeMobileAssistantActionId(c.req.param('id'));
  if (!actionId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid action id' }, 400);
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await ackMobileAssistantAction(c.env.DB, auth.actorUserId, actionId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, action: result.value });
});
