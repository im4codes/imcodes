/**
 * Shared daemon helper for renaming (relabeling) a local sub-session or main
 * session's display `label` without mutating its canonical `deck_*` session id.
 *
 * Used by:
 * - Local MCP hook `POST /session/rename` (`session_rename`)
 * - Remote cross-server RPC `collab.session_rename_request`
 * - Legacy Web UI `subsession.rename` / `session.relabel` commands
 */
import { randomUUID } from 'node:crypto';
import { isSubSessionRecord } from '../../shared/agent-types.js';
import { resolveEffectiveProjectName } from '../../shared/session-scope.js';
import { SUBSESSION_NAME_PREFIX } from '../../shared/task-pair.js';
import {
  SESSION_CONTROL_RPC_MSG,
  SESSION_RENAME_ERROR,
  classifySessionLabelVersion,
  normalizeSessionLabelInput,
  type SessionLabelVersion,
  type SessionRenameResult,
} from '../../shared/session-mcp-control.js';
import { getSession, listSessions, upsertSession, type SessionRecord } from '../store/session-store.js';
import logger from '../util/logger.js';
import { getActiveServerLink, type ActiveServerLink } from './active-server-link.js';
import { buildSubSessionSyncPayload } from './subsession-sync.js';

const DAEMON_LABEL_EPOCH = randomUUID();
/** Candidate sequence allocator (may advance during uncommitted remote `prepare`). */
const sessionLabelAllocSeq = new Map<string, number>();
/** Last committed label + version actually stored in daemon SQLite. */
const lastCommittedLabelState = new Map<string, { version: SessionLabelVersion; label: string | null }>();
/** Staged two-phase remote commits awaiting Server `RENAME_FINALIZE`; never written to SQLite or ordinary sync until confirmed. */
interface PendingRemoteLabel {
  version: SessionLabelVersion;
  label: string | null;
  sessionInstanceId: string | null;
}
const pendingRemoteLabelsBySession = new Map<string, Map<string, PendingRemoteLabel>>();

function labelVersionKey(version: SessionLabelVersion): string {
  return `${version.epoch}:${version.seq}`;
}

/** Return the version of the currently COMMITTED label (never an uncommitted `prepare` candidate or unconfirmed remote commit). */
export function peekSessionLabelVersion(sessionName: string): SessionLabelVersion {
  return lastCommittedLabelState.get(sessionName)?.version ?? { epoch: DAEMON_LABEL_EPOCH, seq: 0 };
}

function nextSessionLabelVersion(sessionName: string): SessionLabelVersion {
  const next = (sessionLabelAllocSeq.get(sessionName) ?? 0) + 1;
  sessionLabelAllocSeq.set(sessionName, next);
  return { epoch: DAEMON_LABEL_EPOCH, seq: next };
}

function commitLabelToStore(
  target: SessionRecord,
  label: string | null,
  labelVersion: SessionLabelVersion,
  deps: Pick<RenameSessionDeps, 'upsertSession'>,
): void {
  const save = deps.upsertSession ?? upsertSession;
  save({
    ...target,
    label: label ?? undefined,
    updatedAt: Date.now(),
  });
  // Advance committed state and sequence watermark ONLY after SQLite write succeeds.
  const curAlloc = sessionLabelAllocSeq.get(target.name) ?? 0;
  if (labelVersion.seq > curAlloc) sessionLabelAllocSeq.set(target.name, labelVersion.seq);
  lastCommittedLabelState.set(target.name, { version: labelVersion, label });
}

export interface FinalizeRemoteLabelInput {
  target: string;
  label?: string | null;
  labelVersion?: SessionLabelVersion;
  expectedSessionInstanceId?: string | null;
  committed: boolean;
}

/**
 * Finalize a staged two-phase remote rename after Server DB commit succeeds or aborts/fails.
 * - `committed: false` drops the staged entry without touching SQLite or `lastCommittedLabelState`.
 * - `committed: true` commits SQLite and advances `lastCommittedLabelState` only if epoch/instance/version remain valid.
 *   Staged entries are kept if the SQLite write throws so a replayed `RENAME_FINALIZE` can retry and converge.
 *   When no staged entry exists, `expectedSessionInstanceId` is mandatory (fail closed; never self-compare).
 */
export function finalizeRemoteLabelOnDaemon(
  input: FinalizeRemoteLabelInput,
  deps: Pick<RenameSessionDeps, 'getSession' | 'upsertSession'> = {},
): boolean {
  const sessionName = typeof input.target === 'string' ? input.target.trim() : '';
  const version = input.labelVersion;
  if (!sessionName || !version || version.epoch !== DAEMON_LABEL_EPOCH) return false;

  const sessionPending = pendingRemoteLabelsBySession.get(sessionName);
  const key = labelVersionKey(version);
  const entry = sessionPending?.get(key);
  const clearPending = (): void => {
    if (!sessionPending) return;
    sessionPending.delete(key);
    if (sessionPending.size === 0) pendingRemoteLabelsBySession.delete(sessionName);
  };
  if (!input.committed) {
    clearPending();
    return false;
  }

  const targetLabel = entry ? entry.label : input.label;
  if (targetLabel === undefined) return false;

  // Fail closed when neither staged entry nor caller supplies the original instance identity.
  if (!entry && !('expectedSessionInstanceId' in input)) return false;
  if (entry && 'expectedSessionInstanceId' in input && input.expectedSessionInstanceId !== entry.sessionInstanceId) {
    clearPending();
    return false;
  }
  const expectedInstanceId = entry
    ? entry.sessionInstanceId
    : input.expectedSessionInstanceId;

  const lookup = deps.getSession ?? getSession;
  const target = lookup(sessionName);
  if (!target || target.state === 'stopped') return false;
  if ((target.sessionInstanceId ?? null) !== expectedInstanceId) {
    clearPending();
    return false;
  }

  const prevCommitted = lastCommittedLabelState.get(sessionName);
  const decision = classifySessionLabelVersion(prevCommitted, version, targetLabel);
  if (decision === 'stale') {
    clearPending();
    return false;
  }
  if (decision === 'idempotent') {
    clearPending();
    return true;
  }

  // Persist first; only remove the staged entry once SQLite write succeeds so replays can recover from failures.
  commitLabelToStore(target, targetLabel, version, deps);
  clearPending();
  logger.info(
    { sessionName, label: targetLabel, labelVersion: version },
    'session_rename: finalized confirmed remote label',
  );
  return true;
}

export interface RenameSessionDeps {
  getSession?: (name: string) => SessionRecord | undefined;
  listSessions?: () => SessionRecord[];
  upsertSession?: (record: SessionRecord) => void;
  serverLink?: ActiveServerLink | null;
  getSubSessionSyncOptions?: (sessionName: string) => Record<string, unknown> | undefined;
  syncSubSessionLabel?: (id: string, sessionName: string, label: string | undefined, labelVersion: SessionLabelVersion) => Promise<void>;
  syncMainSessionLabel?: (sessionName: string, label: string | null, labelVersion: SessionLabelVersion) => Promise<void>;
  pushSessionList?: () => Promise<void>;
}

export interface RenameSessionOnDaemonInput {
  callerName?: string;
  target: string;
  label: unknown;
  /** True only for authenticated server-side commands (`subsession.rename`, `session.relabel`, cross-server RPC already authorized by Server). */
  bypassCallerAuth?: boolean;
  /** True for server-coordinated remote RPCs: never emit premature sync frames before Server confirmation & recheck. */
  skipServerSync?: boolean;
  /** Two-phase remote RPC: 'prepare' validates and mints a monotonic version without mutating SQLite; 'commit' writes SQLite only if version is fresh. */
  phase?: 'prepare' | 'commit';
  /** Version returned by 'prepare', required to guard 'commit' against out-of-order overwrites. */
  labelVersion?: SessionLabelVersion;
  /** Session instance identity captured at 'prepare'; prevents committing across a session restart/replacement. */
  expectedSessionInstanceId?: string | null;
}

export async function renameSessionOnDaemon(
  input: RenameSessionOnDaemonInput,
  deps: RenameSessionDeps = {},
): Promise<SessionRenameResult> {
  const targetName = typeof input.target === 'string' ? input.target.trim() : '';
  if (!targetName) {
    return { ok: false, error: SESSION_RENAME_ERROR.INVALID_REQUEST, message: 'target session name is required' };
  }

  const labelResult = normalizeSessionLabelInput(input.label);
  if (!labelResult.ok) {
    return { ok: false, error: SESSION_RENAME_ERROR.INVALID_REQUEST, message: labelResult.error };
  }
  const nextLabel = labelResult.label;

  const lookup = deps.getSession ?? getSession;
  const target = lookup(targetName);
  if (!target || target.state === 'stopped') {
    return {
      ok: false,
      error: SESSION_RENAME_ERROR.SESSION_NOT_FOUND,
      message: `Session not found or stopped: ${targetName}`,
    };
  }

  if (!input.bypassCallerAuth) {
    const callerName = typeof input.callerName === 'string' ? input.callerName.trim() : '';
    const caller = callerName ? lookup(callerName) : undefined;
    if (!caller || caller.state === 'stopped') {
      return {
        ok: false,
        error: SESSION_RENAME_ERROR.SCOPE_FORBIDDEN,
        message: 'Caller session is unavailable',
      };
    }
    const callerIsSub = isSubSessionRecord(caller);
    if (callerIsSub) {
      if (caller.name !== target.name) {
        return {
          ok: false,
          error: SESSION_RENAME_ERROR.SCOPE_FORBIDDEN,
          message: 'Sub-sessions may only rename themselves',
        };
      }
    } else if (isSubSessionRecord(target)) {
      const sessions = (deps.listSessions ?? listSessions)();
      if (resolveEffectiveProjectName(caller, sessions) !== resolveEffectiveProjectName(target, sessions)) {
        return {
          ok: false,
          error: SESSION_RENAME_ERROR.SCOPE_FORBIDDEN,
          message: 'Brain may only rename sub-sessions in its own project',
        };
      }
    }
  }

  const isSub = isSubSessionRecord(target);
  const currentSessionInstanceId = target.sessionInstanceId ?? null;
  if (input.phase === 'prepare') {
    const labelVersion = nextSessionLabelVersion(target.name);
    logger.info(
      { sessionName: target.name, sessionKind: isSub ? 'sub' : 'main', label: nextLabel, labelVersion, sessionInstanceId: currentSessionInstanceId },
      'session_rename: prepared remote label change (awaiting server confirm)',
    );
    return {
      ok: true,
      sessionName: target.name,
      sessionKind: isSub ? 'sub' : 'main',
      label: nextLabel,
      labelVersion,
      sessionInstanceId: currentSessionInstanceId,
    };
  }

  let labelVersion: SessionLabelVersion;
  if (input.phase === 'commit') {
    if (!input.labelVersion || input.labelVersion.epoch !== DAEMON_LABEL_EPOCH) {
      return {
        ok: false,
        error: SESSION_RENAME_ERROR.CONFLICT,
        message: 'Rename commit does not match the current daemon epoch',
      };
    }
    if (
      'expectedSessionInstanceId' in input
      && input.expectedSessionInstanceId !== currentSessionInstanceId
    ) {
      return {
        ok: false,
        error: SESSION_RENAME_ERROR.CONFLICT,
        message: 'Session restarted before rename commit completed',
      };
    }
    labelVersion = input.labelVersion;
    const prevCommitted = lastCommittedLabelState.get(target.name);
    const decision = classifySessionLabelVersion(prevCommitted, labelVersion, nextLabel);
    if (decision === 'stale') {
      logger.info(
        { sessionName: target.name, sessionKind: isSub ? 'sub' : 'main', prevCommitted, labelVersion },
        'session_rename: rejected stale/conflicting commit',
      );
      return {
        ok: false,
        error: SESSION_RENAME_ERROR.CONFLICT,
        message: 'Rename was superseded by a newer or conflicting update',
      };
    }
    if (decision === 'idempotent') {
      return {
        ok: true,
        sessionName: target.name,
        sessionKind: isSub ? 'sub' : 'main',
        label: nextLabel,
        labelVersion,
        sessionInstanceId: currentSessionInstanceId,
      };
    }
    // Stage the remote commit WITHOUT writing SQLite or advancing lastCommittedLabelState.
    // Ordinary subsession.sync / session_list keep emitting the last committed label until
    // Server confirms DB persistence via RENAME_FINALIZE { committed: true }.
    let sessionPending = pendingRemoteLabelsBySession.get(target.name);
    const key = labelVersionKey(labelVersion);
    const existingPending = sessionPending?.get(key);
    if (existingPending && existingPending.label !== nextLabel) {
      return {
        ok: false,
        error: SESSION_RENAME_ERROR.CONFLICT,
        message: 'Rename conflicted with a different pending label at the same version',
      };
    }
    if (!sessionPending) {
      sessionPending = new Map();
      pendingRemoteLabelsBySession.set(target.name, sessionPending);
    }
    sessionPending.set(key, {
      version: labelVersion,
      label: nextLabel,
      sessionInstanceId: currentSessionInstanceId,
    });
    logger.info(
      { sessionName: target.name, sessionKind: isSub ? 'sub' : 'main', label: nextLabel, labelVersion },
      'session_rename: staged remote label commit (awaiting server finalize)',
    );
    return {
      ok: true,
      sessionName: target.name,
      sessionKind: isSub ? 'sub' : 'main',
      label: nextLabel,
      labelVersion,
      sessionInstanceId: currentSessionInstanceId,
    };
  } else {
    labelVersion = nextSessionLabelVersion(target.name);
  }
  commitLabelToStore(target, nextLabel, labelVersion, deps);

  if (!input.skipServerSync) {
    const link = deps.serverLink !== undefined ? deps.serverLink : getActiveServerLink();
    if (isSub) {
      const id = target.name.startsWith(SUBSESSION_NAME_PREFIX)
        ? target.name.slice(SUBSESSION_NAME_PREFIX.length)
        : target.name;
      if (deps.syncSubSessionLabel) {
        await deps.syncSubSessionLabel(id, target.name, nextLabel ?? undefined, labelVersion);
      } else if (link) {
        try {
          const syncOpts = deps.getSubSessionSyncOptions?.(target.name);
          const payload = await buildSubSessionSyncPayload(
            id,
            { label: nextLabel ?? undefined },
            syncOpts as Parameters<typeof buildSubSessionSyncPayload>[2],
          );
          if (payload) {
            const incognitoCapable = link as unknown as { supportsIncognitoSessions?: () => boolean };
            if (
              payload.incognito !== true
              || typeof incognitoCapable.supportsIncognitoSessions !== 'function'
              || incognitoCapable.supportsIncognitoSessions()
            ) {
              link.send({ ...payload, labelVersion });
            }
          }
        } catch {
          // not connected
        }
      }
    } else if (deps.syncMainSessionLabel) {
      await deps.syncMainSessionLabel(target.name, nextLabel, labelVersion);
    } else {
      if (link) {
        try {
          link.send({
            type: SESSION_CONTROL_RPC_MSG.RELABEL_SYNC,
            sessionName: target.name,
            label: nextLabel,
            labelVersion,
          });
        } catch {
          // not connected
        }
      }
      if (deps.pushSessionList) {
        await deps.pushSessionList().catch(() => {
          // not connected
        });
      }
    }
  }

  logger.info(
    { sessionName: target.name, sessionKind: isSub ? 'sub' : 'main', label: nextLabel, labelVersion },
    'session_rename: label updated',
  );

  return {
    ok: true,
    sessionName: target.name,
    sessionKind: isSub ? 'sub' : 'main',
    label: nextLabel,
    labelVersion,
  };
}
