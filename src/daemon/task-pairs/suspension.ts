import { isTerminalTaskPairStatus, taskPairSideToAct, TASK_PAIR_NO_AUDITOR, type TaskPairState } from '../../../shared/task-pair.js';
import {
  TASK_PAIR_AUTO_RESUME_SECONDS_DEFAULT,
  TASK_PAIR_DEPENDENCY_GRAPH_LIMIT,
  TASK_PAIR_MAX_AUTO_RESUME_SECONDS,
  TASK_PAIR_MAX_DEPENDENCIES,
  type TaskPairScheduling,
} from '../../../shared/task-pair-suspension.js';
import { getTaskPairStore, type StoredTaskPair } from './store.js';
import { emitTaskPairTimelineEvent } from './service.js';

/** IDs resolve only inside the caller's existing project; no session-name or cross-owner inference. */
export function validatePairDependencies(project: string, taskId: string, input: unknown): string[] {
  if (!Array.isArray(input) || input.length > TASK_PAIR_MAX_DEPENDENCIES || input.some((id) => typeof id !== 'string' || !id.trim())) throw new Error('dependsOn must be an array of at most 32 task ids');
  const ids = [...new Set(input.map((id: string) => id.trim()))];
  const store = getTaskPairStore();
  const visited = new Set<string>(), visiting = new Set<string>();
  const stack = ids.map((id) => ({ id, exit: false }));
  while (stack.length) {
    const { id, exit } = stack.pop()!;
    if (exit) { visiting.delete(id); visited.add(id); continue; }
    if (id === taskId || visiting.has(id)) throw new Error('self/cyclic task dependency');
    if (visited.has(id)) continue;
    if (visited.size + visiting.size >= TASK_PAIR_DEPENDENCY_GRAPH_LIMIT) throw new Error('dependency graph is too large');
    const pair = store.getPair(project, id);
    if (!pair) throw new Error('dependency is unavailable in this project');
    visiting.add(id); stack.push({ id, exit: true });
    for (const next of pair.state.scheduling?.dependsOn ?? []) stack.push({ id: next, exit: false });
  }
  return ids;
}
export function initialPairWait(writer: string, dependsOn: string[], now = Date.now()): TaskPairScheduling {
  return { epoch: 1, manual: false, dependsOn, since: now, writer };
}
export function emitSchedulingTimelineEvent(
  saved: StoredTaskPair,
  opts: {
    writer: string;
    role: 'brain' | 'daemon';
    verb: 'PAUSE' | 'RESUME';
    eventId: string;
    noticeText?: string;
  },
): void {
  try {
    emitTaskPairTimelineEvent({
      taskId: saved.state.taskId,
      writer: opts.writer,
      role: opts.role,
      source: 'daemon',
      verb: opts.verb,
      fromStatus: saved.state.status,
      toStatus: saved.state.status,
      effect: opts.verb === 'RESUME' ? 'recorded' : 'scheduled',
      unusual: false,
      ...(opts.noticeText ? { noticeText: opts.noticeText } : {}),
    }, saved.state, opts.eventId);
  } catch {
    // observers never break scheduling transitions
  }
}

function validateAutoResumeSeconds(input: unknown): number {
  if (input === undefined) return TASK_PAIR_AUTO_RESUME_SECONDS_DEFAULT;
  if (
    typeof input !== 'number'
    || !Number.isFinite(input)
    || !Number.isInteger(input)
    || input < 0
    || input > TASK_PAIR_MAX_AUTO_RESUME_SECONDS
  ) {
    throw new Error(`autoResumeSeconds must be an integer between 0 and ${TASK_PAIR_MAX_AUTO_RESUME_SECONDS} (0 = never auto-resume)`);
  }
  return input;
}

export function pausePair(
  project: string,
  taskId: string,
  writer: string,
  mode: 'manual' | 'dependencies',
  dependsOn: unknown = undefined,
  note?: string,
  autoResumeSeconds?: number,
) {
  const store = getTaskPairStore();
  const pair = store.getPair(project, taskId);
  if (!pair || pair.state.brain !== writer || isTerminalTaskPairStatus(pair.state.status)) throw new Error('only the current Brain may pause an open pair');
  const resumeSeconds = validateAutoResumeSeconds(autoResumeSeconds);
  if (mode === 'dependencies' && resumeSeconds > 0) {
    throw new Error('autoResumeSeconds applies only to mode="manual" pauses; omit it or pass 0 for mode="dependencies"');
  }
  const deps = mode === 'dependencies' ? validatePairDependencies(project, taskId, dependsOn) : pair.state.scheduling?.dependsOn ?? [];
  const prev = pair.state.scheduling;
  const manual = mode === 'manual' || prev?.manual === true;
  const now = Date.now();
  const nextAutoResumeAt = mode === 'manual'
    ? (resumeSeconds > 0 ? now + resumeSeconds * 1000 : undefined)
    : (prev?.manual ? prev.autoResumeAt : undefined);
  const timerChanging = (mode === 'manual' && resumeSeconds > 0) || prev?.autoResumeAt !== nextAutoResumeAt;
  if (prev && prev.manual === manual && JSON.stringify(prev.dependsOn) === JSON.stringify(deps) && prev.note === note && !prev.resumePending && !timerChanging) return pair;
  const next: TaskPairScheduling = {
    epoch: (prev?.epoch ?? 0) + 1,
    manual,
    dependsOn: deps,
    resumePending: !manual && deps.length === 0,
    since: now,
    writer,
    ...(note ? { note } : {}),
    ...(nextAutoResumeAt !== undefined ? { autoResumeAt: nextAutoResumeAt } : {}),
    ...(mode === 'manual' && prev?.resolvedDependencyBase ? { resolvedDependencyBase: prev.resolvedDependencyBase } : {}),
    ...(mode === 'manual' && prev?.resolvedDependencySources?.length ? { resolvedDependencySources: prev.resolvedDependencySources } : {}),
    ...(mode === 'manual' && prev?.baseConflictNotified ? { baseConflictNotified: prev.baseConflictNotified } : {}),
    ...(mode === 'manual' && prev?.baseConflictRetryAt !== undefined ? { baseConflictRetryAt: prev.baseConflictRetryAt } : {}),
  };
  const saved = store.patchScheduling(project, taskId, prev, next, now, { releaseResourceClaimsAt: now });
  if (!saved) throw new Error('pair changed; retry pause');
  emitSchedulingTimelineEvent(saved, {
    writer,
    role: 'brain',
    verb: 'PAUSE',
    eventId: `pause:${saved.state.taskId}:${next.epoch}`,
    ...(note ? { noticeText: note } : {}),
  });
  return saved;
}
export function resumePair(project: string, taskId: string, writer: string) {
  const store = getTaskPairStore();
  const pair = store.getPair(project, taskId);
  if (!pair || pair.state.brain !== writer || isTerminalTaskPairStatus(pair.state.status)) throw new Error('only the current Brain may resume an open pair');
  const prev = pair.state.scheduling;
  if (!prev || !prev.manual) return pair;
  const next: TaskPairScheduling = {
    ...prev,
    epoch: prev.epoch + 1,
    manual: false,
    autoResumeAt: undefined,
    resumePending: prev.dependsOn.length === 0,
    admitted: false,
    since: Date.now(),
    ...(prev.dependsOn.length === 0 ? { note: undefined } : {}),
  };
  const saved = store.patchScheduling(project, taskId, prev, next, Date.now());
  if (!saved) throw new Error('pair changed; retry resume');
  emitSchedulingTimelineEvent(saved, {
    writer,
    role: 'brain',
    verb: 'RESUME',
    eventId: `resume:${saved.state.taskId}:${next.epoch}`,
  });
  return saved;
}

/**
 * Settle a `resumePending` pair immediately when its active side is already
 * executing under post-resume Brain direction or has already emitted post-resume
 * pair activity (marker / checklist update), clearing stale pause notes without
 * waiting for idle or sending a redundant Resume nudge.
 */
export function settleResumedSchedulingIfActive(
  project: string,
  taskId: string,
  opts: { actor?: string; preTransitionState?: TaskPairState; now?: number },
): StoredTaskPair | undefined {
  const store = getTaskPairStore();
  const stored = store.getPair(project, taskId);
  if (!stored || isTerminalTaskPairStatus(stored.state.status)) return undefined;
  const s = stored.state.scheduling;
  if (!s || s.manual || s.dependsOn.length > 0 || !s.resumePending) return undefined;
  const now = opts.now ?? Date.now();
  if (now < s.since) return undefined;
  const sideState = opts.preTransitionState ?? stored.state;
  const side = taskPairSideToAct({ ...sideState, scheduling: undefined });
  const active = side === 'auditor' ? sideState.auditor : side === 'executor' ? sideState.executor : undefined;
  if (!active || active === TASK_PAIR_NO_AUDITOR || opts.actor !== active) return undefined;
  const saved = store.patchScheduling(project, taskId, s, {
    ...s,
    autoResumeAt: undefined,
    resumePending: false,
    admitted: false,
    note: undefined,
    resumeRetryAt: undefined,
    resumedAt: now,
  }, now);
  if (saved) {
    emitSchedulingTimelineEvent(saved, {
      writer: 'daemon',
      role: 'daemon',
      verb: 'RESUME',
      eventId: `resume-settled:${saved.state.taskId}:${s.epoch}`,
    });
  }
  return saved;
}
