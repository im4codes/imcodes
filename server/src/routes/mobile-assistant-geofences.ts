import { Hono, type Context } from 'hono';
import { MOBILE_ASSISTANT_ERROR } from '../../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_GEOFENCE_SUBPATH,
  normalizeGeofenceId,
} from '../../../shared/mobile-assistant-geofences.js';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import {
  createMobileAssistantGeofence,
  deleteMobileAssistantGeofence,
  listMobileAssistantGeofences,
  updateMobileAssistantGeofence,
} from '../services/mobile-assistant-geofences.js';

export const mobileAssistantGeofenceRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string; authServerId?: string };
}>();

type RouteContext = Context<{
  Bindings: Env;
  Variables: { userId: string; role: string; authServerId?: string };
}>;

async function resolveHumanOwner(c: RouteContext) {
  const authority = await resolveDaemonCallerAuthority(
    c as unknown as Parameters<typeof resolveDaemonCallerAuthority>[0],
    { denyParticipant: true },
  );
  if (!authority.ok) return { ok: false as const, response: daemonScopeFailure(c, authority) };
  if (authority.isDaemon) {
    return {
      ok: false as const,
      response: c.json(
        { ok: false, errorCode: MOBILE_ASSISTANT_ERROR.FORBIDDEN, error: 'human authentication required' },
        403,
      ),
    };
  }
  return { ok: true as const, actorUserId: authority.actorUserId };
}

mobileAssistantGeofenceRoutes.get(MOBILE_ASSISTANT_GEOFENCE_SUBPATH.ROOT, requireAuth(), async (c) => {
  const auth = await resolveHumanOwner(c);
  if (!auth.ok) return auth.response;

  const geofences = await listMobileAssistantGeofences(c.env.DB, auth.actorUserId);
  return c.json({ ok: true, geofences });
});

mobileAssistantGeofenceRoutes.post(MOBILE_ASSISTANT_GEOFENCE_SUBPATH.ROOT, requireAuth(), async (c) => {
  const auth = await resolveHumanOwner(c);
  if (!auth.ok) return auth.response;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await createMobileAssistantGeofence(c.env.DB, auth.actorUserId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, geofence: result.value }, 201);
});

mobileAssistantGeofenceRoutes.patch(MOBILE_ASSISTANT_GEOFENCE_SUBPATH.BY_ID, requireAuth(), async (c) => {
  const auth = await resolveHumanOwner(c);
  if (!auth.ok) return auth.response;

  const ruleId = normalizeGeofenceId(c.req.param('id'));
  if (!ruleId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid geofence id' }, 400);
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await updateMobileAssistantGeofence(c.env.DB, auth.actorUserId, ruleId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, geofence: result.value });
});

mobileAssistantGeofenceRoutes.delete(MOBILE_ASSISTANT_GEOFENCE_SUBPATH.BY_ID, requireAuth(), async (c) => {
  const auth = await resolveHumanOwner(c);
  if (!auth.ok) return auth.response;

  const ruleId = normalizeGeofenceId(c.req.param('id'));
  if (!ruleId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid geofence id' }, 400);
  }

  const deleted = await deleteMobileAssistantGeofence(c.env.DB, auth.actorUserId, ruleId);
  if (!deleted) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'geofence not found' }, 404);
  }
  return c.json({ ok: true, id: ruleId });
});
