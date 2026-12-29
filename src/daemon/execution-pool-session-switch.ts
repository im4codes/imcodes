import {
  EXECUTION_POOL_MCP_LIMITS,
  type ExecutionPoolMatchedEntry,
  type ExecutionPoolSessionSwitchResult,
} from '../../shared/execution-pool-mcp.js';
import { SESSION_MODEL_APPLIED, type SessionModelSwitchResult, type SessionThinkingSwitchResult } from '../../shared/session-model-control.js';
import {
  normalizeSupervisionExecutionModel,
  supervisionExecutionModelMatches,
} from '../../shared/supervision-execution-pool.js';
import { listSessions, type SessionRecord } from '../store/session-store.js';
import { configMatchesSession } from './supervision-auto-provision.js';
import { isSubSessionPinned } from '../../shared/subsession-pin.js';
import { isSessionBusy } from './task-pairs/pool.js';
import type { ServerLink } from './server-link.js';

export interface SwitchMatchingPoolSubSessionsParams {
  brainSessionName: string;
  matchedEntries: readonly ExecutionPoolMatchedEntry[];
  skipBusySessions?: boolean;
  sessionNames?: readonly string[];
  dryRun?: boolean;
  serverLink?: ServerLink;
  listSessionsFn?: () => readonly SessionRecord[];
  getSessionFn?: (sessionName: string) => SessionRecord | undefined;
  isSessionBusyFn?: (sessionName: string) => boolean;
  switchSessionModelFn?: (
    sessionName: string,
    model?: string,
    thinking?: string,
    serverLink?: ServerLink,
  ) => Promise<SessionModelSwitchResult | SessionThinkingSwitchResult>;
}

function getEffectiveSessionModel(session: SessionRecord): string {
  return (session.activeModel ?? session.requestedModel ?? '').trim();
}

function sessionMatchesPreSwitchEntry(
  match: ExecutionPoolMatchedEntry,
  session: SessionRecord,
): boolean {
  // Reuse canonical pool matching (agentType/agy alias, runtimeType, providerFamily,
  // model matching semantics, and ccPreset). Do not require identityPrompt equality
  // because manually created or older sub-sessions may differ only in identity text.
  return configMatchesSession(match.before, session);
}

/**
 * Switch live sub-sessions owned by `brainSessionName` that match pre-switch
 * execution pool entries. Reused by both the MCP tool and the daemon WS RPC.
 */
export async function switchMatchingPoolSubSessions(
  params: SwitchMatchingPoolSubSessionsParams,
): Promise<ExecutionPoolSessionSwitchResult[]> {
  const {
    brainSessionName,
    matchedEntries,
    skipBusySessions = true,
    sessionNames,
    dryRun = false,
    serverLink,
  } = params;
  if (!brainSessionName || matchedEntries.length === 0) return [];

  const filterSet = sessionNames !== undefined
    ? new Set(sessionNames.map((n) => n.trim()).filter(Boolean))
    : null;
  if (filterSet && filterSet.size === 0) return [];
  const allSessions = (params.listSessionsFn ?? listSessions)();
  const checkBusy = params.isSessionBusyFn ?? ((name: string) => isSessionBusy(name));
  const ownedSubSessions = allSessions.filter((session) => (
    session.parentSession === brainSessionName
    && session.role !== 'brain'
    && !session.executionCloneMetadata
    && !isSubSessionPinned(session)
    && (!filterSet || filterSet.has(session.name))
  ));

  const targets: Array<{ session: SessionRecord; match: ExecutionPoolMatchedEntry }> = [];
  const seenSessionNames = new Set<string>();
  for (const session of ownedSubSessions) {
    if (seenSessionNames.has(session.name)) continue;
    const match = matchedEntries.find((entry) => sessionMatchesPreSwitchEntry(entry, session));
    if (!match) continue;
    seenSessionNames.add(session.name);
    targets.push({ session, match });
    if (targets.length >= EXECUTION_POOL_MCP_LIMITS.MAX_BATCH_SWITCH_SESSIONS) break;
  }

  if (targets.length === 0) return [];

  let switchFn = params.switchSessionModelFn;
  if (!switchFn && !dryRun) {
    const { switchSessionModelNow } = await import('./command-handler.js');
    switchFn = switchSessionModelNow;
  }

  const results: ExecutionPoolSessionSwitchResult[] = [];
  for (const { session, match } of targets) {
    const currentModel = getEffectiveSessionModel(session);
    const base: Omit<ExecutionPoolSessionSwitchResult, 'status'> = {
      sessionName: session.name,
      pool: match.pool,
      fromProvider: match.before.agentType,
      toProvider: match.after.agentType,
      fromModel: currentModel || match.before.model,
      toModel: match.after.model,
    };

    if (match.after.agentType !== match.before.agentType) {
      results.push({
        ...base,
        status: 'skipped',
        reason: 'provider_changed_requires_recreate',
      });
      continue;
    }

    const canonicalTarget = normalizeSupervisionExecutionModel(session.agentType, match.after.model);
    if (currentModel && supervisionExecutionModelMatches(session.agentType, canonicalTarget, currentModel)) {
      results.push({
        ...base,
        status: 'skipped',
        reason: 'already_on_target_model',
      });
      continue;
    }

    if (skipBusySessions && checkBusy(session.name)) {
      results.push({
        ...base,
        status: 'skipped',
        reason: 'session_busy',
      });
      continue;
    }

    if (dryRun) {
      results.push({
        ...base,
        status: 'would_switch',
      });
      continue;
    }

    // Re-read the live session record immediately before switching so a pin,
    // stop, restart, or busy transition that happened while awaiting an earlier
    // target skips this session cleanly.
    const latestSession = params.getSessionFn
      ? params.getSessionFn(session.name)
      : (params.listSessionsFn ?? listSessions)().find((item) => item.name === session.name);
    if (!latestSession || latestSession.state === 'stopped') {
      results.push({
        ...base,
        status: 'skipped',
        reason: 'session_not_found',
      });
      continue;
    }
    if (session.sessionInstanceId && latestSession.sessionInstanceId && latestSession.sessionInstanceId !== session.sessionInstanceId) {
      results.push({
        ...base,
        status: 'skipped',
        reason: 'session_instance_changed',
      });
      continue;
    }
    if (isSubSessionPinned(latestSession)) {
      results.push({
        ...base,
        status: 'skipped',
        reason: 'session_pinned',
      });
      continue;
    }
    if (skipBusySessions && checkBusy(session.name)) {
      results.push({
        ...base,
        status: 'skipped',
        reason: 'session_busy',
      });
      continue;
    }

    try {
      const outcome = await switchFn!(session.name, match.after.model, undefined, serverLink);
      if (outcome.ok) {
        const previousModel = 'previousModel' in outcome ? outcome.previousModel : undefined;
        results.push({
          ...base,
          status: outcome.applied === SESSION_MODEL_APPLIED.LIVE ? 'switched' : 'pending',
          applied: outcome.applied,
          ...(previousModel ? { previousModel } : {}),
        });
      } else {
        results.push({
          ...base,
          status: 'failed',
          error: outcome.error,
        });
      }
    } catch (err) {
      results.push({
        ...base,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}
