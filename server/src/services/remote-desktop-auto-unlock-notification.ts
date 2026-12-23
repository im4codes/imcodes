import { randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { PushPayload } from '../routes/push.js';
import type { RemoteDesktopAutoUnlockEvent } from '../ws/remote-desktop-router.js';
import { REMOTE_DESKTOP_AUDIT_EVENT } from '../../../shared/remote-desktop.js';
import { REMOTE_DESKTOP_ACTOR_SOURCE } from '../../../shared/remote-desktop-access.js';
import {
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
  REMOTE_DESKTOP_ALERT_PREFIX,
} from '../../../shared/push-notifications.js';
import logger from '../util/logger.js';

export interface RemoteDesktopAutoUnlockNotifierDeps {
  dispatchPush?: (payload: PushPayload, db: Database, env: Env) => Promise<void>;
}

const NAME_MAX = 64;

function bounded(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > NAME_MAX ? `${trimmed.slice(0, NAME_MAX - 1)}…` : trimmed;
}

export interface McpAutoUnlockEvent {
  targetServerId: string;
  sourceServerId: string;
  userId: string;
  delegatedActorUserId?: string;
}

async function resolveUserLabel(db: Database, userId: string | undefined): Promise<string> {
  if (!userId) return 'an account';
  const user = await db.queryOne<{ display_name: string | null; username: string | null }>(
    'SELECT display_name, username FROM users WHERE id = $1',
    [userId],
  );
  return bounded(user?.display_name) ?? bounded(user?.username) ?? 'an account';
}

async function actorLabel(db: Database, event: RemoteDesktopAutoUnlockEvent): Promise<string> {
  switch (event.actor.source) {
    case REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT:
      return resolveUserLabel(db, event.userId);
    case REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK:
      return 'a guest link';
    case REMOTE_DESKTOP_ACTOR_SOURCE.UNATTENDED_LINK:
      return 'an unattended guest link';
    case REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD:
      return 'the node password';
    default:
      return 'a remote session';
  }
}

async function sendCriticalAutoUnlockPush(
  db: Database,
  env: Env,
  input: {
    serverId: string;
    logMeta?: Record<string, string>;
    logFailureMessage: string;
    build: () => Promise<{
      eventId: string;
      title: string;
      body: string;
      data: Record<string, string>;
    }>;
  },
  deps: RemoteDesktopAutoUnlockNotifierDeps = {},
): Promise<boolean> {
  try {
    const server = await db.queryOne<{ user_id: string | null; name: string | null }>(
      'SELECT user_id, name FROM servers WHERE id = $1',
      [input.serverId],
    );
    if (!server?.user_id) return false;
    const message = await input.build();
    const machine = bounded(server.name) ?? 'Your machine';
    const dispatch = deps.dispatchPush
      ?? (await import('../routes/push.js')).dispatchPush as (payload: PushPayload, db: Database, env: Env) => Promise<void>;
    await dispatch({
      userId: server.user_id,
      serverId: input.serverId,
      eventId: message.eventId,
      title: message.title,
      body: message.body.replace('{{machine}}', machine),
      type: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
      data: {
        ...message.data,
        eventId: message.eventId,
      },
    }, db, env);
    return true;
  } catch (error) {
    logger.warn({
      serverId: input.serverId,
      ...(input.logMeta ?? {}),
      error: error instanceof Error ? error.message : String(error),
    }, input.logFailureMessage);
    return false;
  }
}

/**
 * Tell the machine owner that the node's built-in auto unlock opened its lock
 * screen for a remote-desktop connection. The router already guarantees one
 * call per route; this only resolves the owner and sends one ordinary push.
 * Failures are logged and never affect the session.
 */
export async function notifyRemoteDesktopAutoUnlock(
  db: Database,
  env: Env,
  event: RemoteDesktopAutoUnlockEvent,
  deps: RemoteDesktopAutoUnlockNotifierDeps = {},
): Promise<boolean> {
  return sendCriticalAutoUnlockPush(
    db,
    env,
    {
      serverId: event.serverId,
      logFailureMessage: 'remote desktop auto-unlock notification failed',
      build: async () => {
        const actor = await actorLabel(db, event);
        const eventId = `rd_unlock_${randomUUID()}`;
        return {
          eventId,
          title: `${REMOTE_DESKTOP_ALERT_PREFIX}远程桌面自动解锁`,
          body: `[🚨 最高安全警示] {{machine}} was unlocked by auto unlock for ${actor}.`,
          data: { serverId: event.serverId, type: REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED, eventId },
        };
      },
    },
    deps,
  );
}

/**
 * Notify the controlled machine owner at the highest security alert level when
 * an authorized host uses MCP `unlock_screen` to unlock a locked screen.
 */
export async function notifyMcpAutoUnlock(
  db: Database,
  env: Env,
  event: McpAutoUnlockEvent,
  deps: RemoteDesktopAutoUnlockNotifierDeps = {},
): Promise<boolean> {
  return sendCriticalAutoUnlockPush(
    db,
    env,
    {
      serverId: event.targetServerId,
      logMeta: { sourceServerId: event.sourceServerId },
      logFailureMessage: 'mcp auto-unlock notification failed',
      build: async () => {
        const sourceRow = await db.queryOne<{ name: string | null }>(
          'SELECT name FROM servers WHERE id = $1',
          [event.sourceServerId],
        );
        const sourceLabel = bounded(sourceRow?.name) ?? bounded(event.sourceServerId) ?? 'controlling host';
        const actor = await resolveUserLabel(db, event.delegatedActorUserId ?? event.userId);
        const eventId = `mcp_unlock_${randomUUID()}`;
        return {
          eventId,
          title: `${REMOTE_DESKTOP_ALERT_PREFIX}MCP 自动解锁`,
          body: `[🚨 最高安全警示] {{machine}} was unlocked via MCP unlock_screen from ${sourceLabel} by ${actor}.`,
          data: {
            serverId: event.targetServerId,
            sourceServerId: event.sourceServerId,
            type: REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED,
            trigger: 'mcp_unlock_screen',
            eventId,
          },
        };
      },
    },
    deps,
  );
}
