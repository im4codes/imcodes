import type { SessionInfo } from './types.js';
import { resolveEffectiveSessionModel, type SessionModelMetadata } from '@shared/session-model.js';

export function markSessionRunningIfNeeded(sessions: SessionInfo[], sessionName: string): SessionInfo[] {
  let changed = false;
  const next = sessions.map((session) => {
    if (session.name !== sessionName) return session;
    if (session.state === 'running') return session;
    changed = true;
    return { ...session, state: 'running' as const };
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
