import type { PluginListenerHandle } from '@capacitor/core';
import {
  isGlobalTaskAttentionNeeded,
  isGlobalTaskTerminalStatus,
} from '@shared/global-task-mode.js';
import { getAgentBadgeConfig } from './agent-display.js';
import { isNative, isValidServerUrl } from './native.js';

export const IMCODES_PRO_PLUGIN_NAME = 'ImcodesPro';
export const MAX_NATIVE_PRO_ACTIVE_ITEMS = 4;
const MAX_NATIVE_PRO_ITEM_LABEL_LENGTH = 48;
const MAX_NATIVE_PRO_ITEM_DETAIL_LENGTH = 120;
const MAX_NATIVE_PRO_ID_LENGTH = 160;
const POLISH_TIMEOUT_MS = 1500;

export type NativeProLiveActivityStage = 'working' | 'auditing' | 'rework' | 'blocked' | 'waiting';
const VALID_NATIVE_PRO_STAGES = new Set<NativeProLiveActivityStage>([
  'working',
  'auditing',
  'rework',
  'blocked',
  'waiting',
]);

export type NativeProEventName =
  | 'proEntitlementChanged'
  | 'proOpenVoice'
  | 'proOpenSession'
  | 'proOpenTask';

export type NativeProEventPayload =
  | { event: 'proEntitlementChanged'; payload?: { active?: boolean } }
  | { event: 'proOpenVoice'; payload?: { serverId?: string; sessionName?: string } }
  | { event: 'proOpenSession'; payload?: { serverId?: string; sessionName?: string; label?: string } }
  | { event: 'proOpenTask'; payload?: { taskId?: string; serverId?: string; sessionName?: string } };

export interface NativeProLiveActivityItem {
  label: string;
  badge?: string;
  colorHex?: string;
  state: 'running' | 'waiting';
  stage?: NativeProLiveActivityStage;
  round?: number;
  startedAt?: number;
  detail?: string;
  isAbnormal?: boolean;
  taskId?: string;
  serverId?: string;
  sessionName?: string;
}

export interface NativeProLiveActivitySnapshot {
  runningCount: number;
  totalCount?: number;
  waitingCount: number;
  activeLabel?: string;
  urgentPrompt?: string;
  locale?: string;
  activeItems?: NativeProLiveActivityItem[];
  updatedAt: number;
}

export interface NativeProActiveMainSessionLike {
  name: string;
  label?: string | null;
  project?: string | null;
  agentType?: string | null;
}

export interface NativeProActiveSubSessionLike {
  sessionName: string;
  label?: string | null;
  type?: string | null;
}

export interface NativeProPendingQuestionLike {
  sessionName: string;
  questions?: ReadonlyArray<{ header?: string | null; question?: string | null }>;
}

export interface NativeProActiveBrainLike {
  serverId: string;
  sessionName: string;
  agentType?: string | null;
}

export interface NativeProActiveTaskLike {
  serverId?: string | null;
  taskId?: string;
  title?: string | null;
  status: string;
  flags?: ReadonlyArray<string>;
  round?: number;
  liveSummary?: string | null;
  lastAudit?: { summary?: string | null } | null;
  startedAt?: number;
  createdAt?: number;
  updatedAt?: number;
  isTerminal?: boolean;
  needsAttention?: boolean;
  brainSession?: string | null;
  executorLabel?: string | null;
  auditorLabel?: string | null;
  executorModel?: string | null;
  auditorModel?: string | null;
  auditor?: string | null;
  projectName?: string | null;
}

function cleanActiveItemLabel(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.slice(0, MAX_NATIVE_PRO_ITEM_LABEL_LENGTH);
}

function cleanActiveItemDetail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return undefined;
  return compact.slice(0, MAX_NATIVE_PRO_ITEM_DETAIL_LENGTH);
}

function cleanActiveItemId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_NATIVE_PRO_ID_LENGTH);
}

function normalizePositiveEpochMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.floor(raw);
}

function normalizeTaskRound(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.floor(raw);
}

function normalizeLiveActivityStage(raw: unknown): NativeProLiveActivityStage | undefined {
  if (typeof raw !== 'string') return undefined;
  return VALID_NATIVE_PRO_STAGES.has(raw as NativeProLiveActivityStage)
    ? (raw as NativeProLiveActivityStage)
    : undefined;
}

function buildServerScopedKey(serverId: string, id: string): string {
  return `${serverId}\u0000${id}`;
}

function toNativeProActiveItem(
  rawLabel: string,
  agentType: string | null | undefined,
  state: 'running' | 'waiting',
  enrichment?: {
    stage?: NativeProLiveActivityStage;
    detail?: string;
    isAbnormal?: boolean;
    taskId?: string;
    serverId?: string;
    sessionName?: string;
  },
): NativeProLiveActivityItem {
  const badgeCfg = getAgentBadgeConfig(agentType);
  return {
    label: cleanActiveItemLabel(rawLabel),
    ...(badgeCfg ? { badge: badgeCfg.label, colorHex: badgeCfg.color } : {}),
    state,
    ...(enrichment?.stage ? { stage: enrichment.stage } : {}),
    ...(enrichment?.detail ? { detail: enrichment.detail } : {}),
    ...(enrichment?.isAbnormal ? { isAbnormal: true } : {}),
    ...(enrichment?.taskId ? { taskId: enrichment.taskId } : {}),
    ...(enrichment?.serverId ? { serverId: enrichment.serverId } : {}),
    ...(enrichment?.sessionName ? { sessionName: enrichment.sessionName } : {}),
  };
}

function inferAgentTypeFromModel(rawModel: string | null | undefined): string | undefined {
  const model = typeof rawModel === 'string' ? rawModel.trim().toLowerCase() : '';
  if (!model) return undefined;
  if (getAgentBadgeConfig(model)) return model;
  if (model.includes('claude') || model.includes('sonnet') || model.includes('opus') || model.includes('haiku')) {
    return 'claude-code-sdk';
  }
  if (model.includes('codex') || model.includes('gpt-') || model.includes('sol') || model.includes('luna')) {
    return 'codex-sdk';
  }
  if (model.includes('gemini') || model.includes('agy')) return 'agy-sdk';
  if (model.includes('deepseek')) return 'deepseek-harness';
  if (model.includes('qwen')) return 'qwen';
  if (model.includes('kimi')) return 'kimi-sdk';
  if (model.includes('grok')) return 'grok-sdk';
  if (model.includes('muse')) return 'muse-code-sdk';
  return undefined;
}

function resolveTaskAgentType(
  task: NativeProActiveTaskLike,
  stage: NativeProLiveActivityStage,
  selectedServerId: string,
  mainByName: ReadonlyMap<string, NativeProActiveMainSessionLike>,
  subByName: ReadonlyMap<string, NativeProActiveSubSessionLike>,
  brainByServerAndSession: ReadonlyMap<string, NativeProActiveBrainLike>,
): string | undefined {
  const taskServerId = task.serverId?.trim() || '';
  const matchesSelectedServer = !selectedServerId || !taskServerId || taskServerId === selectedServerId;

  if (stage === 'auditing') {
    if (matchesSelectedServer) {
      const auditorSub = (task.auditor && subByName.get(task.auditor))
        || (task.auditorLabel && subByName.get(task.auditorLabel))
        || undefined;
      if (auditorSub?.type) return auditorSub.type;
    }
    return inferAgentTypeFromModel(task.auditorModel);
  }

  if (matchesSelectedServer) {
    const execSub = (task.executorLabel && subByName.get(task.executorLabel)) || undefined;
    if (execSub?.type) return execSub.type;
  }
  const inferredExec = inferAgentTypeFromModel(task.executorModel);
  if (inferredExec) return inferredExec;

  const brainSession = task.brainSession?.trim() || '';
  if (brainSession && taskServerId) {
    const serverBrain = brainByServerAndSession.get(buildServerScopedKey(taskServerId, brainSession));
    if (serverBrain?.agentType) return serverBrain.agentType;
  }
  if (matchesSelectedServer && brainSession) {
    return mainByName.get(brainSession)?.agentType ?? undefined;
  }
  return undefined;
}

interface NormalizedTaskEntry {
  key: string;
  priority: 1 | 2 | 3 | 4;
  item: NativeProLiveActivityItem;
}

function normalizeActiveTaskEntry(
  task: NativeProActiveTaskLike,
  selectedServerId: string,
  mainByName: ReadonlyMap<string, NativeProActiveMainSessionLike>,
  subByName: ReadonlyMap<string, NativeProActiveSubSessionLike>,
  brainByServerAndSession: ReadonlyMap<string, NativeProActiveBrainLike>,
): NormalizedTaskEntry | null {
  const status = (typeof task.status === 'string' ? task.status : '').trim().toLowerCase();
  if (task.isTerminal === true || isGlobalTaskTerminalStatus(status)) {
    return null;
  }
  const rawLabel = task.title?.trim()
    || task.projectName?.trim()
    || task.brainSession?.trim()
    || task.taskId?.trim()
    || '';
  if (!rawLabel) return null;

  const flags = Array.isArray(task.flags) ? task.flags : [];
  const hasBlocker = status === 'blocked'
    || status === 'needs_input'
    || Boolean(task.needsAttention)
    || isGlobalTaskAttentionNeeded(status, flags);

  let stage: NativeProLiveActivityStage;
  let state: 'running' | 'waiting';
  let isAbnormal = false;
  let priority: 1 | 2 | 3 | 4;

  // Check blocker/attention BEFORE rework so a blocked rework pair escalates to priority 1 waiting.
  if (hasBlocker) {
    stage = 'blocked';
    state = 'waiting';
    isAbnormal = true;
    priority = 1;
  } else if (status === 'rework') {
    stage = 'rework';
    state = 'running';
    isAbnormal = true;
    priority = 2;
  } else if (status === 'in_audit' || status === 'awaiting_audit') {
    stage = 'auditing';
    state = 'running';
    priority = 3;
  } else if (status === 'paused') {
    stage = 'waiting';
    state = 'waiting';
    priority = 4;
  } else {
    stage = 'working';
    state = 'running';
    priority = 4;
  }

  const agentType = resolveTaskAgentType(
    task,
    stage,
    selectedServerId,
    mainByName,
    subByName,
    brainByServerAndSession,
  );
  const badgeCfg = getAgentBadgeConfig(agentType);
  const round = normalizeTaskRound(task.round);
  const startedAt = task.startedAt !== undefined
    ? normalizePositiveEpochMs(task.startedAt)
    : normalizePositiveEpochMs(task.createdAt);
  const detail = cleanActiveItemDetail(task.liveSummary)
    ?? cleanActiveItemDetail(task.lastAudit?.summary);

  const serverScope = task.serverId?.trim() || '';
  const idPart = task.taskId?.trim() || rawLabel.toLowerCase();
  const key = `task:${buildServerScopedKey(serverScope, idPart)}`;
  const taskId = cleanActiveItemId(task.taskId);
  const resolvedServerId = cleanActiveItemId(task.serverId) ?? cleanActiveItemId(selectedServerId);
  const resolvedSessionName = cleanActiveItemId(task.brainSession);

  return {
    key,
    priority,
    item: {
      label: cleanActiveItemLabel(rawLabel),
      ...(badgeCfg ? { badge: badgeCfg.label, colorHex: badgeCfg.color } : {}),
      state,
      stage,
      ...(round !== undefined ? { round } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(detail ? { detail } : {}),
      ...(isAbnormal ? { isAbnormal: true } : {}),
      ...(taskId ? { taskId } : {}),
      ...(resolvedServerId ? { serverId: resolvedServerId } : {}),
      ...(resolvedSessionName ? { sessionName: resolvedSessionName } : {}),
    },
  };
}

/**
 * Derive up to 4 live active items prioritizing:
 * 1) blocked/needs_input tasks & pending-question waiting sessions,
 * 2) rework tasks,
 * 3) auditing tasks,
 * 4) working tasks, running main sessions, and running sub-sessions.
 */
export function buildNativeProActiveItems(params: {
  visibleMainSessions: ReadonlyArray<NativeProActiveMainSessionLike>;
  subSessions: ReadonlyArray<NativeProActiveSubSessionLike>;
  runningMain: ReadonlyArray<NativeProActiveMainSessionLike>;
  runningSubs: ReadonlyArray<NativeProActiveSubSessionLike>;
  pendingQuestions: ReadonlyArray<NativeProPendingQuestionLike>;
  activeTasks?: ReadonlyArray<NativeProActiveTaskLike>;
  selectedServerId?: string | null;
  globalBrains?: ReadonlyArray<NativeProActiveBrainLike>;
}): NativeProLiveActivityItem[] {
  const mainByName = new Map<string, NativeProActiveMainSessionLike>();
  for (const session of params.visibleMainSessions) {
    mainByName.set(session.name, session);
  }
  const subByName = new Map<string, NativeProActiveSubSessionLike>();
  for (const sub of params.subSessions) {
    subByName.set(sub.sessionName, sub);
  }
  const brainByServerAndSession = new Map<string, NativeProActiveBrainLike>();
  for (const brain of params.globalBrains ?? []) {
    if (brain.serverId && brain.sessionName) {
      brainByServerAndSession.set(buildServerScopedKey(brain.serverId, brain.sessionName), brain);
    }
  }
  const selectedServerId = params.selectedServerId?.trim() || '';

  const blockedTasks: NormalizedTaskEntry[] = [];
  const reworkTasks: NormalizedTaskEntry[] = [];
  const auditingTasks: NormalizedTaskEntry[] = [];
  const workingTasks: NormalizedTaskEntry[] = [];
  for (const task of params.activeTasks ?? []) {
    const entry = normalizeActiveTaskEntry(
      task,
      selectedServerId,
      mainByName,
      subByName,
      brainByServerAndSession,
    );
    if (!entry) continue;
    if (entry.priority === 1) blockedTasks.push(entry);
    else if (entry.priority === 2) reworkTasks.push(entry);
    else if (entry.priority === 3) auditingTasks.push(entry);
    else workingTasks.push(entry);
  }
  const hasTaskEnrichment =
    blockedTasks.length + reworkTasks.length + auditingTasks.length + workingTasks.length > 0;

  const items: NativeProLiveActivityItem[] = [];
  const seen = new Set<string>();
  const pushTaskBucket = (bucket: ReadonlyArray<NormalizedTaskEntry>) => {
    for (const entry of bucket) {
      if (items.length >= MAX_NATIVE_PRO_ACTIVE_ITEMS) break;
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      items.push(entry.item);
    }
  };

  pushTaskBucket(blockedTasks);

  for (const q of params.pendingQuestions) {
    if (items.length >= MAX_NATIVE_PRO_ACTIVE_ITEMS) break;
    if (!q.sessionName || seen.has(q.sessionName)) continue;
    seen.add(q.sessionName);
    const scopedServerId = cleanActiveItemId(selectedServerId);
    const questionEnrichment = {
      ...(hasTaskEnrichment
        ? {
            stage: 'waiting' as const,
            detail: cleanActiveItemDetail(q.questions?.[0]?.question)
              ?? cleanActiveItemDetail(q.questions?.[0]?.header),
            isAbnormal: true,
          }
        : {}),
      ...(scopedServerId ? { serverId: scopedServerId } : {}),
      sessionName: cleanActiveItemId(q.sessionName),
    };
    const main = mainByName.get(q.sessionName);
    if (main) {
      const label = main.label?.trim() || main.project?.trim() || main.name;
      items.push(toNativeProActiveItem(label, main.agentType, 'waiting', questionEnrichment));
      continue;
    }
    const sub = subByName.get(q.sessionName);
    if (sub) {
      const label = sub.label?.trim() || sub.sessionName;
      items.push(toNativeProActiveItem(label, sub.type, 'waiting', questionEnrichment));
      continue;
    }
    const fallbackLabel = q.questions?.[0]?.header?.trim() || q.sessionName;
    items.push(toNativeProActiveItem(fallbackLabel, undefined, 'waiting', questionEnrichment));
  }

  pushTaskBucket(reworkTasks);
  pushTaskBucket(auditingTasks);
  pushTaskBucket(workingTasks);

  const scopedServerId = cleanActiveItemId(selectedServerId);
  for (const session of params.runningMain) {
    if (items.length >= MAX_NATIVE_PRO_ACTIVE_ITEMS) break;
    if (!session.name || seen.has(session.name)) continue;
    seen.add(session.name);
    const label = session.label?.trim() || session.project?.trim() || session.name;
    items.push(
      toNativeProActiveItem(label, session.agentType, 'running', {
        ...(scopedServerId ? { serverId: scopedServerId } : {}),
        sessionName: cleanActiveItemId(session.name),
      }),
    );
  }

  for (const sub of params.runningSubs) {
    if (items.length >= MAX_NATIVE_PRO_ACTIVE_ITEMS) break;
    if (!sub.sessionName || seen.has(sub.sessionName)) continue;
    seen.add(sub.sessionName);
    const label = sub.label?.trim() || sub.sessionName;
    items.push(
      toNativeProActiveItem(label, sub.type, 'running', {
        ...(scopedServerId ? { serverId: scopedServerId } : {}),
        sessionName: cleanActiveItemId(sub.sessionName),
      }),
    );
  }

  return items;
}

export type NativeProHapticKind = 'success' | 'warning' | 'step';

export interface NativeProPolishContext {
  language?: string;
  project?: string;
  hotwords?: string[];
}

export interface NativeProPluginContract {
  canAddCustomServer?: (args: { count: number }) => Promise<{ allowed?: boolean; reason?: string }>;
  openPaywall?: (args: { reason?: string }) => Promise<{ unlocked?: boolean }>;
  openSettings?: () => Promise<{ opened?: boolean }>;
  syncCustomServers?: (args: { urls: string[] }) => Promise<void>;
  getSyncedCustomServers?: () => Promise<{ urls?: unknown[] }>;
  polishTranscript?: (args: {
    text: string;
    language?: string;
    project?: string;
    hotwords?: string[];
  }) => Promise<{ text?: string; polished?: boolean }>;
  updateLiveActivity?: (args: NativeProLiveActivitySnapshot) => Promise<void>;
  triggerHapticSignature?: (args: { kind: NativeProHapticKind }) => Promise<void>;
  addListener?: (
    eventName: NativeProEventName,
    listenerFunc: (payload: Record<string, unknown>) => void,
  ) => Promise<PluginListenerHandle> | PluginListenerHandle;
}

interface CapacitorGlobalLike {
  isNativePlatform?: () => boolean;
  Plugins?: Record<string, unknown>;
}

function getNativeProPlugin(): NativeProPluginContract | null {
  try {
    if (!isNative()) return null;
    const cap = (globalThis as { Capacitor?: CapacitorGlobalLike }).Capacitor;
    const plugin = cap?.Plugins?.[IMCODES_PRO_PLUGIN_NAME];
    if (!plugin || typeof plugin !== 'object') return null;
    return plugin as NativeProPluginContract;
  } catch {
    return null;
  }
}

export function hasNativeProPlugin(): boolean {
  return getNativeProPlugin() !== null;
}

export async function checkCanAddCustomServer(
  customServerCount: number,
): Promise<{ allowed: boolean; reason?: string }> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.canAddCustomServer !== 'function') {
    return { allowed: true };
  }
  try {
    const res = await plugin.canAddCustomServer({ count: customServerCount });
    return {
      allowed: res?.allowed !== false,
      ...(typeof res?.reason === 'string' && res.reason.trim() ? { reason: res.reason } : {}),
    };
  } catch {
    return { allowed: true };
  }
}

export async function openNativeProPaywall(reason: string): Promise<{ unlocked?: boolean }> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.openPaywall !== 'function') {
    return {};
  }
  try {
    const res = await plugin.openPaywall({ reason });
    return typeof res?.unlocked === 'boolean' ? { unlocked: res.unlocked } : {};
  } catch {
    return {};
  }
}

export async function openNativeProSettings(): Promise<boolean> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.openSettings !== 'function') {
    return false;
  }
  try {
    const res = await plugin.openSettings();
    return res?.opened !== false;
  } catch {
    return false;
  }
}

function normalizeValidServerUrls(urls: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const item of urls) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().replace(/\/+$/, '');
    if (!normalized || seen.has(normalized) || !isValidServerUrl(normalized)) continue;
    seen.add(normalized);
    valid.push(normalized);
  }
  return valid;
}

export async function syncCustomServersToNativePro(urls: readonly string[]): Promise<void> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.syncCustomServers !== 'function') return;
  try {
    await plugin.syncCustomServers({ urls: normalizeValidServerUrls(urls) });
  } catch {
    // Optional extension bridge must fail open.
  }
}

export async function readSyncedCustomServersFromNativePro(): Promise<string[]> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.getSyncedCustomServers !== 'function') return [];
  try {
    const res = await plugin.getSyncedCustomServers();
    return Array.isArray(res?.urls) ? normalizeValidServerUrls(res.urls) : [];
  } catch {
    return [];
  }
}

export async function polishTranscriptViaNativePro(
  text: string,
  context?: NativeProPolishContext,
): Promise<string> {
  if (!text.trim()) return text;
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.polishTranscript !== 'function') return text;

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const result = await Promise.race([
      plugin.polishTranscript({
        text,
        ...(context?.language ? { language: context.language } : {}),
        ...(context?.project ? { project: context.project } : {}),
        ...(Array.isArray(context?.hotwords) && context.hotwords.length > 0
          ? { hotwords: context.hotwords }
          : {}),
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), POLISH_TIMEOUT_MS);
      }),
    ]);
    if (result && typeof result.text === 'string' && result.text.trim()) {
      return result.text;
    }
    return text;
  } catch {
    return text;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function updateNativeProLiveActivity(
  snapshot: NativeProLiveActivitySnapshot,
): Promise<void> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.updateLiveActivity !== 'function') return;
  try {
    const normalizedSnapshot: NativeProLiveActivitySnapshot = Array.isArray(snapshot.activeItems)
      ? {
          ...snapshot,
          activeItems: snapshot.activeItems
            .slice(0, MAX_NATIVE_PRO_ACTIVE_ITEMS)
            .map((item) => {
              const stage = normalizeLiveActivityStage(item.stage);
              const round = normalizeTaskRound(item.round);
              const startedAt = normalizePositiveEpochMs(item.startedAt);
              const detail = cleanActiveItemDetail(item.detail);
              const taskId = cleanActiveItemId(item.taskId);
              const serverId = cleanActiveItemId(item.serverId);
              const sessionName = cleanActiveItemId(item.sessionName);
              return {
                label: cleanActiveItemLabel(item.label ?? ''),
                ...(typeof item.badge === 'string' && item.badge.trim() ? { badge: item.badge.trim() } : {}),
                ...(typeof item.colorHex === 'string' && item.colorHex.trim() ? { colorHex: item.colorHex.trim() } : {}),
                state: item.state === 'waiting' ? 'waiting' : 'running',
                ...(stage ? { stage } : {}),
                ...(round !== undefined ? { round } : {}),
                ...(startedAt !== undefined ? { startedAt } : {}),
                ...(detail ? { detail } : {}),
                ...(item.isAbnormal === true ? { isAbnormal: true } : {}),
                ...(taskId ? { taskId } : {}),
                ...(serverId ? { serverId } : {}),
                ...(sessionName ? { sessionName } : {}),
              };
            }),
        }
      : snapshot;
    await plugin.updateLiveActivity(normalizedSnapshot);
  } catch {
    // Optional extension bridge must fail open.
  }
}

export async function triggerNativeProHapticSignature(kind: NativeProHapticKind): Promise<void> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.triggerHapticSignature !== 'function') return;
  try {
    await plugin.triggerHapticSignature({ kind });
  } catch {
    // Optional extension bridge must fail open.
  }
}

export function subscribeNativeProEvents(
  handler: (event: NativeProEventPayload) => void,
): () => void {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.addListener !== 'function') {
    return () => {};
  }

  let disposed = false;
  const handles: PluginListenerHandle[] = [];
  const register = (eventName: NativeProEventName) => {
    try {
      const pending = plugin.addListener?.(eventName, (raw) => {
        if (disposed) return;
        const payload = raw && typeof raw === 'object' ? raw : undefined;
        handler({ event: eventName, payload } as NativeProEventPayload);
      });
      void Promise.resolve(pending).then((handle) => {
        if (!handle || typeof handle.remove !== 'function') return;
        if (disposed) {
          void Promise.resolve(handle.remove()).catch(() => {});
          return;
        }
        handles.push(handle);
      }).catch(() => {});
    } catch {
      // Optional listener registration failure stays isolated.
    }
  };

  register('proEntitlementChanged');
  register('proOpenVoice');
  register('proOpenSession');
  register('proOpenTask');

  return () => {
    disposed = true;
    for (const handle of handles) {
      try {
        void Promise.resolve(handle.remove()).catch(() => {});
      } catch {
        // Ignore cleanup errors.
      }
    }
  };
}

/**
 * Resolve a fallback display label emitted by iOS widgets (`proOpenSession?label=...`)
 * against known main sessions, sub-sessions, or servers without modifying state on unknown labels.
 */
export function resolveProSessionLabelTarget(
  rawLabel: string | null | undefined,
  context: {
    servers: ReadonlyArray<{ id: string; name?: string | null }>;
    mainSessions: ReadonlyArray<{ name: string; label?: string | null; project?: string | null }>;
    subSessions: ReadonlyArray<{ sessionName: string; label?: string | null }>;
  },
): { serverId: string | null; sessionName: string | null } | null {
  const target = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  if (!target) return null;
  const lowerTarget = target.toLowerCase();

  for (const session of context.mainSessions) {
    if (
      session.label?.trim() === target
      || session.project?.trim() === target
      || session.name === target
    ) {
      return { serverId: null, sessionName: session.name };
    }
  }
  for (const sub of context.subSessions) {
    if (sub.label?.trim() === target || sub.sessionName === target) {
      return { serverId: null, sessionName: sub.sessionName };
    }
  }
  for (const server of context.servers) {
    if (server.id === target || server.name?.trim() === target) {
      return { serverId: server.id, sessionName: null };
    }
  }

  for (const session of context.mainSessions) {
    if (
      session.label?.trim().toLowerCase() === lowerTarget
      || session.project?.trim().toLowerCase() === lowerTarget
      || session.name.toLowerCase() === lowerTarget
    ) {
      return { serverId: null, sessionName: session.name };
    }
  }
  for (const sub of context.subSessions) {
    if (
      sub.label?.trim().toLowerCase() === lowerTarget
      || sub.sessionName.toLowerCase() === lowerTarget
    ) {
      return { serverId: null, sessionName: sub.sessionName };
    }
  }
  for (const server of context.servers) {
    if (
      server.id.toLowerCase() === lowerTarget
      || server.name?.trim().toLowerCase() === lowerTarget
    ) {
      return { serverId: server.id, sessionName: null };
    }
  }

  return null;
}
