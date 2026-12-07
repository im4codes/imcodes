import { AGY_SDK_PROVIDER_ID } from './agy-agent.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE } from './agent-types.js';
import { CODEBUDDY_PROVIDER_IDS } from './codebuddy.js';
import { isGlobalTaskAttentionNeeded, isGlobalTaskTerminalStatus } from './global-task-mode.js';
import { HERMES_AGENT_PROVIDER_ID } from './hermes-agent.js';

export interface AgentBadgeConfig {
  label: string;
  color: string;
  autoLabelPrefix: string;
}

export const AGENT_BADGE_CONFIG: Record<string, AgentBadgeConfig> = {
  'claude-code': { label: 'cc', color: '#7c3aed', autoLabelPrefix: 'CC' },
  'claude-code-sdk': { label: 'cc', color: '#7c3aed', autoLabelPrefix: 'CC' },
  [CLAUDE_CODE_CLI_SDK_AGENT_TYPE]: { label: 'cc', color: '#7c3aed', autoLabelPrefix: 'CC' },
  'codex': { label: 'cx', color: '#d97706', autoLabelPrefix: 'Cx' },
  'codex-sdk': { label: 'cx', color: '#d97706', autoLabelPrefix: 'Cx' },
  'copilot-sdk': { label: 'co', color: '#2563eb', autoLabelPrefix: 'Co' },
  'cursor-headless': { label: 'cu', color: '#0ea5e9', autoLabelPrefix: 'Cu' },
  'opencode-sdk': { label: 'oc', color: '#10b981', autoLabelPrefix: 'OC' },
  'opencode': { label: 'oc', color: '#059669', autoLabelPrefix: 'OC' },
  'openclaw': { label: 'oc', color: '#f97316', autoLabelPrefix: 'OC' },
  'qwen': { label: 'qw', color: '#0f766e', autoLabelPrefix: 'Qw' },
  'grok-sdk': { label: 'gr', color: '#64748b', autoLabelPrefix: 'Gr' },
  'kimi-sdk': { label: 'km', color: '#8b5cf6', autoLabelPrefix: 'Km' },
  [HERMES_AGENT_PROVIDER_ID]: { label: 'he', color: '#14b8a6', autoLabelPrefix: 'He' },
  [AGY_SDK_PROVIDER_ID]: { label: 'ag', color: '#2563eb', autoLabelPrefix: 'Ag' },
  'deepseek-harness': { label: 'ds', color: '#4d6bfe', autoLabelPrefix: 'Ds' },
  'pi': { label: 'pi', color: '#06b6d4', autoLabelPrefix: 'Pi' },
  'muse-code-sdk': { label: 'mu', color: '#0081fb', autoLabelPrefix: 'Mu' },
  [CODEBUDDY_PROVIDER_IDS.CHINA]: { label: 'cb', color: '#22c55e', autoLabelPrefix: 'CB' },
  [CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]: { label: 'cb', color: '#38bdf8', autoLabelPrefix: 'CB' },
  'shell': { label: 'sh', color: '#475569', autoLabelPrefix: 'Sh' },
  'script': { label: 'sc', color: '#64748b', autoLabelPrefix: 'Sc' },
};

export function getAgentBadgeConfig(agentType: string | null | undefined): AgentBadgeConfig | null {
  if (!agentType) return null;
  return AGENT_BADGE_CONFIG[agentType] ?? null;
}

export function inferAgentTypeFromModel(rawModel: string | null | undefined): string | undefined {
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

export const MAX_LIVE_ACTIVITY_ACTIVE_ITEMS = 4;
export const MAX_LIVE_ACTIVITY_ITEM_LABEL_LENGTH = 48;
export const MAX_LIVE_ACTIVITY_ITEM_DETAIL_LENGTH = 120;
export const MAX_LIVE_ACTIVITY_ID_LENGTH = 160;
export const MAX_LIVE_ACTIVITY_LABEL_LENGTH = 80;
export const MAX_LIVE_ACTIVITY_URGENT_PROMPT_LENGTH = 200;

export const LIVE_ACTIVITY_STAGE_WORKING = 'working' as const;
export const LIVE_ACTIVITY_STAGE_AUDITING = 'auditing' as const;
export const LIVE_ACTIVITY_STAGE_REWORK = 'rework' as const;
export const LIVE_ACTIVITY_STAGE_BLOCKED = 'blocked' as const;
export const LIVE_ACTIVITY_STAGE_WAITING = 'waiting' as const;

export type LiveActivityStage =
  | typeof LIVE_ACTIVITY_STAGE_WORKING
  | typeof LIVE_ACTIVITY_STAGE_AUDITING
  | typeof LIVE_ACTIVITY_STAGE_REWORK
  | typeof LIVE_ACTIVITY_STAGE_BLOCKED
  | typeof LIVE_ACTIVITY_STAGE_WAITING;

export const VALID_LIVE_ACTIVITY_STAGES = new Set<LiveActivityStage>([
  LIVE_ACTIVITY_STAGE_WORKING,
  LIVE_ACTIVITY_STAGE_AUDITING,
  LIVE_ACTIVITY_STAGE_REWORK,
  LIVE_ACTIVITY_STAGE_BLOCKED,
  LIVE_ACTIVITY_STAGE_WAITING,
]);

export interface LiveActivityItem {
  key?: string;
  label: string;
  badge?: string;
  colorHex?: string;
  state: 'running' | 'waiting';
  stage?: LiveActivityStage;
  round?: number;
  startedAt?: number;
  detail?: string;
  isAbnormal?: boolean;
  taskId?: string;
  serverId?: string;
  sessionName?: string;
}

export interface LiveActivityContentState {
  runningCount: number;
  totalCount?: number;
  waitingCount: number;
  activeLabel?: string;
  urgentPrompt?: string;
  locale?: string;
  activeItems?: LiveActivityItem[];
  updatedAt: number;
}

export interface LiveActivityActiveMainSessionLike {
  name: string;
  label?: string | null;
  project?: string | null;
  agentType?: string | null;
}

export interface LiveActivityActiveSubSessionLike {
  sessionName: string;
  label?: string | null;
  type?: string | null;
}

export interface LiveActivityPendingQuestionLike {
  sessionName: string;
  questions?: ReadonlyArray<{ header?: string | null; question?: string | null }>;
}

export interface LiveActivityActiveBrainLike {
  serverId: string;
  sessionName: string;
  agentType?: string | null;
}

export interface LiveActivityActiveTaskLike {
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

export function cleanLiveActivityItemLabel(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.slice(0, MAX_LIVE_ACTIVITY_ITEM_LABEL_LENGTH);
}

export function cleanLiveActivityItemDetail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return undefined;
  return compact.slice(0, MAX_LIVE_ACTIVITY_ITEM_DETAIL_LENGTH);
}

export function cleanLiveActivityItemId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_LIVE_ACTIVITY_ID_LENGTH);
}

export function normalizeLiveActivityEpochMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.floor(raw);
}

export function normalizeLiveActivityRound(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.floor(raw);
}

export function normalizeLiveActivityStage(raw: unknown): LiveActivityStage | undefined {
  if (typeof raw !== 'string') return undefined;
  return VALID_LIVE_ACTIVITY_STAGES.has(raw as LiveActivityStage)
    ? (raw as LiveActivityStage)
    : undefined;
}

export function sanitizeLiveActivityItem(item: LiveActivityItem): LiveActivityItem {
  const key = cleanLiveActivityItemId(item.key);
  const stage = normalizeLiveActivityStage(item.stage);
  const round = normalizeLiveActivityRound(item.round);
  const startedAt = normalizeLiveActivityEpochMs(item.startedAt);
  const detail = cleanLiveActivityItemDetail(item.detail);
  const taskId = cleanLiveActivityItemId(item.taskId);
  const serverId = cleanLiveActivityItemId(item.serverId);
  const sessionName = cleanLiveActivityItemId(item.sessionName);
  return {
    ...(key ? { key } : {}),
    label: cleanLiveActivityItemLabel(item.label ?? ''),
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
}

function buildServerScopedKey(serverId: string, id: string): string {
  return `${serverId}\u0000${id}`;
}

function toLiveActivityItem(
  rawLabel: string,
  agentType: string | null | undefined,
  state: 'running' | 'waiting',
  enrichment?: {
    key?: string;
    stage?: LiveActivityStage;
    detail?: string;
    isAbnormal?: boolean;
    taskId?: string;
    serverId?: string;
    sessionName?: string;
  },
): LiveActivityItem {
  const badgeCfg = getAgentBadgeConfig(agentType);
  return {
    ...(enrichment?.key ? { key: enrichment.key } : {}),
    label: cleanLiveActivityItemLabel(rawLabel),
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

function resolveTaskAgentType(
  task: LiveActivityActiveTaskLike,
  stage: LiveActivityStage,
  selectedServerId: string,
  mainByName: ReadonlyMap<string, LiveActivityActiveMainSessionLike>,
  subByName: ReadonlyMap<string, LiveActivityActiveSubSessionLike>,
  brainByServerAndSession: ReadonlyMap<string, LiveActivityActiveBrainLike>,
): string | undefined {
  const taskServerId = task.serverId?.trim() || '';
  const matchesSelectedServer = !selectedServerId || !taskServerId || taskServerId === selectedServerId;

  if (stage === LIVE_ACTIVITY_STAGE_AUDITING) {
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
  item: LiveActivityItem;
}

function normalizeActiveTaskEntry(
  task: LiveActivityActiveTaskLike,
  selectedServerId: string,
  mainByName: ReadonlyMap<string, LiveActivityActiveMainSessionLike>,
  subByName: ReadonlyMap<string, LiveActivityActiveSubSessionLike>,
  brainByServerAndSession: ReadonlyMap<string, LiveActivityActiveBrainLike>,
  includeKey: boolean,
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

  let stage: LiveActivityStage;
  let state: 'running' | 'waiting';
  let isAbnormal = false;
  let priority: 1 | 2 | 3 | 4;

  // Check blocker/attention BEFORE rework so a blocked rework pair escalates to priority 1 waiting.
  if (hasBlocker) {
    stage = LIVE_ACTIVITY_STAGE_BLOCKED;
    state = 'waiting';
    isAbnormal = true;
    priority = 1;
  } else if (status === 'rework') {
    stage = LIVE_ACTIVITY_STAGE_REWORK;
    state = 'running';
    isAbnormal = true;
    priority = 2;
  } else if (status === 'in_audit' || status === 'awaiting_audit') {
    stage = LIVE_ACTIVITY_STAGE_AUDITING;
    state = 'running';
    priority = 3;
  } else if (status === 'paused') {
    stage = LIVE_ACTIVITY_STAGE_WAITING;
    state = 'waiting';
    priority = 4;
  } else {
    stage = LIVE_ACTIVITY_STAGE_WORKING;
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
  const round = normalizeLiveActivityRound(task.round);
  const startedAt = task.startedAt !== undefined
    ? normalizeLiveActivityEpochMs(task.startedAt)
    : normalizeLiveActivityEpochMs(task.createdAt);
  const detail = cleanLiveActivityItemDetail(task.liveSummary)
    ?? cleanLiveActivityItemDetail(task.lastAudit?.summary);

  const serverScope = task.serverId?.trim() || '';
  const idPart = task.taskId?.trim() || rawLabel.toLowerCase();
  const key = `task:${buildServerScopedKey(serverScope, idPart)}`;
  const taskId = cleanLiveActivityItemId(task.taskId);
  const resolvedServerId = cleanLiveActivityItemId(task.serverId) ?? cleanLiveActivityItemId(selectedServerId);
  const resolvedSessionName = cleanLiveActivityItemId(task.brainSession);

  return {
    key,
    priority,
    item: {
      ...(includeKey ? { key: cleanLiveActivityItemId(`task:${serverScope}:${idPart}`) } : {}),
      label: cleanLiveActivityItemLabel(rawLabel),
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
export function buildLiveActivityActiveItems(
  params: {
    visibleMainSessions: ReadonlyArray<LiveActivityActiveMainSessionLike>;
    subSessions: ReadonlyArray<LiveActivityActiveSubSessionLike>;
    runningMain: ReadonlyArray<LiveActivityActiveMainSessionLike & { serverId?: string | null }>;
    runningSubs: ReadonlyArray<LiveActivityActiveSubSessionLike & { serverId?: string | null }>;
    pendingQuestions: ReadonlyArray<LiveActivityPendingQuestionLike & { serverId?: string | null }>;
    activeTasks?: ReadonlyArray<LiveActivityActiveTaskLike>;
    selectedServerId?: string | null;
    globalBrains?: ReadonlyArray<LiveActivityActiveBrainLike>;
  },
  options?: { includeKey?: boolean },
): LiveActivityItem[] {
  const includeKey = options?.includeKey === true;
  const mainByName = new Map<string, LiveActivityActiveMainSessionLike>();
  for (const session of params.visibleMainSessions) {
    mainByName.set(session.name, session);
  }
  const subByName = new Map<string, LiveActivityActiveSubSessionLike>();
  for (const sub of params.subSessions) {
    subByName.set(sub.sessionName, sub);
  }
  const brainByServerAndSession = new Map<string, LiveActivityActiveBrainLike>();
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
      includeKey,
    );
    if (!entry) continue;
    if (entry.priority === 1) blockedTasks.push(entry);
    else if (entry.priority === 2) reworkTasks.push(entry);
    else if (entry.priority === 3) auditingTasks.push(entry);
    else workingTasks.push(entry);
  }
  const hasTaskEnrichment =
    blockedTasks.length + reworkTasks.length + auditingTasks.length + workingTasks.length > 0;

  const items: LiveActivityItem[] = [];
  const seen = new Set<string>();
  const pushTaskBucket = (bucket: ReadonlyArray<NormalizedTaskEntry>) => {
    for (const entry of bucket) {
      if (items.length >= MAX_LIVE_ACTIVITY_ACTIVE_ITEMS) break;
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      items.push(entry.item);
    }
  };

  pushTaskBucket(blockedTasks);

  for (const q of params.pendingQuestions) {
    if (items.length >= MAX_LIVE_ACTIVITY_ACTIVE_ITEMS) break;
    if (!q.sessionName) continue;
    const scopedServerId = cleanLiveActivityItemId(q.serverId) ?? cleanLiveActivityItemId(selectedServerId);
    const dedupKey = q.serverId ? buildServerScopedKey(q.serverId, q.sessionName) : q.sessionName;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const questionEnrichment = {
      ...(includeKey ? { key: cleanLiveActivityItemId(`question:${scopedServerId ?? ''}:${q.sessionName}`) } : {}),
      ...(hasTaskEnrichment
        ? {
            stage: LIVE_ACTIVITY_STAGE_WAITING,
            detail: cleanLiveActivityItemDetail(q.questions?.[0]?.question)
              ?? cleanLiveActivityItemDetail(q.questions?.[0]?.header),
            isAbnormal: true,
          }
        : {}),
      ...(scopedServerId ? { serverId: scopedServerId } : {}),
      sessionName: cleanLiveActivityItemId(q.sessionName),
    };
    const main = mainByName.get(q.sessionName);
    if (main) {
      const label = main.label?.trim() || main.project?.trim() || main.name;
      items.push(toLiveActivityItem(label, main.agentType, 'waiting', questionEnrichment));
      continue;
    }
    const sub = subByName.get(q.sessionName);
    if (sub) {
      const label = sub.label?.trim() || sub.sessionName;
      items.push(toLiveActivityItem(label, sub.type, 'waiting', questionEnrichment));
      continue;
    }
    const fallbackLabel = q.questions?.[0]?.header?.trim() || q.sessionName;
    items.push(toLiveActivityItem(fallbackLabel, undefined, 'waiting', questionEnrichment));
  }

  pushTaskBucket(reworkTasks);
  pushTaskBucket(auditingTasks);
  pushTaskBucket(workingTasks);

  for (const session of params.runningMain) {
    if (items.length >= MAX_LIVE_ACTIVITY_ACTIVE_ITEMS) break;
    if (!session.name) continue;
    const scopedServerId = cleanLiveActivityItemId(session.serverId) ?? cleanLiveActivityItemId(selectedServerId);
    const dedupKey = session.serverId ? buildServerScopedKey(session.serverId, session.name) : session.name;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const label = session.label?.trim() || session.project?.trim() || session.name;
    items.push(
      toLiveActivityItem(label, session.agentType, 'running', {
        ...(includeKey ? { key: cleanLiveActivityItemId(`session:${scopedServerId ?? ''}:${session.name}`) } : {}),
        ...(scopedServerId ? { serverId: scopedServerId } : {}),
        sessionName: cleanLiveActivityItemId(session.name),
      }),
    );
  }

  for (const sub of params.runningSubs) {
    if (items.length >= MAX_LIVE_ACTIVITY_ACTIVE_ITEMS) break;
    if (!sub.sessionName) continue;
    const scopedServerId = cleanLiveActivityItemId(sub.serverId) ?? cleanLiveActivityItemId(selectedServerId);
    const dedupKey = sub.serverId ? buildServerScopedKey(sub.serverId, sub.sessionName) : sub.sessionName;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const label = sub.label?.trim() || sub.sessionName;
    items.push(
      toLiveActivityItem(label, sub.type, 'running', {
        ...(includeKey ? { key: cleanLiveActivityItemId(`sub:${scopedServerId ?? ''}:${sub.sessionName}`) } : {}),
        ...(scopedServerId ? { serverId: scopedServerId } : {}),
        sessionName: cleanLiveActivityItemId(sub.sessionName),
      }),
    );
  }

  return items;
}
