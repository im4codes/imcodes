import { AGY_SDK_PROVIDER_ID } from './agy-agent.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE } from './agent-types.js';
import { CODEBUDDY_PROVIDER_IDS } from './codebuddy.js';
import { isGlobalTaskTerminalStatus } from './global-task-mode.js';
import { isAutoCreatedSubSessionName, TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION } from './task-pair.js';
import { HERMES_AGENT_PROVIDER_ID } from './hermes-agent.js';
import { TRAE_CLI_PROVIDER_ID } from './trae-cli.js';
import { DOUBAO_CLI_PROVIDER_ID } from './doubao-cli.js';
import {
  ASK_QUESTION_PUSH_RECOMMENDED_ANSWER_MAX_BYTES,
  ASK_QUESTION_PUSH_TOOL_USE_ID_MAX_CHARS,
  isSubSessionName,
  LIVE_ACTIVITY_STAGE_WORKING,
  LIVE_ACTIVITY_STAGE_AUDITING,
  LIVE_ACTIVITY_STAGE_REWORK,
  LIVE_ACTIVITY_STAGE_BLOCKED,
  LIVE_ACTIVITY_STAGE_WAITING,
  LIVE_ACTIVITY_STAGE_QUEUED,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
  VALID_LIVE_ACTIVITY_STAGES,
  type LiveActivityStage,
  type LiveActivityItem,
  type LiveActivityPendingAsk,
  type LiveActivityContentState,
  type PushNotificationType,
} from './push-notifications.js';
import { isWorkingSessionState } from './session-activity-types.js';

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
  [TRAE_CLI_PROVIDER_ID]: { label: 'tr', color: '#0ea5e9', autoLabelPrefix: 'Tr' },
  [DOUBAO_CLI_PROVIDER_ID]: { label: 'db', color: '#3b82f6', autoLabelPrefix: 'Db' },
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

export const MAX_LIVE_ACTIVITY_ACTIVE_ITEMS = 8;
export const MAX_LIVE_ACTIVITY_ITEM_LABEL_LENGTH = 48;
export const MAX_LIVE_ACTIVITY_ITEM_DETAIL_LENGTH = 120;
export const MAX_LIVE_ACTIVITY_SERVER_NAME_LENGTH = 32;
export const MAX_LIVE_ACTIVITY_ID_LENGTH = 160;
export const MAX_LIVE_ACTIVITY_LABEL_LENGTH = 80;
export const MAX_LIVE_ACTIVITY_URGENT_PROMPT_LENGTH = 200;
export const MAX_LIVE_ACTIVITY_PENDING_ASK_ANSWER_LENGTH = 120;
export const MAX_LIVE_ACTIVITY_PENDING_ASK_LABEL_LENGTH = 64;
export const MAX_LIVE_ACTIVITY_PENDING_ASK_QUESTION_LENGTH = 160;
export const MAX_LIVE_ACTIVITY_PENDING_ASK_TITLE_LENGTH = 80;

export {
  LIVE_ACTIVITY_STAGE_WORKING,
  LIVE_ACTIVITY_STAGE_AUDITING,
  LIVE_ACTIVITY_STAGE_REWORK,
  LIVE_ACTIVITY_STAGE_BLOCKED,
  LIVE_ACTIVITY_STAGE_WAITING,
  LIVE_ACTIVITY_STAGE_QUEUED,
  VALID_LIVE_ACTIVITY_STAGES,
  type LiveActivityStage,
  type LiveActivityItem,
  type LiveActivityPendingAsk,
  type LiveActivityContentState,
};

const liveActivityUtf8Encoder = new TextEncoder();

/**
 * Validate and normalize a Live Activity `pendingAsk` payload.
 * Never truncates `recommendedAnswer`: if the answer exceeds length or byte
 * limits, returns `undefined` so a partial/corrupted answer is never submitted.
 */
export function sanitizeLiveActivityPendingAsk(raw: unknown): LiveActivityPendingAsk | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const serverId = typeof obj.serverId === 'string' ? obj.serverId.trim() : '';
  const sessionName = typeof obj.sessionName === 'string' ? obj.sessionName.trim() : '';
  const toolUseId = typeof obj.toolUseId === 'string' ? obj.toolUseId.trim() : '';
  const userId = typeof obj.userId === 'string' ? obj.userId.trim() : '';
  const rawOrigin = typeof obj.serverOrigin === 'string' ? obj.serverOrigin.trim() : '';
  const replyAuth = typeof obj.replyAuth === 'string' ? obj.replyAuth.trim() : '';
  const recommendedAnswer = typeof obj.recommendedAnswer === 'string' ? obj.recommendedAnswer.trim() : '';
  if (!serverId || !sessionName || !toolUseId || !userId || !rawOrigin || !replyAuth || !recommendedAnswer) {
    return undefined;
  }
  if (toolUseId.length > ASK_QUESTION_PUSH_TOOL_USE_ID_MAX_CHARS) return undefined;
  if (
    recommendedAnswer.length > MAX_LIVE_ACTIVITY_PENDING_ASK_ANSWER_LENGTH
    || liveActivityUtf8Encoder.encode(recommendedAnswer).length > ASK_QUESTION_PUSH_RECOMMENDED_ANSWER_MAX_BYTES
  ) {
    return undefined;
  }
  let serverOrigin: string;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    serverOrigin = parsed.origin;
  } catch {
    return undefined;
  }
  const recommendedLabel = typeof obj.recommendedLabel === 'string' && obj.recommendedLabel.trim()
    ? sliceUtf16Safe(obj.recommendedLabel.replace(/\s+/g, ' ').trim(), MAX_LIVE_ACTIVITY_PENDING_ASK_LABEL_LENGTH)
    : undefined;
  const question = typeof obj.question === 'string' && obj.question.trim()
    ? sliceUtf16Safe(obj.question.replace(/\s+/g, ' ').trim(), MAX_LIVE_ACTIVITY_PENDING_ASK_QUESTION_LENGTH)
    : undefined;
  const title = typeof obj.title === 'string' && obj.title.trim()
    ? sliceUtf16Safe(obj.title.replace(/\s+/g, ' ').trim(), MAX_LIVE_ACTIVITY_PENDING_ASK_TITLE_LENGTH)
    : undefined;
  return {
    serverId,
    sessionName,
    toolUseId,
    userId,
    serverOrigin,
    replyAuth,
    recommendedAnswer,
    ...(recommendedLabel ? { recommendedLabel } : {}),
    ...(question ? { question } : {}),
    ...(title ? { title } : {}),
  };
}

/**
 * Normalize an optional non-negative Live Activity counter (for example 24h `completedCount`),
 * dropping non-numeric, negative, NaN, or non-finite values cleanly instead of coercing to 0.
 */
export function normalizeLiveActivityCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

export type LiveActivityDetailKind = 'user_prompt' | 'reply' | 'tool';

export interface LiveActivityActiveMainSessionLike {
  serverId?: string | null;
  serverName?: string | null;
  name: string;
  label?: string | null;
  project?: string | null;
  agentType?: string | null;
  state?: string | null;
  detail?: string | null;
  detailKind?: LiveActivityDetailKind;
  startedAt?: number | null;
}

export interface LiveActivityActiveSubSessionLike {
  serverId?: string | null;
  serverName?: string | null;
  sessionName: string;
  label?: string | null;
  type?: string | null;
  state?: string | null;
  suppressedAuto?: boolean;
  pairCreatedMetadata?: { autoCreated?: boolean } | null;
  executionCloneMetadata?: { kind?: string } | null;
}

export interface LiveActivityPendingQuestionLike {
  serverId?: string | null;
  serverName?: string | null;
  sessionName: string;
  suppressedAuto?: boolean;
  questions?: ReadonlyArray<{ header?: string | null; question?: string | null }>;
  toolUseId?: string | null;
  recommendedAnswer?: string | null;
  recommendedLabel?: string | null;
  title?: string | null;
}

export interface LiveActivityActiveBrainLike {
  serverId: string;
  sessionName: string;
  agentType?: string | null;
  serverName?: string | null;
  projectName?: string | null;
  label?: string | null;
  state?: string | null;
}

export interface LiveActivityActiveTaskLike {
  serverId?: string | null;
  serverName?: string | null;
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
  scheduling?: {
    manual?: boolean;
    dependsOn?: ReadonlyArray<string>;
    hiddenDependencyCount?: number;
  } | null;
}

export function cleanLiveActivityItemLabel(raw: string): string {
  const trimmed = raw.trim();
  return sliceUtf16Safe(trimmed, MAX_LIVE_ACTIVITY_ITEM_LABEL_LENGTH);
}

function stripLiveActivityNoise(input: string): string {
  let text = input
    // Unwrap IM.codes resource tokens and markdown links cleanly without keeping internal IDs or raw URLs.
    .replace(/\[(?:RemoteDesktop|CloudDoc):\s*([^\]|]+?)\s*\|\s*id=[^\]]+\]/gi, '$1')
    .replace(/\[([^\]]+)\]\((?:https?|file):\/\/[^)]+\)/gi, '$1')
    // Strip worktree / local filesystem / temp paths and internal IDs / UUIDs.
    .replace(/(?:file:\/\/)?(?:\/Users|\/home|\/tmp|\/var\/root|\/private)\/[^\s,;，。)\]）"']+/g, ' ')
    .replace(/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4,}(?:-[0-9a-fA-F]{4,}){2,}\b/g, ' ')
    .replace(/\b(?:tsk|deck_sub|msg|call)_[A-Za-z0-9_-]+\b/g, ' ')
    // Strip explicit git hash references (HEAD/base/commit/复审) and mixed hex SHA tokens (>=10 chars).
    .replace(/(?:核对\s*)?(?:Round\s*\d+\s*)?(?:固定\s*HEAD|fixed\s+HEAD|HEAD|base|commit|复审)\s*[:：]?\s*[0-9a-fA-F]{7,64}\b/gi, ' ')
    .replace(/\b(?=[0-9a-fA-F]*\d)(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{10,64}\b/g, ' ')
    // Strip markdown decoration and boilerplate preambles.
    .replace(/(?:^|\s)#{1,6}\s+/g, ' ')
    .replace(/\*\*|__|`/g, '')
    .replace(/(?:核对固定\s*HEAD|固定\s*HEAD|fixed\s+HEAD|Round\s*\d+\s*(?:复审|固定\s*HEAD)|Exact-HEAD[^:：]*[:：]?)\s*[,，。:：]*/gi, ' ')
    .replace(/(?:工作树干净|Working tree(?:\s+is)?\s+clean|clean\/diff\s*--check\s*正常|git\s+status\s+--short\s+empty)[,，。.;；\s]*/gi, ' ');

  text = text
    .replace(/\s+/g, ' ')
    .replace(/\s*([,，。.;；:：!！?？])\s*(?:\1\s*)+/g, '$1 ')
    .replace(/^[\s,，。.;；:：\-*•]+/, '')
    .trim();

  return text;
}

export function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Strict cleaner for newly extracted live-activity details: never resurrects raw
 * paths, hashes, UUIDs, internal IDs, or boilerplate if noise scrubbing emptied the string.
 */
export function cleanStrictLiveActivityDetail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = stripLiveActivityNoise(raw);
  if (!cleaned) return undefined;
  return sliceUtf16Safe(cleaned, MAX_LIVE_ACTIVITY_ITEM_DETAIL_LENGTH) || undefined;
}

export function cleanLiveActivityItemDetail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = stripLiveActivityNoise(raw);
  const compact = (cleaned || raw.replace(/\s+/g, ' ').trim());
  if (!compact) return undefined;
  return sliceUtf16Safe(compact, MAX_LIVE_ACTIVITY_ITEM_DETAIL_LENGTH) || undefined;
}

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

function truncateLiveActivityText(text: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return sliceUtf16Safe(text, maxLength);
  const prefix = sliceUtf16Safe(text, maxLength - 1).trimEnd();
  return prefix ? `${prefix}…` : sliceUtf16Safe(text, maxLength);
}

function wrapUserPromptForLiveActivity(
  detail: string,
  locale?: string,
  maxLength = MAX_LIVE_ACTIVITY_ITEM_DETAIL_LENGTH,
): string {
  if (maxLength <= 0) return '';
  if (
    detail.startsWith('正在处理「')
    || detail.startsWith('処理中「')
    || detail.startsWith('Processing "')
  ) {
    return truncateLiveActivityText(detail, maxLength);
  }
  const normLocale = typeof locale === 'string' ? locale.trim().toLowerCase() : '';
  let prefix = 'Processing "';
  let suffix = '"';
  if (normLocale.startsWith('ja')) {
    prefix = '処理中「';
    suffix = '」';
  } else if (normLocale.startsWith('zh') || (!normLocale && CJK_CHAR_RE.test(detail))) {
    prefix = '正在处理「';
    suffix = '」';
  }
  const minBudget = prefix.length + suffix.length + 1;
  if (maxLength < minBudget) {
    return sliceUtf16Safe(detail, maxLength);
  }
  const innerBudget = maxLength - prefix.length - suffix.length;
  const inner = truncateLiveActivityText(detail, innerBudget);
  return sliceUtf16Safe(`${prefix}${inner}${suffix}`, maxLength);
}

function formatLiveActivityTaskProgress(
  task: LiveActivityActiveTaskLike,
  stage: LiveActivityStage,
): string | undefined {
  const title = cleanStrictLiveActivityDetail(task.title?.trim() || task.projectName?.trim() || task.taskId?.trim());
  const summary = cleanStrictLiveActivityDetail(task.liveSummary) ?? cleanStrictLiveActivityDetail(task.lastAudit?.summary);
  if (title && summary) return `${title}: ${summary}`;
  if (title) return `${title} (${stage})`;
  return summary;
}

/**
 * Format a main session's Live Activity `detail` with optional `user_prompt`
 * localization and optional linked active-task progress, bounded to 120 chars.
 */
export function formatLiveActivityMainDetail(
  rawDetail: unknown,
  detailKind?: LiveActivityDetailKind,
  mergedTaskProgress?: string,
  locale?: string,
): string | undefined {
  const cleanedMain = detailKind === 'tool' ? undefined : cleanStrictLiveActivityDetail(rawDetail);
  const cleanedTask = cleanStrictLiveActivityDetail(mergedTaskProgress);
  if (!cleanedMain && !cleanedTask) return undefined;
  if (!cleanedMain) return cleanedTask;
  if (!cleanedTask) {
    return detailKind === 'user_prompt'
      ? cleanStrictLiveActivityDetail(wrapUserPromptForLiveActivity(cleanedMain, locale, MAX_LIVE_ACTIVITY_ITEM_DETAIL_LENGTH))
      : cleanedMain;
  }

  const formattedMain = detailKind === 'user_prompt'
    ? wrapUserPromptForLiveActivity(cleanedMain, locale, MAX_LIVE_ACTIVITY_ITEM_DETAIL_LENGTH)
    : cleanedMain;
  if (formattedMain === cleanedTask) return formattedMain;

  const separator = ' · ';
  const combined = `${formattedMain}${separator}${cleanedTask}`;
  if (combined.length <= MAX_LIVE_ACTIVITY_ITEM_DETAIL_LENGTH) {
    return cleanStrictLiveActivityDetail(combined);
  }

  const budget = MAX_LIVE_ACTIVITY_ITEM_DETAIL_LENGTH - separator.length;
  const taskTarget = Math.min(cleanedTask.length, Math.max(40, Math.floor(budget * 0.45)));
  const mainBudget = Math.max(24, budget - taskTarget);
  const mainPart = detailKind === 'user_prompt'
    ? wrapUserPromptForLiveActivity(cleanedMain, locale, mainBudget)
    : truncateLiveActivityText(formattedMain, mainBudget);
  const taskBudget = Math.max(20, budget - mainPart.length);
  const taskPart = truncateLiveActivityText(cleanedTask, taskBudget);
  return cleanStrictLiveActivityDetail(`${mainPart}${separator}${taskPart}`);
}

const TOOL_SUMMARY_INPUT_KEYS = [
  'toolSummary',
  'description',
  'command',
  'query',
  'pattern',
  'title',
  'subject',
  'file_path',
  'path',
] as const;

function looksLikeRawJsonPayload(trimmed: string): boolean {
  if (trimmed.startsWith('{')) return true;
  if (!trimmed.startsWith('[')) return false;
  return trimmed.length > 512 || /^\[\s*(?:$|\{|\[|"|\d|-|true\b|false\b|null\b|\])/.test(trimmed);
}

function readConciseToolText(raw: unknown, depth = 0): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (looksLikeRawJsonPayload(trimmed)) {
      if (depth === 0 && trimmed.length <= 8192) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          const fromJson = readConciseToolText(parsed, depth + 1);
          if (fromJson) return fromJson;
        } catch {
          // Skip malformed raw JSON strings instead of leaking JSON fragments.
        }
      }
      return undefined;
    }
    return sliceUtf16Safe(trimmed, 512);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  for (const key of TOOL_SUMMARY_INPUT_KEYS) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) {
      const candidate = value.trim();
      if (looksLikeRawJsonPayload(candidate)) {
        const nested = depth < 2 ? readConciseToolText(candidate, depth + 1) : undefined;
        if (nested) return nested;
        continue;
      }
      return sliceUtf16Safe(candidate, 512);
    }
  }
  return undefined;
}

/**
 * Extract a concise, path/hash/JSON-scrubbed <=120-char UTF-16-safe summary from a `tool.call` payload.
 */
export function extractLiveActivityToolSummary(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  const rawTool = typeof record.tool === 'string'
    ? record.tool.trim()
    : (typeof record.toolName === 'string' ? record.toolName.trim() : '');
  const toolName = cleanStrictLiveActivityDetail(rawTool) ?? '';

  const rawCandidate =
    readConciseToolText(record.toolSummary)
    ?? readConciseToolText(record.description)
    ?? readConciseToolText(record.input)
    ?? readConciseToolText(record.detail);
  const candidate = rawCandidate ? cleanStrictLiveActivityDetail(rawCandidate) : undefined;

  if (candidate) {
    const combined = toolName
      ? (candidate.toLowerCase().startsWith(toolName.toLowerCase()) ? candidate : `${toolName}: ${candidate}`)
      : candidate;
    const cleaned = cleanStrictLiveActivityDetail(combined)?.replace(/[:：]\s*$/, '').trim();
    if (cleaned) return sliceUtf16Safe(cleaned, MAX_LIVE_ACTIVITY_ITEM_DETAIL_LENGTH) || undefined;
  }

  return toolName || undefined;
}

export function cleanLiveActivityItemId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return sliceUtf16Safe(trimmed, MAX_LIVE_ACTIVITY_ID_LENGTH) || undefined;
}

export function cleanLiveActivityServerName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  if (!trimmed) return undefined;
  return sliceUtf16Safe(trimmed, MAX_LIVE_ACTIVITY_SERVER_NAME_LENGTH).trim() || undefined;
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
  const serverName = cleanLiveActivityServerName(item.serverName);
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
    ...(serverName ? { serverName } : {}),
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
    startedAt?: number;
    detail?: string;
    isAbnormal?: boolean;
    taskId?: string;
    serverId?: string;
    serverName?: string;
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
    ...(enrichment?.startedAt !== undefined ? { startedAt: enrichment.startedAt } : {}),
    ...(enrichment?.detail ? { detail: enrichment.detail } : {}),
    ...(enrichment?.isAbnormal ? { isAbnormal: true } : {}),
    ...(enrichment?.taskId ? { taskId: enrichment.taskId } : {}),
    ...(enrichment?.serverId ? { serverId: enrichment.serverId } : {}),
    ...(enrichment?.serverName ? { serverName: enrichment.serverName } : {}),
    ...(enrichment?.sessionName ? { sessionName: enrichment.sessionName } : {}),
  };
}

function resolveTaskAgentType(
  task: LiveActivityActiveTaskLike,
  stage: LiveActivityStage,
  selectedServerId: string,
  lookupSub: (sessionName: string, serverId?: string | null) => LiveActivityActiveSubSessionLike | undefined,
  lookupMain: (sessionName: string, serverId?: string | null) => LiveActivityActiveMainSessionLike | undefined,
  brainByServerAndSession: ReadonlyMap<string, LiveActivityActiveBrainLike>,
): string | undefined {
  const taskServerId = task.serverId?.trim() || selectedServerId || '';

  if (stage === LIVE_ACTIVITY_STAGE_AUDITING) {
    const auditorSub = (task.auditor && lookupSub(task.auditor, taskServerId))
      || (task.auditorLabel && lookupSub(task.auditorLabel, taskServerId))
      || undefined;
    if (auditorSub?.type) return auditorSub.type;
    return inferAgentTypeFromModel(task.auditorModel);
  }

  const execSub = (task.executorLabel && lookupSub(task.executorLabel, taskServerId)) || undefined;
  if (execSub?.type) return execSub.type;
  const inferredExec = inferAgentTypeFromModel(task.executorModel);
  if (inferredExec) return inferredExec;

  const brainSession = task.brainSession?.trim() || '';
  if (brainSession && taskServerId) {
    const serverBrain = brainByServerAndSession.get(buildServerScopedKey(taskServerId, brainSession));
    if (serverBrain?.agentType) return serverBrain.agentType;
  }
  if (brainSession) {
    return lookupMain(brainSession, taskServerId)?.agentType ?? undefined;
  }
  return undefined;
}

interface NormalizedTaskEntry {
  key: string;
  priority: 1 | 2 | 3 | 4 | 5;
  item: LiveActivityItem;
}

export interface NormalizedLiveActivityTaskState {
  state: 'running' | 'waiting';
  stage: LiveActivityStage;
  isAbnormal: boolean;
  priority: 1 | 2 | 3 | 4 | 5;
}

/**
 * Normalize a TaskPair status + attention flags into the wire `LiveActivityItem`
 * `state` (`running` | `waiting`) and `stage` enum shared with native Swift parsers.
 */
export function normalizeLiveActivityTaskState(
  task: Pick<LiveActivityActiveTaskLike, 'status' | 'flags' | 'needsAttention' | 'scheduling'>,
): NormalizedLiveActivityTaskState {
  const status = (typeof task.status === 'string' ? task.status : '').trim().toLowerCase();
  const isQueuedOrPaused = status === 'queued'
    || status === 'paused'
    || Boolean(task.scheduling?.manual)
    || (task.scheduling?.dependsOn?.length ?? 0) > 0
    || (task.scheduling?.hiddenDependencyCount ?? 0) > 0;
  if (isQueuedOrPaused) {
    return { state: 'waiting', stage: LIVE_ACTIVITY_STAGE_QUEUED, isAbnormal: false, priority: 5 };
  }

  // Task-pair internal Brain-decision wait states and participant blockers (awaiting_brain_decision,
  // blocked, needs_input, needs_decision) are handled internally by Brain, NEVER require human-user
  // action, and MUST NOT count toward waitingCount or trigger waiting/abnormal Live Activity alerts.
  if (
    status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION
    || status === 'blocked'
    || status === 'needs_input'
    || status === 'needs_decision'
  ) {
    return { state: 'running', stage: LIVE_ACTIVITY_STAGE_WORKING, isAbnormal: false, priority: 4 };
  }
  if (status === 'rework') {
    return { state: 'running', stage: LIVE_ACTIVITY_STAGE_REWORK, isAbnormal: true, priority: 2 };
  }
  if (status === 'in_audit' || status === 'awaiting_audit') {
    return { state: 'running', stage: LIVE_ACTIVITY_STAGE_AUDITING, isAbnormal: false, priority: 3 };
  }
  return { state: 'running', stage: LIVE_ACTIVITY_STAGE_WORKING, isAbnormal: false, priority: 4 };
}

function normalizeActiveTaskEntry(
  task: LiveActivityActiveTaskLike,
  selectedServerId: string,
  lookupSub: (sessionName: string, serverId?: string | null) => LiveActivityActiveSubSessionLike | undefined,
  lookupMain: (sessionName: string, serverId?: string | null) => LiveActivityActiveMainSessionLike | undefined,
  brainByServerAndSession: ReadonlyMap<string, LiveActivityActiveBrainLike>,
  resolveServerName: (rawServerName: string | null | undefined, serverId: string | null | undefined) => string | undefined,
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

  const { stage, state, isAbnormal, priority } = normalizeLiveActivityTaskState(task);

  const agentType = resolveTaskAgentType(
    task,
    stage,
    selectedServerId,
    lookupSub,
    lookupMain,
    brainByServerAndSession,
  );
  const badgeCfg = getAgentBadgeConfig(agentType);
  const round = normalizeLiveActivityRound(task.round);
  const startedAt = stage === LIVE_ACTIVITY_STAGE_QUEUED
    ? normalizeLiveActivityEpochMs(task.startedAt)
    : (task.startedAt !== undefined
      ? normalizeLiveActivityEpochMs(task.startedAt)
      : normalizeLiveActivityEpochMs(task.createdAt));
  const detail = cleanLiveActivityItemDetail(task.liveSummary)
    ?? cleanLiveActivityItemDetail(task.lastAudit?.summary);

  const serverScope = task.serverId?.trim() || '';
  const idPart = task.taskId?.trim() || rawLabel.toLowerCase();
  const key = `task:${buildServerScopedKey(serverScope, idPart)}`;
  const taskId = cleanLiveActivityItemId(task.taskId);
  const resolvedServerId = cleanLiveActivityItemId(task.serverId) ?? cleanLiveActivityItemId(selectedServerId);
  const resolvedServerName = resolveServerName(task.serverName, resolvedServerId);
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
      ...(resolvedServerName ? { serverName: resolvedServerName } : {}),
      ...(resolvedSessionName ? { sessionName: resolvedSessionName } : {}),
    },
  };
}

export interface LiveActivityProjectionResult {
  activeItems: LiveActivityItem[];
  allItemsCount: number;
  runningTaskCount: number;
  waitingTaskCount: number;
  nonTerminalTaskCount: number;
  waitingSessionCount: number;
  runningCount: number;
  waitingCount: number;
  totalCount: number;
  oldestActiveStartedAt?: number;
  attentionItem?: LiveActivityItem;
  attentionDetail?: string;
  /** User-actionable prompt text from pending questions or permission waits only (never rework/internal task states). */
  urgentPrompt?: string;
  /** Identifies the exact session/source that produced `urgentPrompt` so `pendingAsk` never mismatches another session. */
  urgentPromptTarget?: {
    serverId?: string;
    sessionName: string;
    kind: 'question' | 'permission';
  };
}

/**
 * Compute full untruncated counts plus up to 4 priority-ordered live active items:
 * 1) blocked/needs_input tasks, pending-question waiting sessions & permission sessions,
 * 2) rework tasks,
 * 3) auditing tasks,
 * 4) working tasks, running main sessions, and running sub-sessions.
 */
export function buildLiveActivityProjection(
  params: {
    visibleMainSessions: ReadonlyArray<LiveActivityActiveMainSessionLike>;
    subSessions: ReadonlyArray<LiveActivityActiveSubSessionLike>;
    runningMain: ReadonlyArray<LiveActivityActiveMainSessionLike & { serverId?: string | null }>;
    runningSubs: ReadonlyArray<LiveActivityActiveSubSessionLike & { serverId?: string | null }>;
    pendingQuestions: ReadonlyArray<LiveActivityPendingQuestionLike & { serverId?: string | null }>;
    activeTasks?: ReadonlyArray<LiveActivityActiveTaskLike>;
    selectedServerId?: string | null;
    globalBrains?: ReadonlyArray<LiveActivityActiveBrainLike>;
    servers?: ReadonlyArray<{ id: string; name?: string | null }>;
    serverNamesById?: ReadonlyMap<string, string> | Readonly<Record<string, string | null | undefined>>;
  },
  options?: { includeKey?: boolean; includeSubSessions?: boolean; locale?: string },
): LiveActivityProjectionResult {
  const includeKey = options?.includeKey === true;
  const includeSubSessions = options?.includeSubSessions === true;
  const selectedServerId = params.selectedServerId?.trim() || '';

  const serverNameMap = new Map<string, string>();
  for (const srv of params.servers ?? []) {
    const sid = srv.id?.trim() || '';
    const name = cleanLiveActivityServerName(srv.name);
    if (sid && name) {
      serverNameMap.set(sid, name);
    }
  }
  if (params.serverNamesById instanceof Map) {
    for (const [rawId, rawName] of params.serverNamesById.entries()) {
      const sid = typeof rawId === 'string' ? rawId.trim() : '';
      const name = cleanLiveActivityServerName(rawName);
      if (sid && name) {
        serverNameMap.set(sid, name);
      }
    }
  } else if (params.serverNamesById && typeof params.serverNamesById === 'object') {
    for (const [rawId, rawName] of Object.entries(params.serverNamesById)) {
      const sid = rawId.trim();
      const name = cleanLiveActivityServerName(rawName);
      if (sid && name) {
        serverNameMap.set(sid, name);
      }
    }
  }
  const resolveServerName = (
    rawServerName: string | null | undefined,
    serverId: string | null | undefined,
  ): string | undefined => {
    const explicit = cleanLiveActivityServerName(rawServerName);
    if (explicit) return explicit;
    const cleanSid = serverId?.trim() || '';
    return cleanSid ? serverNameMap.get(cleanSid) : undefined;
  };

  const mainByServerAndName = new Map<string, LiveActivityActiveMainSessionLike>();
  const mainByUnscopedName = new Map<string, LiveActivityActiveMainSessionLike>();
  for (const session of params.visibleMainSessions) {
    const sid = session.serverId?.trim() || '';
    if (sid) {
      mainByServerAndName.set(buildServerScopedKey(sid, session.name), session);
    } else {
      mainByUnscopedName.set(session.name, session);
    }
  }

  const subByServerAndName = new Map<string, LiveActivityActiveSubSessionLike>();
  const subByUnscopedName = new Map<string, LiveActivityActiveSubSessionLike>();
  const suppressedAutoSubKeys = new Set<string>();
  const suppressedAutoSubNames = new Set<string>();
  const recordSuppressedAutoSub = (sessionName: string, serverId?: string | null) => {
    const cleanName = sessionName.trim();
    if (!cleanName) return;
    const cleanSid = serverId?.trim() || '';
    if (cleanSid) {
      suppressedAutoSubKeys.add(buildServerScopedKey(cleanSid, cleanName));
    } else if (selectedServerId) {
      suppressedAutoSubKeys.add(buildServerScopedKey(selectedServerId, cleanName));
    } else {
      suppressedAutoSubNames.add(cleanName);
    }
  };
  for (const sub of params.subSessions) {
    const sid = sub.serverId?.trim() || '';
    if (sid) {
      subByServerAndName.set(buildServerScopedKey(sid, sub.sessionName), sub);
    } else {
      subByUnscopedName.set(sub.sessionName, sub);
    }
    if (
      sub.suppressedAuto === true
      || sub.pairCreatedMetadata?.autoCreated === true
      || sub.executionCloneMetadata != null
      || isAutoCreatedSubSessionName(sub.sessionName)
    ) {
      recordSuppressedAutoSub(sub.sessionName, sid);
    }
  }
  for (const sub of params.runningSubs) {
    if (
      sub.suppressedAuto === true
      || sub.pairCreatedMetadata?.autoCreated === true
      || sub.executionCloneMetadata != null
      || isAutoCreatedSubSessionName(sub.sessionName)
    ) {
      recordSuppressedAutoSub(sub.sessionName, sub.serverId);
    }
  }
  for (const q of params.pendingQuestions) {
    if (q.suppressedAuto === true || isAutoCreatedSubSessionName(q.sessionName)) {
      recordSuppressedAutoSub(q.sessionName, q.serverId);
    }
  }
  const isSuppressedAutoSubSession = (
    sessionName: string,
    serverId?: string | null,
    explicit?: boolean,
  ): boolean => {
    if (explicit === true || isAutoCreatedSubSessionName(sessionName)) return true;
    const cleanSid = serverId?.trim() || '';
    if (cleanSid) {
      return suppressedAutoSubKeys.has(buildServerScopedKey(cleanSid, sessionName));
    }
    if (selectedServerId) {
      return suppressedAutoSubKeys.has(buildServerScopedKey(selectedServerId, sessionName));
    }
    return suppressedAutoSubNames.has(sessionName);
  };

  const brainByServerAndSession = new Map<string, LiveActivityActiveBrainLike>();
  for (const brain of params.globalBrains ?? []) {
    if (brain.serverId && brain.sessionName) {
      brainByServerAndSession.set(buildServerScopedKey(brain.serverId, brain.sessionName), brain);
    }
  }

  const lookupMain = (sessionName: string, serverId?: string | null): LiveActivityActiveMainSessionLike | undefined => {
    const cleanServerId = serverId?.trim() || '';
    if (cleanServerId) {
      const exact = mainByServerAndName.get(buildServerScopedKey(cleanServerId, sessionName));
      if (exact) return exact;
      if (selectedServerId && cleanServerId === selectedServerId) {
        return mainByUnscopedName.get(sessionName);
      }
      return undefined;
    }
    if (selectedServerId) {
      return mainByServerAndName.get(buildServerScopedKey(selectedServerId, sessionName))
        ?? mainByUnscopedName.get(sessionName);
    }
    return mainByUnscopedName.get(sessionName);
  };

  const lookupSub = (sessionName: string, serverId?: string | null): LiveActivityActiveSubSessionLike | undefined => {
    const cleanServerId = serverId?.trim() || '';
    if (cleanServerId) {
      const exact = subByServerAndName.get(buildServerScopedKey(cleanServerId, sessionName));
      if (exact) return exact;
      if (selectedServerId && cleanServerId === selectedServerId) {
        return subByUnscopedName.get(sessionName);
      }
      return undefined;
    }
    if (selectedServerId) {
      return subByServerAndName.get(buildServerScopedKey(selectedServerId, sessionName))
        ?? subByUnscopedName.get(sessionName);
    }
    return subByUnscopedName.get(sessionName);
  };

  const isKnownOrPrefixedSub = (sessionName: string, serverId?: string | null): boolean =>
    isSubSessionName(sessionName)
    || (!lookupMain(sessionName, serverId) && Boolean(lookupSub(sessionName, serverId)));

  const blockedTasks: NormalizedTaskEntry[] = [];
  const reworkTasks: NormalizedTaskEntry[] = [];
  const auditingTasks: NormalizedTaskEntry[] = [];
  const workingTasks: NormalizedTaskEntry[] = [];
  const queuedTasks: NormalizedTaskEntry[] = [];
  const linkedTaskByBrainKey = new Map<string, { priority: 1 | 2 | 3 | 4 | 5; ts: number; progress: string }>();
  for (const task of params.activeTasks ?? []) {
    const entry = normalizeActiveTaskEntry(
      task,
      selectedServerId,
      lookupSub,
      lookupMain,
      brainByServerAndSession,
      resolveServerName,
      includeKey,
    );
    if (!entry) continue;
    if (entry.priority === 1) blockedTasks.push(entry);
    else if (entry.priority === 2) reworkTasks.push(entry);
    else if (entry.priority === 3) auditingTasks.push(entry);
    else if (entry.priority === 5) queuedTasks.push(entry);
    else workingTasks.push(entry);

    const brainSession = task.brainSession?.trim() || '';
    if (brainSession && entry.priority < 5) {
      const progress = formatLiveActivityTaskProgress(task, entry.item.stage ?? LIVE_ACTIVITY_STAGE_WORKING);
      if (progress) {
        const taskServerId = cleanLiveActivityItemId(task.serverId) ?? cleanLiveActivityItemId(selectedServerId) ?? '';
        const brainKey = buildServerScopedKey(taskServerId, brainSession);
        const taskTs = normalizeLiveActivityEpochMs(task.updatedAt)
          ?? normalizeLiveActivityEpochMs(task.startedAt)
          ?? normalizeLiveActivityEpochMs(task.createdAt)
          ?? 0;
        const existing = linkedTaskByBrainKey.get(brainKey);
        if (
          !existing
          || entry.priority < existing.priority
          || (entry.priority === existing.priority && taskTs > existing.ts)
        ) {
          linkedTaskByBrainKey.set(brainKey, { priority: entry.priority, ts: taskTs, progress });
        }
      }
    }
  }
  const hasTaskEnrichment =
    blockedTasks.length + reworkTasks.length + auditingTasks.length + workingTasks.length + queuedTasks.length > 0;

  const fullItems: LiveActivityItem[] = [];
  const seen = new Set<string>();
  const uniqueTaskEntries: LiveActivityItem[] = [];
  const pushTaskBucket = (bucket: ReadonlyArray<NormalizedTaskEntry>) => {
    for (const entry of bucket) {
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      fullItems.push(entry.item);
      uniqueTaskEntries.push(entry.item);
    }
  };

  pushTaskBucket(blockedTasks);

  let waitingSessionCount = 0;
  let firstQuestionDetail: string | undefined;
  let firstQuestionTarget: { serverId?: string; sessionName: string } | undefined;
  let firstPermissionDetail: string | undefined;
  let firstPermissionTarget: { serverId?: string; sessionName: string } | undefined;
  for (const q of params.pendingQuestions) {
    if (!q.sessionName) continue;
    const scopedServerId = cleanLiveActivityItemId(q.serverId) ?? cleanLiveActivityItemId(selectedServerId);
    if (!includeSubSessions && isKnownOrPrefixedSub(q.sessionName, scopedServerId)) continue;
    // Internal task-pair / auto-created / clone sub-session prompts MUST NOT count toward waitingCount or urgentPrompt,
    // even when the user enables sub-session Live Activity display (includeSubSessions=true).
    if (isSuppressedAutoSubSession(q.sessionName, scopedServerId, q.suppressedAuto)) continue;
    const dedupKey = scopedServerId ? buildServerScopedKey(scopedServerId, q.sessionName) : q.sessionName;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    waitingSessionCount += 1;
    const main = lookupMain(q.sessionName, scopedServerId);
    const strictQuestionDetail = cleanStrictLiveActivityDetail(q.questions?.[0]?.question)
      ?? cleanStrictLiveActivityDetail(q.questions?.[0]?.header);
    const legacyQuestionDetail = cleanLiveActivityItemDetail(q.questions?.[0]?.question)
      ?? cleanLiveActivityItemDetail(q.questions?.[0]?.header);
    if (main) {
      const label = main.label?.trim() || main.project?.trim() || main.name;
      const linkedTask = linkedTaskByBrainKey.get(buildServerScopedKey(scopedServerId ?? '', main.name));
      const mainStartedAt = normalizeLiveActivityEpochMs(main.startedAt);
      const effectiveRawDetail = strictQuestionDetail ?? main.detail;
      const effectiveDetailKind = strictQuestionDetail ? undefined : main.detailKind;
      const mainDetail = formatLiveActivityMainDetail(
        effectiveRawDetail,
        effectiveDetailKind,
        linkedTask?.progress,
        options?.locale,
      );
      const questionPromptDetail = formatLiveActivityMainDetail(
        effectiveRawDetail,
        effectiveDetailKind,
        undefined,
        options?.locale,
      );
      if (!firstQuestionDetail && questionPromptDetail) {
        firstQuestionDetail = questionPromptDetail;
        firstQuestionTarget = {
          ...(scopedServerId ? { serverId: scopedServerId } : {}),
          sessionName: q.sessionName,
        };
      }
      const serverName = resolveServerName(q.serverName ?? main.serverName, scopedServerId);
      fullItems.push(
        toLiveActivityItem(label, main.agentType, 'waiting', {
          ...(includeKey ? { key: cleanLiveActivityItemId(`question:${scopedServerId ?? ''}:${q.sessionName}`) } : {}),
          ...(hasTaskEnrichment || includeKey
            ? { stage: LIVE_ACTIVITY_STAGE_WAITING, isAbnormal: true }
            : {}),
          ...(mainStartedAt !== undefined ? { startedAt: mainStartedAt } : {}),
          ...(mainDetail ? { detail: mainDetail } : {}),
          ...(scopedServerId ? { serverId: scopedServerId } : {}),
          ...(serverName ? { serverName } : {}),
          sessionName: cleanLiveActivityItemId(q.sessionName),
        }),
      );
      continue;
    }
    if (!firstQuestionDetail && legacyQuestionDetail) {
      firstQuestionDetail = legacyQuestionDetail;
      firstQuestionTarget = {
        ...(scopedServerId ? { serverId: scopedServerId } : {}),
        sessionName: q.sessionName,
      };
    }
    const sub = lookupSub(q.sessionName, scopedServerId);
    const serverName = resolveServerName(q.serverName ?? sub?.serverName, scopedServerId);
    const questionEnrichment = {
      ...(includeKey ? { key: cleanLiveActivityItemId(`question:${scopedServerId ?? ''}:${q.sessionName}`) } : {}),
      ...(hasTaskEnrichment || includeKey
        ? {
            stage: LIVE_ACTIVITY_STAGE_WAITING,
            detail: legacyQuestionDetail,
            isAbnormal: true,
          }
        : {}),
      ...(scopedServerId ? { serverId: scopedServerId } : {}),
      ...(serverName ? { serverName } : {}),
      sessionName: cleanLiveActivityItemId(q.sessionName),
    };
    if (sub) {
      const label = sub.label?.trim() || sub.sessionName;
      fullItems.push(toLiveActivityItem(label, sub.type, 'waiting', questionEnrichment));
      continue;
    }
    const fallbackLabel = q.questions?.[0]?.header?.trim() || q.sessionName;
    fullItems.push(toLiveActivityItem(fallbackLabel, undefined, 'waiting', questionEnrichment));
  }

  for (const session of params.visibleMainSessions) {
    if (session.state !== 'permission' || !session.name) continue;
    const scopedServerId = cleanLiveActivityItemId(session.serverId) ?? cleanLiveActivityItemId(selectedServerId);
    const dedupKey = scopedServerId ? buildServerScopedKey(scopedServerId, session.name) : session.name;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    waitingSessionCount += 1;
    const label = session.label?.trim() || session.project?.trim() || session.name;
    const linkedTask = linkedTaskByBrainKey.get(buildServerScopedKey(scopedServerId ?? '', session.name));
    const detail = formatLiveActivityMainDetail(session.detail, session.detailKind, linkedTask?.progress, options?.locale);
    const permissionPromptDetail = formatLiveActivityMainDetail(session.detail, session.detailKind, undefined, options?.locale);
    if (!firstPermissionDetail && permissionPromptDetail) {
      firstPermissionDetail = permissionPromptDetail;
      firstPermissionTarget = {
        ...(scopedServerId ? { serverId: scopedServerId } : {}),
        sessionName: session.name,
      };
    }
    const startedAt = normalizeLiveActivityEpochMs(session.startedAt);
    const serverName = resolveServerName(session.serverName, scopedServerId);
    fullItems.push(
      toLiveActivityItem(label, session.agentType, 'waiting', {
        ...(includeKey ? { key: cleanLiveActivityItemId(`question:${scopedServerId ?? ''}:${session.name}`) } : {}),
        stage: LIVE_ACTIVITY_STAGE_WAITING,
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(detail ? { detail } : {}),
        isAbnormal: true,
        ...(scopedServerId ? { serverId: scopedServerId } : {}),
        ...(serverName ? { serverName } : {}),
        sessionName: cleanLiveActivityItemId(session.name),
      }),
    );
  }

  if (includeSubSessions) {
    for (const sub of params.subSessions) {
      if (sub.state !== 'permission' || !sub.sessionName) continue;
      const scopedServerId = cleanLiveActivityItemId(sub.serverId) ?? cleanLiveActivityItemId(selectedServerId);
      if (
        isSuppressedAutoSubSession(
          sub.sessionName,
          scopedServerId,
          sub.suppressedAuto === true
            || sub.pairCreatedMetadata?.autoCreated === true
            || sub.executionCloneMetadata != null,
        )
      ) {
        continue;
      }
      const dedupKey = scopedServerId ? buildServerScopedKey(scopedServerId, sub.sessionName) : sub.sessionName;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      waitingSessionCount += 1;
      const label = sub.label?.trim() || sub.sessionName;
      const serverName = resolveServerName(sub.serverName, scopedServerId);
      fullItems.push(
        toLiveActivityItem(label, sub.type, 'waiting', {
          ...(includeKey ? { key: cleanLiveActivityItemId(`question:${scopedServerId ?? ''}:${sub.sessionName}`) } : {}),
          stage: LIVE_ACTIVITY_STAGE_WAITING,
          isAbnormal: true,
          ...(scopedServerId ? { serverId: scopedServerId } : {}),
          ...(serverName ? { serverName } : {}),
          sessionName: cleanLiveActivityItemId(sub.sessionName),
        }),
      );
    }
  }

  pushTaskBucket(reworkTasks);
  pushTaskBucket(auditingTasks);
  pushTaskBucket(workingTasks);

  let nonWaitingRunningSessionCount = 0;
  for (const session of params.runningMain) {
    if (!session.name || session.state === 'permission') continue;
    const scopedServerId = cleanLiveActivityItemId(session.serverId) ?? cleanLiveActivityItemId(selectedServerId);
    const dedupKey = scopedServerId ? buildServerScopedKey(scopedServerId, session.name) : session.name;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    nonWaitingRunningSessionCount += 1;
    const label = session.label?.trim() || session.project?.trim() || session.name;
    const linkedTask = linkedTaskByBrainKey.get(buildServerScopedKey(scopedServerId ?? '', session.name));
    const detail = formatLiveActivityMainDetail(session.detail, session.detailKind, linkedTask?.progress, options?.locale);
    const startedAt = normalizeLiveActivityEpochMs(session.startedAt);
    const serverName = resolveServerName(session.serverName, scopedServerId);
    fullItems.push(
      toLiveActivityItem(label, session.agentType, 'running', {
        ...(includeKey ? { key: cleanLiveActivityItemId(`session:${scopedServerId ?? ''}:${session.name}`) } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(detail ? { detail } : {}),
        ...(scopedServerId ? { serverId: scopedServerId } : {}),
        ...(serverName ? { serverName } : {}),
        sessionName: cleanLiveActivityItemId(session.name),
      }),
    );
  }

  if (includeSubSessions) {
    for (const sub of params.runningSubs) {
      if (!sub.sessionName || sub.state === 'permission') continue;
      const scopedServerId = cleanLiveActivityItemId(sub.serverId) ?? cleanLiveActivityItemId(selectedServerId);
      const dedupKey = scopedServerId ? buildServerScopedKey(scopedServerId, sub.sessionName) : sub.sessionName;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      nonWaitingRunningSessionCount += 1;
      const label = sub.label?.trim() || sub.sessionName;
      const serverName = resolveServerName(sub.serverName, scopedServerId);
      fullItems.push(
        toLiveActivityItem(label, sub.type, 'running', {
          ...(includeKey ? { key: cleanLiveActivityItemId(`sub:${scopedServerId ?? ''}:${sub.sessionName}`) } : {}),
          ...(scopedServerId ? { serverId: scopedServerId } : {}),
          ...(serverName ? { serverName } : {}),
          sessionName: cleanLiveActivityItemId(sub.sessionName),
        }),
      );
    }
  }

  pushTaskBucket(queuedTasks);

  const runningTaskCount = uniqueTaskEntries.filter((item) => item.state === 'running').length;
  const waitingTaskCount = uniqueTaskEntries.filter(
    (item) => item.state === 'waiting' && item.stage !== LIVE_ACTIVITY_STAGE_QUEUED,
  ).length;
  const nonTerminalTaskCount = uniqueTaskEntries.length;
  const runningCount = Math.max(nonWaitingRunningSessionCount, runningTaskCount);
  const waitingCount = waitingTaskCount + waitingSessionCount;
  const totalCount = Math.max(
    runningCount + waitingCount,
    params.visibleMainSessions.length + (includeSubSessions ? params.subSessions.length : 0),
    nonTerminalTaskCount,
  );

  let oldestActiveStartedAt: number | undefined;
  for (const item of fullItems) {
    if (item.stage === LIVE_ACTIVITY_STAGE_QUEUED) continue;
    if (typeof item.startedAt === 'number' && Number.isFinite(item.startedAt) && item.startedAt > 0) {
      if (oldestActiveStartedAt === undefined || item.startedAt < oldestActiveStartedAt) {
        oldestActiveStartedAt = item.startedAt;
      }
    }
  }
  const attentionItem = fullItems.find(
    (item) => (item.state === 'waiting' && item.stage !== LIVE_ACTIVITY_STAGE_QUEUED) || item.isAbnormal,
  );
  const attentionDetail =
    attentionItem?.detail
    ?? fullItems.find(
      (item) => ((item.state === 'waiting' && item.stage !== LIVE_ACTIVITY_STAGE_QUEUED) || item.isAbnormal) && Boolean(item.detail),
    )?.detail
    ?? firstQuestionDetail;
  const urgentPrompt = firstQuestionDetail ?? firstPermissionDetail;
  const urgentPromptTarget = firstQuestionDetail && firstQuestionTarget
    ? { ...firstQuestionTarget, kind: 'question' as const }
    : (firstPermissionDetail && firstPermissionTarget
        ? { ...firstPermissionTarget, kind: 'permission' as const }
        : undefined);

  return {
    activeItems: fullItems.slice(0, MAX_LIVE_ACTIVITY_ACTIVE_ITEMS),
    allItemsCount: fullItems.length,
    runningTaskCount,
    waitingTaskCount,
    nonTerminalTaskCount,
    waitingSessionCount,
    runningCount,
    waitingCount,
    totalCount,
    ...(oldestActiveStartedAt !== undefined ? { oldestActiveStartedAt } : {}),
    ...(attentionItem ? { attentionItem } : {}),
    ...(attentionDetail ? { attentionDetail } : {}),
    ...(urgentPrompt ? { urgentPrompt } : {}),
    ...(urgentPromptTarget ? { urgentPromptTarget } : {}),
  };
}

/**
 * Finds the first active Live Activity item eligible for `activeLabel` fallback.
 * Skips paused/queued (`stage === 'queued'`) tasks so their titles never masquerade as running labels.
 */
export function findFirstNonQueuedLiveActivityItem(
  items: ReadonlyArray<LiveActivityItem>,
): LiveActivityItem | undefined {
  return items.find((item) => item.stage !== LIVE_ACTIVITY_STAGE_QUEUED && Boolean(item.label.trim()));
}

export interface LiveActivitySwitchTrackerSnapshot {
  serverId: string | null;
  runningCount: number;
  waitingCount: number;
  activeItems: ReadonlyArray<Pick<LiveActivityItem, 'serverId' | 'taskId' | 'stage'>>;
}

export interface LiveActivityCompletionPreferenceParams {
  prev: LiveActivitySwitchTrackerSnapshot | null | undefined;
  next: LiveActivitySwitchTrackerSnapshot;
  allowedNotificationTypes: readonly string[];
  pushEventType?: PushNotificationType | string | null;
}

/**
 * Merge active/permission cross-server Brain sessions from `globalBrains` into
 * the selected server's `selectedMainSessions`, deduplicating by `(serverId, name)`
 * and preserving the selected server's local live state without duplication.
 */
export function mergeCrossServerActiveBrains<T extends LiveActivityActiveMainSessionLike>(params: {
  selectedServerId?: string | null;
  selectedMainSessions: ReadonlyArray<T>;
  globalBrains?: ReadonlyArray<LiveActivityActiveBrainLike>;
  getBrainDetail?: (serverId: string, sessionName: string) => string | undefined;
  isIncognitoSession?: (serverId: string, sessionName: string) => boolean;
}): Array<T | LiveActivityActiveMainSessionLike> {
  const sid = params.selectedServerId?.trim() || '';
  const merged: Array<T | LiveActivityActiveMainSessionLike> = [];
  const mainByServerAndName = new Map<string, T | LiveActivityActiveMainSessionLike>();

  for (const session of params.selectedMainSessions) {
    const name = session.name?.trim() || '';
    if (!name) continue;
    const scopedServerId = session.serverId?.trim() || sid;
    if (scopedServerId && params.isIncognitoSession?.(scopedServerId, name)) continue;
    const normalized = scopedServerId && !session.serverId
      ? { ...session, serverId: scopedServerId }
      : session;
    if (scopedServerId) {
      mainByServerAndName.set(buildServerScopedKey(scopedServerId, name), normalized);
    }
    merged.push(normalized);
  }

  for (const brain of params.globalBrains ?? []) {
    const brainServerId = brain.serverId?.trim() || '';
    const brainSessionName = brain.sessionName?.trim() || '';
    if (!brainServerId || !brainSessionName) continue;
    if (sid && brainServerId === sid) continue;
    if (params.isIncognitoSession?.(brainServerId, brainSessionName)) continue;
    const dedupKey = buildServerScopedKey(brainServerId, brainSessionName);
    if (mainByServerAndName.has(dedupKey)) continue;

    const state = brain.state?.trim().toLowerCase() || '';
    if (!isWorkingSessionState(state) && state !== 'permission') continue;

    const serverName = cleanLiveActivityServerName(brain.serverName);
    const rawDetail = params.getBrainDetail?.(brainServerId, brainSessionName);
    const detail = typeof rawDetail === 'string' && rawDetail.trim() ? rawDetail : undefined;
    const entry: LiveActivityActiveMainSessionLike = {
      serverId: brainServerId,
      ...(serverName ? { serverName } : {}),
      name: brainSessionName,
      label: brain.label,
      project: brain.projectName,
      agentType: brain.agentType,
      state,
      ...(detail ? { detail, detailKind: 'reply' as const } : {}),
    };
    mainByServerAndName.set(dedupKey, entry);
    merged.push(entry);
  }

  return merged;
}

/**
 * Return `true` only when switching away from a previously active server caused
 * active items belonging to that prior server to drop to zero on the new server
 * (never on same-server real completions or initial startup).
 */
export function shouldSuppressLiveActivityCompletionAlert(
  prev: LiveActivitySwitchTrackerSnapshot | null | undefined,
  next: LiveActivitySwitchTrackerSnapshot,
): boolean {
  if (!prev) return false;
  const prevServerId = prev.serverId?.trim() || null;
  const nextServerId = next.serverId?.trim() || null;
  if (!prevServerId || prevServerId === nextServerId) return false;

  const nextIsIdle =
    next.runningCount <= 0
    && next.waitingCount <= 0
    && next.activeItems.every((item) => item.stage === LIVE_ACTIVITY_STAGE_QUEUED);
  if (!nextIsIdle) return false;

  const prevHasActive = prev.runningCount > 0 || prev.waitingCount > 0 || prev.activeItems.length > 0;
  if (!prevHasActive) return false;

  if (prev.activeItems.length > 0) {
    return prev.activeItems.some((item) => (item.serverId?.trim() || prevServerId) === prevServerId);
  }
  return true;
}

/**
 * Determine whether a Live Activity `.completed` alert banner/sound should be suppressed
 * based on server-switch context and the user's push notification preferences.
 * Never suppresses waiting/blocked/permission/remote_desktop alerts.
 */
export function shouldSuppressLiveActivityCompletionForPreferences(
  params: LiveActivityCompletionPreferenceParams,
): boolean {
  const { prev, next, allowedNotificationTypes, pushEventType } = params;
  if (shouldSuppressLiveActivityCompletionAlert(prev, next)) {
    return true;
  }
  const allowSessionIdle = allowedNotificationTypes.includes(PUSH_NOTIFICATION_TYPE_TASK_COMPLETE);
  const allowTaskPairDone = allowedNotificationTypes.includes(PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE);
  if (!allowSessionIdle && !allowTaskPairDone) {
    return true;
  }
  if (!allowSessionIdle && allowTaskPairDone) {
    if (pushEventType === PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE) {
      return false;
    }
    if (pushEventType === PUSH_NOTIFICATION_TYPE_TASK_COMPLETE) {
      return true;
    }
    const hasActiveTaskPair = (prev?.activeItems ?? []).some(
      (item) =>
        item.stage !== LIVE_ACTIVITY_STAGE_QUEUED
        && typeof item.taskId === 'string'
        && item.taskId.trim().length > 0,
    );
    return !hasActiveTaskPair;
  }
  return false;
}

/**
 * Derive up to 8 live active items prioritizing:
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
    servers?: ReadonlyArray<{ id: string; name?: string | null }>;
    serverNamesById?: ReadonlyMap<string, string> | Readonly<Record<string, string | null | undefined>>;
  },
  options?: { includeKey?: boolean; includeSubSessions?: boolean; locale?: string },
): LiveActivityItem[] {
  return buildLiveActivityProjection(params, options).activeItems;
}
