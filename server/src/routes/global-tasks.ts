import { Hono } from 'hono';
import { GLOBAL_TASK_WS_TICKET_TYPE } from '../../../shared/global-task-mode.js';
import { listGlobalTaskSnapshotForUser } from '../db/global-task-summaries.js';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { companionTicketClaims, resolveCompanionProvenanceFromContext } from '../security/companion-ws.js';
import { randomHex, signJwt } from '../security/crypto.js';
import { alignedSessionIssuedAt, evaluateUserAccess, loadUserAccess } from '../security/user-status.js';

export const globalTasksRoutes = new Hono<{ Bindings: Env }>();

globalTasksRoutes.use('/*', requireAuth());

function parseMutedServerIds(values: string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const out = new Set<string>();
  for (const raw of values) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed) out.add(trimmed);
    }
  }
  return [...out];
}

function parseMutedProjectKeys(values: string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const out = new Set<string>();
  for (const raw of values) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) out.add(item.trim());
        }
        continue;
      }
    } catch {
      // Fall back to literal single-key or comma-separated entries.
    }
    const trimmed = raw.trim();
    if (trimmed) out.add(trimmed);
  }
  return [...out];
}

// GET /api/global-tasks — snapshot of all authorized unmuted FULL servers, tasks, and Brain sessions
globalTasksRoutes.get('/', async (c) => {
  const userId = c.get('userId' as never) as string;
  const mutedServerIds = parseMutedServerIds(c.req.queries('mutedServerIds'));
  const mutedProjectKeys = parseMutedProjectKeys(c.req.queries('mutedProjectKeys'));
  const snapshot = await listGlobalTaskSnapshotForUser(c.env.DB, userId, mutedServerIds, mutedProjectKeys);
  return c.json(snapshot);
});

// POST /api/global-tasks/ws-ticket — issue a 15-second single-use WebSocket ticket
globalTasksRoutes.post('/ws-ticket', async (c) => {
  const userId = c.get('userId' as never) as string;
  const callerIssuedAt = c.get('authIssuedAt' as never) as number | undefined;
  const companion = resolveCompanionProvenanceFromContext(c);
  if (companion.kind === 'invalid') {
    return c.json({ error: 'forbidden' }, 403);
  }
  const access = await loadUserAccess(c.env.DB, userId);
  const decision = evaluateUserAccess(access, callerIssuedAt);
  if (!decision.ok) {
    return c.json({ error: decision.code }, 403);
  }
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const jti = randomHex(16);
  const ticket = signJwt(
    {
      sub: userId,
      type: GLOBAL_TASK_WS_TICKET_TYPE,
      jti,
      iat: alignedSessionIssuedAt(access!.sessionsValidAfter, nowMs),
      exp: nowSec + 15,
      sva: access!.sessionsValidAfter,
      ...(companion.kind === 'companion' ? companionTicketClaims(companion.provenance) : {}),
    },
    c.env.JWT_SIGNING_KEY,
    15,
  );
  return c.json({ ticket });
});
