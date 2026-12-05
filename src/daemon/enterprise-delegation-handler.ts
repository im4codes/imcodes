import {
  ENTERPRISE_DELEGATION_ATTR_DISPATCH_ID,
  ENTERPRISE_DELEGATION_ATTR_SOURCE,
  ENTERPRISE_DELEGATION_MSG,
  ENTERPRISE_DELEGATION_TRUSTED_SOURCE,
  buildEnterpriseDelegationPairCreateEventId,
  parseEnterpriseDelegationCommand,
} from '../../shared/enterprise-delegation.js';
import { getSessionRuntimeType } from '../../shared/agent-types.js';
import { resolveEffectiveProjectName } from '../../shared/session-scope.js';
import logger from '../util/logger.js';
import { getTransportRuntime } from '../agent/session-manager.js';
import { getSession, listSessions, type SessionRecord } from '../store/session-store.js';
import { resolveSessionMcpCallerContext } from './memory-mcp-caller-context.js';
import { createTrustedEnterpriseDelegationPair, type MemoryMcpToolDeps } from './memory-mcp-tools.js';
import type { ServerLink } from './server-link.js';
import { pairSessionNotLiveReason } from './supervision-auto-provision.js';
import { isTaskPairsAvailable, projectBrainSession } from './task-pairs/engine.js';
import { getTaskPairStore, type TaskPairStore } from './task-pairs/store.js';

const VALID_CREATE_VERBS = new Set(['QUEUE', 'DISPATCH', 'PAIR_CREATE']);
const VALID_CREATE_EFFECTS = new Set(['created', 'dispatched', 'queued']);

export interface EnterpriseDelegationHandlerDeps {
  listSessions?: () => SessionRecord[];
  getSession?: (name: string) => SessionRecord | undefined;
  hasRuntime?: (session: SessionRecord) => boolean;
  getStore?: () => TaskPairStore;
  projectBrainSession?: (project: string) => string;
  isTaskPairsAvailable?: (project: string) => boolean;
  toolDeps?: MemoryMcpToolDeps;
}

export type EnterpriseDelegationOutcome =
  | { ok: true; taskId: string; project: string; eventId: string }
  | { ok: false; reason: string; detail?: string };

/**
 * Standard public Daemon handler for `enterprise.delegation`.
 * Validates that the target Brain session is live on this Daemon (including active
 * transport runtime liveness via `pairSessionNotLiveReason`), creates (or replays)
 * the pair durably via the trusted non-MCP internal helper with trusted delegation
 * provenance attrs, verifies the creation event row by primary key (`store.getEventById`)
 * and binds the matching pair before sending `enterprise.delegation.receipt` over the authenticated WS.
 */
export async function handleEnterpriseDelegation(
  cmd: unknown,
  serverLink: Pick<ServerLink, 'send'>,
  deps: EnterpriseDelegationHandlerDeps = {},
): Promise<EnterpriseDelegationOutcome> {
  const parsed = parseEnterpriseDelegationCommand(cmd);
  if (!parsed) {
    logger.warn('Ignoring malformed enterprise.delegation frame');
    return { ok: false, reason: 'invalid_delegation_frame' };
  }
  const { sessionName: targetBrainSession, delegation } = parsed;

  const sessions = (deps.listSessions ?? listSessions)();
  const brainRecord = sessions.find((s) => s.name === targetBrainSession)
    ?? (deps.getSession ?? getSession)(targetBrainSession);
  if (!brainRecord || brainRecord.incognito === true) {
    logger.warn({ targetBrainSession, dispatchId: delegation.dispatchId }, 'enterprise.delegation rejected: target Brain session is not live');
    return { ok: false, reason: 'target_brain_not_live' };
  }
  const normalizedBrainRecord: SessionRecord = brainRecord.runtimeType
    ? brainRecord
    : { ...brainRecord, runtimeType: getSessionRuntimeType(brainRecord.agentType) };
  const hasRuntime = deps.hasRuntime ?? ((s: SessionRecord) => getTransportRuntime(s.name) !== undefined);
  const notLiveReason = pairSessionNotLiveReason(normalizedBrainRecord, hasRuntime);
  if (notLiveReason) {
    logger.warn({ targetBrainSession, dispatchId: delegation.dispatchId, notLiveReason }, 'enterprise.delegation rejected: target Brain session is not live');
    return { ok: false, reason: 'target_brain_not_live', detail: notLiveReason };
  }

  const project = resolveEffectiveProjectName(brainRecord, sessions) ?? brainRecord.projectName?.trim() ?? '';
  if (!project || !(deps.isTaskPairsAvailable ?? isTaskPairsAvailable)(project)) {
    return { ok: false, reason: 'project_pairs_unavailable' };
  }
  if ((deps.projectBrainSession ?? projectBrainSession)(project) !== targetBrainSession) {
    logger.warn({ targetBrainSession, project, dispatchId: delegation.dispatchId }, 'enterprise.delegation rejected: session is not authoritative project Brain');
    return { ok: false, reason: 'target_not_project_brain' };
  }

  const callerRes = resolveSessionMcpCallerContext({
    session: brainRecord,
    transport: 'in_process',
  });
  if (!callerRes.ok) {
    return { ok: false, reason: callerRes.error };
  }

  const mergedToolDeps: MemoryMcpToolDeps = deps.listSessions && !deps.toolDeps?.sendDeps?.listSessions
    ? {
        ...deps.toolDeps,
        sendDeps: {
          ...deps.toolDeps?.sendDeps,
          listSessions: deps.listSessions,
        },
      }
    : (deps.toolDeps ?? {});

  let createResult: Record<string, unknown>;
  try {
    createResult = await createTrustedEnterpriseDelegationPair(callerRes.caller, mergedToolDeps, {
      dispatchId: delegation.dispatchId,
      title: delegation.title,
      brief: delegation.brief,
      ...(delegation.workspace !== undefined ? { workspace: delegation.workspace } : {}),
      ...(delegation.executor !== undefined ? { executor: delegation.executor } : {}),
      ...(delegation.auditor !== undefined ? { auditor: delegation.auditor } : {}),
      ...(delegation.executorModel !== undefined ? { executorModel: delegation.executorModel } : {}),
      ...(delegation.auditorModel !== undefined ? { auditorModel: delegation.auditorModel } : {}),
      ...(delegation.executionPool !== undefined ? { executionPool: delegation.executionPool } : {}),
    }) as Record<string, unknown>;
  } catch (err) {
    logger.warn({ err, targetBrainSession, project, dispatchId: delegation.dispatchId }, 'enterprise.delegation pair creation threw');
    return { ok: false, reason: 'pair_create_failed' };
  }

  if (!createResult || createResult.status !== 'ok' || typeof createResult.taskId !== 'string' || !createResult.taskId.trim()) {
    const detail = typeof createResult?.error === 'string'
      ? createResult.error
      : (typeof createResult?.message === 'string' ? createResult.message : undefined);
    logger.warn(
      { targetBrainSession, project, dispatchId: delegation.dispatchId, error: detail ?? createResult?.reason },
      'enterprise.delegation pair creation did not succeed',
    );
    return {
      ok: false,
      reason: typeof createResult?.reason === 'string' ? createResult.reason : 'pair_create_rejected',
      ...(detail ? { detail } : {}),
    };
  }

  const store = (deps.getStore ?? getTaskPairStore)();
  const eventId = buildEnterpriseDelegationPairCreateEventId(project, delegation.dispatchId);
  const eventRow = store.getEventById(eventId);
  if (
    eventRow === null
    || eventRow.project !== project
    || eventRow.writer !== targetBrainSession
    || eventRow.taskId !== createResult.taskId
    || eventRow.unusual
    || !VALID_CREATE_VERBS.has(eventRow.verb)
    || !VALID_CREATE_EFFECTS.has(eventRow.effect)
    || eventRow.attrs?.[ENTERPRISE_DELEGATION_ATTR_SOURCE] !== ENTERPRISE_DELEGATION_TRUSTED_SOURCE
    || eventRow.attrs?.[ENTERPRISE_DELEGATION_ATTR_DISPATCH_ID] !== delegation.dispatchId
  ) {
    logger.warn({ targetBrainSession, project, eventId, eventRow }, 'enterprise.delegation PK creation event verification failed');
    return { ok: false, reason: 'creation_event_verification_failed' };
  }

  const pair = store.getPair(eventRow.project, eventRow.taskId);
  if (
    !pair
    || pair.state.status === 'cancelled'
    || pair.state.brain !== eventRow.writer
    || pair.state.brain !== targetBrainSession
  ) {
    logger.warn(
      { targetBrainSession, project, eventId, taskId: eventRow.taskId },
      'enterprise.delegation pair verification failed',
    );
    return { ok: false, reason: 'pair_verification_failed' };
  }

  serverLink.send({
    type: ENTERPRISE_DELEGATION_MSG.RECEIPT,
    dispatchId: delegation.dispatchId,
    project: eventRow.project,
    taskId: eventRow.taskId,
    brainSession: pair.state.brain,
    executorSession: pair.state.executor ?? null,
    auditorSession: pair.state.auditor ?? null,
    pairStatus: pair.state.status,
    eventId: eventRow.id,
  });

  return {
    ok: true,
    taskId: eventRow.taskId,
    project: eventRow.project,
    eventId: eventRow.id,
  };
}
