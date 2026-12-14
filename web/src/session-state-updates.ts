import type { SessionInfo } from './types.js';
import { resolveEffectiveSessionModel, type SessionModelMetadata } from '@shared/session-model.js';

export function markSessionRunningIfNeeded(sessions: SessionInfo[], sessionName: string): SessionInfo[] {
  let changed = false;
  const next = sessions.map((session) => {
    if (session.name !== sessionName) return session;
    if (session.state === 'running' && session.authoritativeIdleAt === undefined) return session;
    changed = true;
    return { ...session, state: 'running' as const, authoritativeIdleAt: undefined };
  });
  return changed ? next : sessions;
}

/** Structural equality for the small JSON-ish values a session record holds. */
export function looselyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => looselyEqual(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => key in right && looselyEqual(left[key], right[key]));
}

/**
 * Replace one session by `build(session)`, keeping every identity that did not
 * change. A live frame that repeats what the record already says (an idle frame
 * for an idle session, the same queue snapshot again) returns the SAME array,
 * so `setSessions` bails out and the app -- and every mounted pane -- is not
 * re-rendered for it.
 */
export function updateSessionIfChanged(
  sessions: SessionInfo[],
  sessionName: string,
  build: (session: SessionInfo) => SessionInfo,
): SessionInfo[] {
  const index = sessions.findIndex((session) => session.name === sessionName);
  if (index < 0) return sessions;
  const current = sessions[index]!;
  const next = build(current);
  if (next === current || looselyEqual(current, next)) return sessions;
  const copy = sessions.slice();
  copy[index] = next;
  return copy;
}

/**
 * `list` with `list[index]` replaced by `next`, or `list` itself when `next` is
 * structurally the same record (see {@link updateSessionIfChanged}).
 */
export function replaceAtIfChanged<T>(list: T[], index: number, next: T): T[] {
  const current = list[index];
  if (current === next || looselyEqual(current, next)) return list;
  const copy = list.slice();
  copy[index] = next;
  return copy;
}

export interface SessionSwitchBaseline {
  sessionName: string;
  runtimeEpoch: string | null;
  sessionInstanceId: string | null;
  configSignature: string;
}

export interface SessionSwitchComparable {
  name?: string | null;
  sessionName?: string | null;
  sessionInstanceId?: string | null;
  runtimeEpoch?: string | null;
  agentType?: string | null;
  type?: string | null;
  ccPreset?: string | null;
  ccPresetId?: string | null;
  requestedModel?: string | null;
  activeModel?: string | null;
  modelDisplay?: string | null;
}

export function getSessionSwitchConfigSignature(
  session: SessionSwitchComparable | null | undefined,
): string {
  if (!session) return 'null';
  return JSON.stringify([
    session.agentType ?? session.type ?? null,
    session.ccPreset ?? session.ccPresetId ?? null,
    session.requestedModel ?? null,
    session.activeModel ?? null,
    session.modelDisplay ?? null,
  ]);
}

export function captureSessionSwitchBaseline(
  session: SessionSwitchComparable | null | undefined,
): SessionSwitchBaseline | null {
  if (!session) return null;
  return {
    sessionName: session.name ?? session.sessionName ?? '',
    runtimeEpoch: session.runtimeEpoch ?? null,
    sessionInstanceId: session.sessionInstanceId ?? null,
    configSignature: getSessionSwitchConfigSignature(session),
  };
}

export function isSessionSwitchSupersededBySync(
  current: SessionSwitchComparable | null | undefined,
  baseline: SessionSwitchBaseline | null | undefined,
  applied: {
    runtimeEpoch?: string | null;
    agentType?: string | null;
    ccPreset?: string | null;
    requestedModel?: string | null;
    activeModel?: string | null;
    modelDisplay?: string | null;
  } | null | undefined,
): boolean {
  if (!current || !baseline) return false;
  const curEpoch = current.runtimeEpoch ?? null;
  const curInstance = current.sessionInstanceId ?? null;
  const appliedEpoch = applied?.runtimeEpoch ?? null;

  if (curEpoch !== null && curEpoch !== baseline.runtimeEpoch && curEpoch !== appliedEpoch) {
    return true;
  }
  if (curInstance !== null && curInstance !== baseline.sessionInstanceId && (appliedEpoch === null || curEpoch !== appliedEpoch)) {
    return true;
  }
  const curConfig = getSessionSwitchConfigSignature(current);
  if (curConfig !== baseline.configSignature) {
    if (!applied) return true;
    const appliedConfig = getSessionSwitchConfigSignature({
      agentType: applied.agentType,
      ccPreset: applied.ccPreset,
      requestedModel: applied.requestedModel,
      activeModel: applied.activeModel,
      modelDisplay: applied.modelDisplay ?? applied.activeModel,
    });
    if (curConfig !== appliedConfig) return true;
  }
  return false;
}

export interface SubUsagePayloadLike {
  inputTokens?: number;
  cacheTokens?: number;
  outputTokens?: number;
  contextWindow?: number;
  model?: string;
}

export function isDaemonModelSwitchUsagePayload(payload: SubUsagePayloadLike): boolean {
  return payload.inputTokens === undefined
    && payload.cacheTokens === undefined
    && payload.outputTokens === undefined
    && typeof payload.model === 'string'
    && payload.model.trim().length > 0;
}

export function resolveSubUsageUpdateDisplayModel(
  payload: SubUsagePayloadLike,
  sub: SessionModelMetadata | null | undefined,
  ...fallbacks: Array<string | null | undefined>
): string | undefined {
  if (isDaemonModelSwitchUsagePayload(payload)) {
    return payload.model!.trim();
  }
  return resolveEffectiveSessionModel(sub, ...fallbacks);
}

export function collectSwitchedSubSessionModels(
  prevModels: ReadonlyMap<string, string>,
  subSessions: ReadonlyArray<{
    sessionName: string;
    activeModel?: string | null;
    requestedModel?: string | null;
    modelDisplay?: string | null;
    qwenModel?: string | null;
  }>,
): { changed: Map<string, string>; nextTracked: Map<string, string> } {
  const changed = new Map<string, string>();
  const nextTracked = new Map<string, string>();
  for (const sub of subSessions) {
    const model = resolveEffectiveSessionModel(sub);
    if (!model) continue;
    nextTracked.set(sub.sessionName, model);
    const previous = prevModels.get(sub.sessionName);
    if (previous && previous !== model) {
      changed.set(sub.sessionName, model);
    }
  }
  return { changed, nextTracked };
}

export interface PendingDaemonModelSwitch {
  model: string;
  sessionInstanceId: string | null;
  runtimeEpoch: number | string | null;
}

export type PendingDaemonModelTarget = SessionModelMetadata & {
  name?: string;
  sessionName?: string;
  sessionInstanceId?: string | null;
  runtimeEpoch?: number | string | null;
  agentType?: string | null;
  type?: string | null;
};

function targetSessionKey(session: PendingDaemonModelTarget): string {
  return session.sessionName ?? session.name ?? '';
}

function samePendingSwitchInstance(
  session: Pick<PendingDaemonModelTarget, 'sessionInstanceId' | 'runtimeEpoch'> | null | undefined,
  pending: PendingDaemonModelSwitch,
): boolean {
  return (session?.sessionInstanceId ?? null) === pending.sessionInstanceId
    && (session?.runtimeEpoch ?? null) === pending.runtimeEpoch;
}

export interface TimelineEventIdentityLike {
  sessionInstanceId?: string | null;
  runtimeEpoch?: number | string | null;
  payload?: Record<string, unknown> | null;
}

function normalizeInstanceToken(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

/**
 * Reject a timeline event when both the event and target session carry explicit
 * per-instance identity (`sessionInstanceId` or `runtimeEpoch`) and they differ.
 * Missing fields remain compatible for legacy daemons/fixtures.
 */
export function doesTimelineEventMatchSessionInstance(
  event: TimelineEventIdentityLike | null | undefined,
  target: Pick<PendingDaemonModelTarget, 'sessionInstanceId' | 'runtimeEpoch'> | null | undefined,
): boolean {
  if (!event || !target) return true;
  const eventInstanceId = normalizeInstanceToken(event.sessionInstanceId ?? event.payload?.sessionInstanceId);
  const targetInstanceId = normalizeInstanceToken(target.sessionInstanceId);
  if (eventInstanceId !== null && targetInstanceId !== null && eventInstanceId !== targetInstanceId) {
    return false;
  }
  const eventRuntimeEpoch = normalizeInstanceToken(event.runtimeEpoch ?? event.payload?.runtimeEpoch);
  const targetRuntimeEpoch = normalizeInstanceToken(target.runtimeEpoch);
  if (eventRuntimeEpoch !== null && targetRuntimeEpoch !== null && eventRuntimeEpoch !== targetRuntimeEpoch) {
    return false;
  }
  return true;
}

export function recordPendingDaemonModelSwitch(
  prev: ReadonlyMap<string, PendingDaemonModelSwitch>,
  sessionName: string,
  model: string,
  currentSession: PendingDaemonModelTarget | null | undefined,
  eventIdentity?: TimelineEventIdentityLike | null,
): Map<string, PendingDaemonModelSwitch> {
  const nextModel = model.trim();
  if (!sessionName || !nextModel) return prev instanceof Map ? prev : new Map(prev);
  if (eventIdentity && !doesTimelineEventMatchSessionInstance(eventIdentity, currentSession)) {
    return prev instanceof Map ? prev : new Map(prev);
  }
  const existing = prev.get(sessionName);
  if (currentSession && resolveEffectiveSessionModel(currentSession) === nextModel) {
    if (!existing) return prev instanceof Map ? prev : new Map(prev);
    const next = new Map(prev);
    next.delete(sessionName);
    return next;
  }
  const sessionInstanceId = currentSession
    ? (currentSession.sessionInstanceId ?? null)
    : (normalizeInstanceToken(eventIdentity?.sessionInstanceId ?? eventIdentity?.payload?.sessionInstanceId) ?? null);
  const runtimeEpoch = currentSession
    ? (currentSession.runtimeEpoch ?? null)
    : (eventIdentity?.runtimeEpoch ?? (typeof eventIdentity?.payload?.runtimeEpoch === 'number' || typeof eventIdentity?.payload?.runtimeEpoch === 'string' ? eventIdentity.payload.runtimeEpoch : null));
  if (
    existing
    && existing.model === nextModel
    && existing.sessionInstanceId === sessionInstanceId
    && existing.runtimeEpoch === runtimeEpoch
  ) {
    return prev instanceof Map ? prev : new Map(prev);
  }
  const next = new Map(prev);
  next.set(sessionName, { model: nextModel, sessionInstanceId, runtimeEpoch });
  return next;
}

export function reconcilePendingDaemonModelSwitches(
  prev: ReadonlyMap<string, PendingDaemonModelSwitch>,
  rawSessions: ReadonlyArray<PendingDaemonModelTarget>,
  rawSubSessions: ReadonlyArray<PendingDaemonModelTarget>,
): Map<string, PendingDaemonModelSwitch> {
  if (prev.size === 0) return prev instanceof Map ? prev : new Map(prev);
  const byName = new Map<string, PendingDaemonModelTarget>();
  for (const s of rawSessions) {
    const key = targetSessionKey(s);
    if (key) byName.set(key, s);
  }
  for (const sub of rawSubSessions) {
    const key = targetSessionKey(sub);
    if (key) byName.set(key, sub);
  }
  let next: Map<string, PendingDaemonModelSwitch> | null = null;
  for (const [sessionName, entry] of prev) {
    const current = byName.get(sessionName);
    const convergedOrReplaced = !current
      || !samePendingSwitchInstance(current, entry)
      || resolveEffectiveSessionModel(current) === entry.model;
    if (convergedOrReplaced) {
      next ??= new Map(prev);
      next.delete(sessionName);
    }
  }
  return next ?? (prev instanceof Map ? prev : new Map(prev));
}

export function applyPendingDaemonModelSwitch<T extends PendingDaemonModelTarget>(
  session: T,
  pending: PendingDaemonModelSwitch | undefined,
): T {
  if (!pending) return session;
  if (!samePendingSwitchInstance(session, pending)) return session;
  if (resolveEffectiveSessionModel(session) === pending.model) return session;
  const isQwen = session.agentType === 'qwen' || session.type === 'qwen';
  return {
    ...session,
    requestedModel: pending.model,
    activeModel: pending.model,
    modelDisplay: pending.model,
    ...(isQwen ? { qwenModel: pending.model } : {}),
  };
}

export function applyPendingDaemonModelSwitches<T extends PendingDaemonModelTarget>(
  list: T[],
  pendingMap: ReadonlyMap<string, PendingDaemonModelSwitch>,
): T[] {
  if (pendingMap.size === 0 || list.length === 0) return list;
  let changed = false;
  const next = list.map((item) => {
    const key = targetSessionKey(item);
    const updated = applyPendingDaemonModelSwitch(item, key ? pendingMap.get(key) : undefined);
    if (updated !== item) changed = true;
    return updated;
  });
  return changed ? next : list;
}
