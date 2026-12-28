import { formatLabel } from './format-label.js';
import { getApiKey } from './api.js';
import { pushDurableEventToWatch, syncSnapshotToWatch } from './watch-bridge.js';
import * as watchBridge from './watch-bridge.js';
import type { TimelineEvent } from '../../src/shared/timeline/types.js';
import { CODEBUDDY_PROVIDER_IDS } from '@shared/codebuddy.js';
import { DOUBAO_CLI_PROVIDER_ID } from '@shared/doubao-cli.js';
import { HERMES_AGENT_PROVIDER_ID } from '@shared/hermes-agent.js';
import { TRAE_CLI_PROVIDER_ID } from '@shared/trae-cli.js';
import { AGY_SDK_PROVIDER_ID } from '@shared/agy-agent.js';
import { SYNCED_PREF_STORAGE_PREFIX } from '@shared/synced-preference.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE } from '@shared/agent-types.js';
import { isRunningTimelineEvent, isSdkSubagentTimelineEvent } from './timeline-running.js';
import {
  createTransportQueueReducerState,
  reduceTransportQueueEvent,
  selectFailedQueueEntries,
  selectLiveQueueEntries,
  selectSessionHasLiveQueue,
  type TransportQueueReducerState,
} from '../../shared/transport-queue-reducer.js';
import type {
  QueueEvent,
  QueueProjectionEntry,
  QueueSnapshot,
} from '../../shared/transport-queue-types.js';
import {
  containsLegacyLiveQueueEvidence,
  isTransportQueueEventType,
  isValidTransportQueueWireEvent,
} from '../../shared/transport-queue-wire.js';
import {
  isAuthoritativeCleanIdlePayload,
  isCancelIdlePayload,
  isOlderActivityGeneration,
  isUserCancelStoppingPayload,
  isWorkingSessionState,
  normalizeActivityGeneration,
  type ActivityGenerationLike,
} from '../../shared/session-activity-types.js';
import {
  cleanStrictLiveActivityDetail,
  type LiveActivityDetailKind,
} from '@shared/live-activity.js';
import { isIncognitoSession } from '@shared/session-incognito-types.js';
import {
  cleanGlobalTaskCardSummary,
  type GlobalTaskBrainTextEvent,
  type GlobalTaskSummaryRow,
} from '@shared/global-task-mode.js';
import { brainKey } from './global-task-mode-store.js';
import {
  buildTaskSummaryFingerprint,
  getCachedNativeProTaskSummary,
  isNativeProTaskSummarySupported,
  summarizeTaskSummaryViaNativePro,
  type NativeProTaskSummaryArgs,
  type NativeProTaskSummaryCallOptions,
  type NativeProTaskSummaryResult,
} from './pro-extension.js';

export type WatchSnapshotStatus = 'fresh' | 'stale' | 'switching';
export type WatchSessionState = 'working' | 'idle' | 'error' | 'stopped';

export interface LiveActivityMainSessionHint {
  detail?: string;
  detailKind?: LiveActivityDetailKind;
  startedAt?: number;
  updatedAt?: number;
}

export interface WatchServerRow {
  id: string;
  name: string;
  baseUrl: string;
  isPinned?: boolean;
}

export interface WatchQueueEntry {
  clientMessageId: string;
  text: string;
  status: string;
  commandId?: string;
}

export interface WatchQueueReceipt {
  commandId: string;
  status: string;
  reason?: string;
}

export interface WatchSessionRow {
  serverId: string;
  sessionName: string;
  title: string;
  state: WatchSessionState;
  agentBadge: string;
  isSubSession: boolean;
  parentTitle?: string;
  parentSessionName?: string;
  activeModel?: string | null;
  requestedModel?: string | null;
  isPinned?: boolean;
  previewText?: string;
  previewUpdatedAt?: number;
  isAiSummary?: boolean;
  aiSummarySourceUpdatedAt?: number;
  queueEpoch?: string;
  queueAuthorityId?: string;
  transportPendingMessageVersion?: number;
  transportPendingMessageEntries?: WatchQueueEntry[];
  failedMessageEntries?: WatchQueueEntry[];
  transportQueueReceipts?: WatchQueueReceipt[];
  commandReceipts?: WatchQueueReceipt[];
}

export interface WatchGlobalTaskChecklist {
  total: number;
  implemented: number;
  audited: number;
}

export interface WatchGlobalTaskRow {
  taskId: string;
  serverId: string;
  serverName?: string;
  serverOnline?: boolean;
  title: string;
  status: string;
  round?: number;
  projectName?: string;
  brainSession?: string;
  brainLabel?: string;
  flags?: string[];
  checklist?: WatchGlobalTaskChecklist;
  liveSummary?: string;
  isAiSummary?: boolean;
  aiSummarySourceUpdatedAt?: number;
  updatedAt?: number;
  isTerminal?: boolean;
  needsAttention?: boolean;
}

export interface WatchSessionSummaryEntry {
  text: string;
  isAi?: boolean;
  updatedAt?: number;
}

export interface WatchApplicationContext {
  v: 1;
  snapshotStatus: WatchSnapshotStatus;
  generatedAt: number;
  currentServerId: string | null;
  servers: WatchServerRow[];
  sessions: WatchSessionRow[];
  tasks?: WatchGlobalTaskRow[];
  aiSummaryEnabled?: boolean;
  apiKey: string | null;
}

export type WatchDurableEvent =
  | { type: 'session.idle'; session: string; serverId?: string | null; title?: string; message?: string; agentType?: string; label?: string; parentLabel?: string }
  | { type: 'session.notification'; session: string; serverId?: string | null; title: string; message: string; agentType?: string; label?: string; parentLabel?: string }
  | { type: 'ask.question'; session: string; serverId?: string | null; title: string; message: string; agentType?: string; label?: string; parentLabel?: string }
  | { type: 'session.error'; project: string; message: string };

export interface WatchProjectionStoreDeps {
  debounceMs?: number;
  now?: () => number;
  syncSnapshot?: (context: WatchApplicationContext) => Promise<void> | void;
  pushDurableEvent?: (event: WatchDurableEvent) => Promise<void> | void;
  isTaskSummarySupported?: () => boolean;
  isWatchPaired?: () => boolean;
  getCachedTaskSummary?: (args: NativeProTaskSummaryArgs) => string | null;
  summarizeTaskSummary?: (
    args: NativeProTaskSummaryArgs,
    options?: NativeProTaskSummaryCallOptions,
  ) => Promise<NativeProTaskSummaryResult>;
}

export interface WatchSessionInput {
  name: string;
  project: string;
  role: string;
  agentType?: string;
  sessionType?: string;
  state: string;
  incognito?: boolean;
  label?: string | null;
  parentSession?: string | null;
  activeModel?: string | null;
  requestedModel?: string | null;
  queueEpoch?: string | null;
  queueAuthorityId?: string | null;
  transportPendingMessageVersion?: number | null;
  pendingMessageEntries?: unknown;
  transportPendingMessageEntries?: unknown;
  failedMessageEntries?: unknown;
  transportPendingSettledMessageIds?: string[] | null;
  activityGeneration?: ActivityGenerationLike;
}

export interface WatchSubSessionInput {
  sessionName: string;
  sessionType: string;
  state?: string;
  label?: string | null;
  parentSession?: string | null;
  activeModel?: string | null;
  requestedModel?: string | null;
  queueEpoch?: string | null;
  queueAuthorityId?: string | null;
  transportPendingMessageVersion?: number | null;
  pendingMessageEntries?: unknown;
  transportPendingMessageEntries?: unknown;
  failedMessageEntries?: unknown;
  transportPendingSettledMessageIds?: string[] | null;
  activityGeneration?: ActivityGenerationLike;
}

type WatchSessionLike = {
  label?: string | null;
  project?: string;
  role?: string;
  sessionName?: string;
};

const DEFAULT_DEBOUNCE_MS = 1000;
const SNAPSHOT_RETRY_MS = 5_000;
const WATCH_SNAPSHOT_AUTO_INCLUDE_MAIN_LIMIT = 5;
const PREVIEW_MIN_LENGTH = 10;
const PREVIEW_MAX_LENGTH = 120;
const PREVIEW_SCAN_CHAR_LIMIT = 4_096;
const WATCH_TASK_LIMIT = 20;
const WATCH_AI_ENRICH_MAX_ITEMS = 10;
const WATCH_AI_SOURCE_MAX_CHARS = 2_000;
const WATCH_SUMMARY_COOLDOWN_MS = 120_000;
const WATCH_AI_ENRICH_COALESCE_MS = 800;
const WATCH_AI_COOLDOWN_MAX_ENTRIES = 128;
const WATCH_TASK_SUMMARY_MAX_CHARS = 280;
const SESSION_SUMMARY_FALLBACK_MAX_CHARS = 160;
const NOISE_PREFIXES = [
  'let me',
  'let’s',
  "let's",
  'i’ll',
  "i'll",
  'i am',
  "i'm",
  'i will',
  'sure',
  'okay',
  'ok',
  'alright',
  'here is',
  'here’s',
  'here’s what',
  'here’s the',
  'i can',
  'i’ll check',
  'checking',
];

const BADGE_MAP: Record<string, string> = {
  'claude-code': 'cc',
  'claude-code-sdk': 'cc',
  [CLAUDE_CODE_CLI_SDK_AGENT_TYPE]: 'cc',
  'codex': 'cx',
  'codex-sdk': 'cx',
  'copilot-sdk': 'co',
  'cursor-headless': 'cu',
  'opencode-sdk': 'oc',
  'opencode': 'oc',
  'openclaw': 'oc',
  'qwen': 'qw',
  'grok-sdk': 'gr',
  'kimi-sdk': 'km',
  [HERMES_AGENT_PROVIDER_ID]: 'he',
  [AGY_SDK_PROVIDER_ID]: 'ag',
  'deepseek-harness': 'ds',
  pi: 'pi',
  [CODEBUDDY_PROVIDER_IDS.CHINA]: 'cb',
  [CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]: 'cb',
  [TRAE_CLI_PROVIDER_ID]: 'tr',
  [DOUBAO_CLI_PROVIDER_ID]: 'db',
  'shell': 'sh',
  'script': 'sc',
};

const STATE_PRIORITY: Record<WatchSessionState, number> = {
  working: 0,
  idle: 1,
  error: 2,
  stopped: 3,
};

function normalizeState(state: string): WatchSessionState {
  const lower = state.toLowerCase();
  if (lower === 'working' || lower === 'running' || lower === 'queued' || lower === 'busy') return 'working';
  // `started` is a neutral lifecycle notification (session/runtime launched),
  // not a terminal stop and not turn activity. Mapping it to `stopped` makes
  // watch/list projections flap while the main UI still has historical
  // timeline content; keep it idle until a real running/queued event arrives.
  if (lower === 'idle' || lower === 'waiting' || lower === 'started') return 'idle';
  if (lower === 'error' || lower === 'failed') return 'error';
  return 'stopped';
}

function readToolActivityKey(payload: Record<string, unknown> | null | undefined): string | null {
  if (!payload) return null;
  for (const key of ['toolCallId', 'toolUseId', 'callId', 'id']) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim()) return `${key}:${value.trim()}`;
  }
  return null;
}

function badgeForType(agentType?: string | null): string {
  if (!agentType) return '??';
  const badge = BADGE_MAP[agentType];
  if (badge) return badge;
  const compact = agentType.replace(/[^a-z0-9]/gi, '').slice(0, 2).toLowerCase();
  return compact || '??';
}

function deriveTitle(session: WatchSessionLike): string {
  if (session.label) return formatLabel(session.label);
  if (session.role === 'brain') return session.project ?? session.sessionName ?? 'session';
  if (session.role) {
    const workerMatch = session.role.match(/^w(\d+)$/i);
    if (workerMatch) return `W${workerMatch[1]}`;
  }
  if (session.sessionName) {
    const short = session.sessionName.replace(/^deck_sub_/, '');
    return short || session.sessionName;
  }
  return session.project ?? 'session';
}

function isSubSessionName(name: string, parentSession?: string | null): boolean {
  return Boolean(parentSession) || name.startsWith('deck_sub_');
}

function normalizePreviewText(text: string): string {
  let out = '';
  let pendingSpace = false;
  let sawText = false;
  const scanLength = Math.min(text.length, PREVIEW_SCAN_CHAR_LIMIT);
  for (let i = 0; i < scanLength; i += 1) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      if (sawText) pendingSpace = true;
      continue;
    }
    if (pendingSpace && out.length > 0) {
      out += ' ';
      pendingSpace = false;
    }
    out += ch;
    sawText = true;
    if (out.length >= PREVIEW_MAX_LENGTH + 40) break;
  }
  return out.trim();
}

function extractPreviewText(text: string): string | null {
  const trimmed = normalizePreviewText(text);
  if (trimmed.length < PREVIEW_MIN_LENGTH) return null;
  const lower = trimmed.toLowerCase();
  if (NOISE_PREFIXES.some((prefix) => lower.startsWith(prefix))) return null;
  return trimmed.length > PREVIEW_MAX_LENGTH ? trimmed.slice(0, PREVIEW_MAX_LENGTH) : trimmed;
}

function cloneServerRows(servers: WatchServerRow[]): WatchServerRow[] {
  return servers.map((server) => ({ ...server }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readQueueVersion(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function toQueueProjectionEntries(value: unknown, status: QueueProjectionEntry['status']): QueueProjectionEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry, index) => {
    if (!isRecord(entry)) return [];
    const clientMessageId = typeof entry.clientMessageId === 'string' ? entry.clientMessageId.trim() : '';
    const text = typeof entry.text === 'string' ? entry.text : '';
    if (!clientMessageId || !text) return [];
    return [{
      clientMessageId,
      text,
      status,
      placement: entry.placement === 'front' ? 'front' : 'normal',
      ordinal: typeof entry.ordinal === 'number' && Number.isFinite(entry.ordinal) ? entry.ordinal : index,
      createdAt: typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) ? entry.createdAt : 0,
      updatedAt: typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
      ...(typeof entry.commandId === 'string' && entry.commandId.trim() ? { commandId: entry.commandId.trim() } : {}),
    } satisfies QueueProjectionEntry];
  });
}

function readSettledMessageIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    .map((id) => id.trim()))].sort();
}

function queueEventFromRecord(sessionName: string, value: Record<string, unknown>, source: string): QueueEvent | null {
  const queueEpoch = typeof value.queueEpoch === 'string' ? value.queueEpoch : '';
  const queueAuthorityId = typeof value.queueAuthorityId === 'string' ? value.queueAuthorityId : '';
  const pendingMessageVersion = readQueueVersion(value.transportPendingMessageVersion ?? value.pendingMessageVersion);
  if (!queueEpoch || !queueAuthorityId || pendingMessageVersion === undefined) return null;
  const pendingEntriesValue = Object.prototype.hasOwnProperty.call(value, 'pendingMessageEntries')
    ? value.pendingMessageEntries
    : value.transportPendingMessageEntries;
  const snapshot: QueueSnapshot = {
    type: 'transport.queue.snapshot',
    sessionName,
    queueEpoch,
    queueAuthorityId,
    pendingMessageVersion,
    pendingMessageEntries: toQueueProjectionEntries(pendingEntriesValue, 'queued'),
    failedMessageEntries: toQueueProjectionEntries(value.failedMessageEntries, 'failed'),
    source,
    ...(typeof value.resetReason === 'string' ? { resetReason: value.resetReason as QueueSnapshot['resetReason'] } : {}),
    ...(typeof value.dropReason === 'string' ? { dropReason: value.dropReason as QueueSnapshot['dropReason'] } : {}),
    ...(typeof value.activityGeneration === 'string' || typeof value.activityGeneration === 'number'
      ? { activityGeneration: value.activityGeneration }
      : {}),
  };
  return isValidTransportQueueWireEvent(snapshot) ? snapshot : null;
}

function queueEventFromTimelineEvent(event: TimelineEvent): QueueEvent | null {
  if (!isRecord(event.payload)) return null;
  if (isTransportQueueEventType(event.type)) {
    const candidate = {
      ...event.payload,
      type: event.type,
      sessionName: typeof event.payload.sessionName === 'string' ? event.payload.sessionName : event.sessionId,
    };
    return isValidTransportQueueWireEvent(candidate) ? candidate : null;
  }
  if (event.type !== 'session.state') return null;
  return queueEventFromRecord(event.sessionId, event.payload, 'watch-session-state');
}

function watchEntriesFromQueue(entries: QueueProjectionEntry[]): WatchQueueEntry[] {
  return entries.map((entry) => ({
    clientMessageId: entry.clientMessageId,
    text: entry.text,
    status: entry.status,
    ...(entry.commandId ? { commandId: entry.commandId } : {}),
  }));
}

function watchReceiptsFromQueue(state: TransportQueueReducerState): WatchQueueReceipt[] | undefined {
  const receipts = Object.values(state.receipts)
    .map((receipt) => ({
      commandId: receipt.commandId,
      status: receipt.status,
      ...(receipt.reason ? { reason: receipt.reason } : {}),
    }))
    .sort((a, b) => a.commandId.localeCompare(b.commandId));
  return receipts.length > 0 ? receipts : undefined;
}

function hasQueueFields(row: WatchSessionRow): boolean {
  return 'queueEpoch' in row
    || 'queueAuthorityId' in row
    || 'transportPendingMessageVersion' in row
    || 'transportPendingMessageEntries' in row
    || 'failedMessageEntries' in row
    || 'transportQueueReceipts' in row
    || 'commandReceipts' in row;
}

function sameOptionalProp<T>(a: T, b: T, key: keyof T): boolean {
  const va = a[key];
  const vb = b[key];
  if (va !== vb) return false;
  return va !== undefined || (key in (a as object)) === (key in (b as object));
}

function sameWatchQueueEntries(
  a?: readonly WatchQueueEntry[],
  b?: readonly WatchQueueEntry[],
  hasA?: boolean,
  hasB?: boolean,
): boolean {
  if (a === b) return a !== undefined || hasA === hasB;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ea = a[i]!;
    const eb = b[i]!;
    if (
      ea.clientMessageId !== eb.clientMessageId
      || ea.text !== eb.text
      || ea.status !== eb.status
      || ea.commandId !== eb.commandId
      || (ea.commandId === undefined && ('commandId' in ea) !== ('commandId' in eb))
    ) {
      return false;
    }
  }
  return true;
}

function sameWatchQueueReceipts(
  a?: readonly WatchQueueReceipt[],
  b?: readonly WatchQueueReceipt[],
  hasA?: boolean,
  hasB?: boolean,
): boolean {
  if (a === b) return a !== undefined || hasA === hasB;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ra = a[i]!;
    const rb = b[i]!;
    if (
      ra.commandId !== rb.commandId
      || ra.status !== rb.status
      || ra.reason !== rb.reason
      || (ra.reason === undefined && ('reason' in ra) !== ('reason' in rb))
    ) {
      return false;
    }
  }
  return true;
}

export function sameWatchSessionRow(a: WatchSessionRow, b: WatchSessionRow): boolean {
  if (a === b) return true;
  if (
    a.serverId !== b.serverId
    || a.sessionName !== b.sessionName
    || a.title !== b.title
    || a.state !== b.state
    || a.agentBadge !== b.agentBadge
    || a.isSubSession !== b.isSubSession
    || !sameOptionalProp(a, b, 'parentTitle')
    || !sameOptionalProp(a, b, 'parentSessionName')
    || !sameOptionalProp(a, b, 'activeModel')
    || !sameOptionalProp(a, b, 'requestedModel')
    || !sameOptionalProp(a, b, 'isPinned')
    || !sameOptionalProp(a, b, 'previewText')
    || !sameOptionalProp(a, b, 'previewUpdatedAt')
    || !sameOptionalProp(a, b, 'isAiSummary')
    || !sameOptionalProp(a, b, 'aiSummarySourceUpdatedAt')
    || !sameOptionalProp(a, b, 'queueEpoch')
    || !sameOptionalProp(a, b, 'queueAuthorityId')
    || !sameOptionalProp(a, b, 'transportPendingMessageVersion')
  ) {
    return false;
  }
  return sameWatchQueueEntries(
    a.transportPendingMessageEntries,
    b.transportPendingMessageEntries,
    'transportPendingMessageEntries' in a,
    'transportPendingMessageEntries' in b,
  )
    && sameWatchQueueEntries(
      a.failedMessageEntries,
      b.failedMessageEntries,
      'failedMessageEntries' in a,
      'failedMessageEntries' in b,
    )
    && sameWatchQueueReceipts(
      a.transportQueueReceipts,
      b.transportQueueReceipts,
      'transportQueueReceipts' in a,
      'transportQueueReceipts' in b,
    )
    && sameWatchQueueReceipts(
      a.commandReceipts,
      b.commandReceipts,
      'commandReceipts' in a,
      'commandReceipts' in b,
    );
}

function withoutQueueFields(row: WatchSessionRow): WatchSessionRow {
  const next = { ...row };
  delete next.queueEpoch;
  delete next.queueAuthorityId;
  delete next.transportPendingMessageVersion;
  delete next.transportPendingMessageEntries;
  delete next.failedMessageEntries;
  delete next.transportQueueReceipts;
  delete next.commandReceipts;
  return next;
}

function mixWatchHash(hash: number, value: string): number {
  let h = hash;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h;
}

function hashWatchValue(h1: number, h2: number, value: unknown, depth: number): [number, number] {
  if (value === null) return [Math.imul(h1 ^ 0x41, 16777619), h2];
  const t = typeof value;
  if (t === 'undefined') return [Math.imul(h1 ^ 0x42, 16777619), h2];
  if (t === 'boolean') return [Math.imul(h1 ^ (value ? 0x43 : 0x44), 16777619), h2];
  if (t === 'number') {
    const s = String(value);
    return [mixWatchHash(h1 ^ 0x45, s), mixWatchHash(h2, s)];
  }
  if (t === 'string') {
    const s = value as string;
    return [mixWatchHash(h1 ^ s.length, s), mixWatchHash(h2 ^ Math.imul(s.length, 2654435761), s)];
  }
  if (t !== 'object' || depth >= 6) return [h1, h2];
  let a = h1;
  let b = h2;
  if (Array.isArray(value)) {
    a = Math.imul(a ^ value.length ^ 0x51, 16777619);
    for (let i = 0; i < value.length; i += 1) {
      [a, b] = hashWatchValue(a, b, value[i], depth + 1);
      a = Math.imul(a ^ i, 16777619);
    }
    return [a, b];
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  a = Math.imul(a ^ keys.length ^ 0x52, 16777619);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    const v = rec[k];
    if (v === undefined) continue;
    a = mixWatchHash(a, k);
    b = mixWatchHash(b ^ 0x7a, k);
    [a, b] = hashWatchValue(a, b, v, depth + 1);
  }
  return [a, b];
}

function computeWatchProjectionSignature(snapshot: WatchApplicationContext): string {
  const [h1, h2] = hashWatchValue(2166136261, 2246822507, {
    v: snapshot.v,
    snapshotStatus: snapshot.snapshotStatus,
    currentServerId: snapshot.currentServerId,
    servers: snapshot.servers,
    sessions: snapshot.sessions,
    ...(snapshot.tasks ? { tasks: snapshot.tasks } : {}),
    aiSummaryEnabled: snapshot.aiSummaryEnabled,
    apiKey: snapshot.apiKey,
  }, 0);
  return `${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function buildComparableSnapshot(snapshot: WatchApplicationContext): string {
  return JSON.stringify({
    v: snapshot.v,
    snapshotStatus: snapshot.snapshotStatus,
    currentServerId: snapshot.currentServerId,
    servers: snapshot.servers,
    sessions: snapshot.sessions,
    ...(snapshot.tasks ? { tasks: snapshot.tasks } : {}),
    aiSummaryEnabled: snapshot.aiSummaryEnabled,
    apiKey: snapshot.apiKey,
  });
}

function clampSingleLineSummary(rawText: string, maxChars: number): string {
  const cleaned = cleanGlobalTaskCardSummary(rawText);
  const base = (cleaned || rawText).replace(/\s+/g, ' ').trim();
  if (!base) return '';
  if (base.length <= maxChars) return base;
  return `${base.slice(0, maxChars - 1).trimEnd()}…`;
}

function taskWatchSortRank(task: GlobalTaskSummaryRow): number {
  if (task.needsAttention) return 0;
  switch (task.status) {
    case 'working':
    case 'in_audit':
    case 'awaiting_audit':
    case 'rework':
      return 1;
    case 'passed':
      return 2;
    case 'queued':
    case 'paused':
      return 3;
    default:
      return 4;
  }
}

const BASE_COLLATOR: Intl.Collator | null =
  typeof Intl !== 'undefined' && typeof Intl.Collator === 'function'
    ? new Intl.Collator(undefined, { sensitivity: 'base' })
    : null;

function compareTextBase(a: string, b: string): number {
  if (BASE_COLLATOR) return BASE_COLLATOR.compare(a, b);
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  return al < bl ? -1 : al > bl ? 1 : 0;
}

function shallowEqualRecord(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  for (const key of leftKeys) {
    if (!(key in right) || left[key] !== right[key]) return false;
  }
  return true;
}

function sameServerRows(a: readonly WatchServerRow[], b: readonly WatchServerRow[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!shallowEqualRecord(a[i], b[i])) return false;
  }
  return true;
}

function sameSessionMaps(a: ReadonlyMap<string, WatchSessionRow>, b: ReadonlyMap<string, WatchSessionRow>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, rowA] of a) {
    const rowB = b.get(key);
    if (!rowB || !sameWatchSessionRow(rowA, rowB)) return false;
  }
  return true;
}

function sameParentMaps(a: ReadonlyMap<string, string | null>, b: ReadonlyMap<string, string | null>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, valA] of a) {
    if (!b.has(key) || b.get(key) !== valA) return false;
  }
  return true;
}

export class WatchProjectionStore {
  private readonly debounceMs: number;
  private readonly now: () => number;
  private readonly syncSnapshotFn: (context: WatchApplicationContext) => Promise<void> | void;
  private readonly hasCustomSyncSnapshot: boolean;
  private readonly pushDurableEventFn: (event: WatchDurableEvent) => Promise<void> | void;
  private readonly isTaskSummarySupportedFn: () => boolean;
  private readonly isWatchPairedFn: () => boolean;
  private readonly coalesceAiEnrichment: boolean;
  private readonly getCachedTaskSummaryFn: (args: NativeProTaskSummaryArgs) => string | null;
  private readonly summarizeTaskSummaryFn: (
    args: NativeProTaskSummaryArgs,
    options?: NativeProTaskSummaryCallOptions,
  ) => Promise<NativeProTaskSummaryResult>;
  private aiEnrichTimer: ReturnType<typeof setTimeout> | null = null;
  private aiEnrichAbortController: AbortController | null = null;
  private disposed = false;
  private unsubscribeWatchAvailability: (() => void) | null = null;
  private visibilityListener: (() => void) | null = null;

  private snapshotStatus: WatchSnapshotStatus = 'stale';
  private generatedAt = 0;
  private currentServerId: string | null = null;
  private currentServerScopeKey: string | null = null;
  private proUnlocked = false;
  private proUnlockEpoch = 0;
  private locale = 'en';
  private servers: WatchServerRow[] = [];
  private prefListCache = new Map<string, { raw: string | null; list: string[]; set: Set<string>; index: Map<string, number> }>();
  private lastSyncedPrefSignature: string | null = null;
  private globalTasks: GlobalTaskSummaryRow[] = [];
  private latestBrainTexts: Record<string, GlobalTaskBrainTextEvent> = {};
  private sessionsByName = new Map<string, WatchSessionRow>();
  private parentSessionByName = new Map<string, string | null>();
  private assistantTextBySession = new Map<string, { text: string; ts: number }>();
  private openToolCountBySession = new Map<string, number>();
  private openToolKeysBySession = new Map<string, Set<string>>();
  private pendingUserCancelStopBySession = new Set<string>();
  private activityGenerationBySession = new Map<string, string>();
  private previewBySession = new Map<string, {
    previewText: string;
    rawSourceText: string;
    previewUpdatedAt: number;
    sourceUpdatedAt: number;
    fromFinalTimelineEvent?: boolean;
  }>();
  private baseStateBySession = new Map<string, WatchSessionState>();
  private queueStateBySession = new Map<string, TransportQueueReducerState>();
  private queueWorkingBySession = new Set<string>();
  private commandReceiptsBySession = new Map<string, Map<string, WatchQueueReceipt>>();
  private incognitoSessions = new Set<string>();
  private liveActivityStartedAtBySession = new Map<string, number>();
  private liveActivityDetailBySession = new Map<string, { detail: string; detailKind: 'user_prompt' | 'reply'; updatedAt: number }>();
  private liveActivityStreamingDetailBySession = new Map<string, { detail: string; updatedAt: number }>();
  private liveActivityLastStreamingNotifyAtBySession = new Map<string, number>();
  private liveActivityLastTerminalTsBySession = new Map<string, number>();
  private liveActivityHintListeners = new Set<() => void>();
  private sessionPreviewListeners = new Set<() => void>();
  private cachedSessionSummaryMap: ReadonlyMap<string, WatchSessionSummaryEntry> = new Map();
  private lastSessionSummaryFingerprint = '';
  private aiSummaryInFlight = new Set<string>();
  private aiSummaryCooldownAt = new Map<string, number>();
  private apiKeyOverride: string | null | undefined = undefined;

  private lastComparableSnapshot = '';
  private lastExportedSignature = '';
  private lastExportedTasksSignature = '';
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private dirtyVersion = 0;
  private flushInFlight = false;

  constructor(deps: WatchProjectionStoreDeps = {}) {
    this.debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.now = deps.now ?? Date.now;
    this.syncSnapshotFn = deps.syncSnapshot ?? syncSnapshotToWatch;
    this.hasCustomSyncSnapshot = Boolean(deps.syncSnapshot);
    this.pushDurableEventFn = deps.pushDurableEvent ?? pushDurableEventToWatch;
    this.isTaskSummarySupportedFn = deps.isTaskSummarySupported ?? isNativeProTaskSummarySupported;
    this.isWatchPairedFn = deps.isWatchPaired
      ?? (deps.summarizeTaskSummary
        ? () => true
        : () => (watchBridge as { isWatchCompanionAvailable?: () => boolean }).isWatchCompanionAvailable?.() ?? false);
    this.coalesceAiEnrichment = !deps.summarizeTaskSummary && !deps.isWatchPaired;
    this.getCachedTaskSummaryFn = deps.getCachedTaskSummary ?? getCachedNativeProTaskSummary;
    this.summarizeTaskSummaryFn = deps.summarizeTaskSummary ?? summarizeTaskSummaryViaNativePro;
    const sub = (watchBridge as { subscribeWatchCompanionAvailability?: (cb: (available: boolean) => void) => () => void }).subscribeWatchCompanionAvailability;
    if (!deps.isWatchPaired && typeof sub === 'function') {
      this.unsubscribeWatchAvailability = sub((available) => {
        if (this.disposed) return;
        if (available) {
          this.enqueueAiSummaryEnrichment();
          if (this.dirty) this.maybePush(true);
        } else {
          this.abortAiSummaryEnrichment();
        }
      });
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      this.visibilityListener = () => {
        if (this.disposed) return;
        if (document.visibilityState === 'hidden') {
          this.abortAiSummaryEnrichment();
        } else {
          this.enqueueAiSummaryEnrichment();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityListener);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortAiSummaryEnrichment();
    this.unsubscribeWatchAvailability?.();
    this.unsubscribeWatchAvailability = null;
    if (this.visibilityListener && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
    }
    this.visibilityListener = null;
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  subscribeLiveActivityHints(listener: () => void): () => void {
    this.liveActivityHintListeners.add(listener);
    return () => {
      this.liveActivityHintListeners.delete(listener);
    };
  }

  subscribeSessionSummaries(listener: () => void): () => void {
    this.sessionPreviewListeners.add(listener);
    return () => {
      this.sessionPreviewListeners.delete(listener);
    };
  }

  getSessionSummaries(): ReadonlyMap<string, WatchSessionSummaryEntry> {
    return this.cachedSessionSummaryMap;
  }

  setProUnlocked(unlocked: boolean, locale?: string): void {
    const cleanLocale = typeof locale === 'string' && locale.trim() ? locale.trim() : this.locale;
    const changed = this.proUnlocked !== unlocked || this.locale !== cleanLocale;
    this.proUnlocked = unlocked;
    this.locale = cleanLocale;
    if (!changed) return;
    this.proUnlockEpoch += 1;
    if (!unlocked) {
      this.aiSummaryCooldownAt.clear();
      this.abortAiSummaryEnrichment();
    } else {
      this.abortQueuedWaitersOnEpochChange();
    }
    this.refreshSessionSummariesAndNotify();
    this.enqueueAiSummaryEnrichment();
    this.maybePush();
  }

  setLocale(locale: string): void {
    const cleanLocale = typeof locale === 'string' && locale.trim() ? locale.trim() : this.locale;
    if (cleanLocale === this.locale) return;
    this.proUnlockEpoch += 1;
    this.locale = cleanLocale;
    this.abortQueuedWaitersOnEpochChange();
    this.refreshSessionSummariesAndNotify();
    this.enqueueAiSummaryEnrichment();
    this.maybePush();
  }

  setGlobalTasks(
    tasks: ReadonlyArray<GlobalTaskSummaryRow>,
    latestBrainTexts?: Readonly<Record<string, GlobalTaskBrainTextEvent>>,
  ): void {
    this.globalTasks = [...tasks];
    if (latestBrainTexts) {
      this.latestBrainTexts = { ...latestBrainTexts };
    }
    this.enqueueAiSummaryEnrichment();
    // Gate dirty/serialization by a lightweight hash of the exported Watch task rows
    // so non-exported global_tasks churn never schedules or serializes the full snapshot.
    const nextTasks = this.buildWatchTasks();
    const [th1, th2] = hashWatchValue(2166136261, 2246822507, nextTasks, 0);
    const nextTasksSig = `${nextTasks.length}:${(th1 >>> 0).toString(36)}:${(th2 >>> 0).toString(36)}`;
    if (nextTasksSig === this.lastExportedTasksSignature) return;
    this.lastExportedTasksSignature = nextTasksSig;
    this.maybePush();
  }

  private resolveLiveActivityMainDetailEntry(
    sessionName: string,
  ): { detail: string; detailKind: LiveActivityDetailKind; updatedAt: number } | undefined {
    const completed = this.liveActivityDetailBySession.get(sessionName);
    const stream = this.liveActivityStreamingDetailBySession.get(sessionName);
    if (stream && (!completed || stream.updatedAt >= completed.updatedAt)) {
      return { detail: stream.detail, detailKind: 'reply', updatedAt: stream.updatedAt };
    }
    if (completed) {
      return { detail: completed.detail, detailKind: completed.detailKind, updatedAt: completed.updatedAt };
    }
    return undefined;
  }

  getLiveActivityMainSessionHint(
    sessionName: string,
    expectedServerId?: string,
  ): LiveActivityMainSessionHint | undefined {
    if (!sessionName || this.incognitoSessions.has(sessionName)) return undefined;
    if (expectedServerId && this.currentServerId && this.currentServerId !== expectedServerId) {
      return undefined;
    }
    const entry = this.resolveLiveActivityMainDetailEntry(sessionName);
    const startedAt = this.liveActivityStartedAtBySession.get(sessionName);
    if (!entry && startedAt === undefined) return undefined;
    return {
      ...(entry ? { detail: entry.detail, detailKind: entry.detailKind, updatedAt: entry.updatedAt } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
    };
  }

  private notifyLiveActivityHints(): void {
    for (const listener of [...this.liveActivityHintListeners]) {
      listener();
    }
  }

  private isLiveActivityActiveState(state: string): boolean {
    const lower = state.trim().toLowerCase();
    return isWorkingSessionState(lower) || lower === 'working' || lower === 'permission' || lower === 'busy' || lower === 'queued';
  }

  private isLiveActivityTerminalState(state: string): boolean {
    const lower = state.trim().toLowerCase();
    return lower === 'idle' || lower === 'stopped' || lower === 'error' || lower === 'failed';
  }

  private syncLiveActivityStartedAt(sessionName: string, rawState: string, nowTs = this.now()): boolean {
    if (this.incognitoSessions.has(sessionName)) {
      return this.clearLiveActivityHintsForSession(sessionName);
    }
    if (this.isLiveActivityActiveState(rawState)) {
      if (!this.liveActivityStartedAtBySession.has(sessionName)) {
        this.liveActivityStartedAtBySession.set(sessionName, nowTs);
        return true;
      }
      return false;
    }
    if (this.isLiveActivityTerminalState(rawState)) {
      const deletedStart = this.liveActivityStartedAtBySession.delete(sessionName);
      const deletedStream = this.liveActivityStreamingDetailBySession.delete(sessionName);
      this.liveActivityLastStreamingNotifyAtBySession.delete(sessionName);
      return deletedStart || deletedStream;
    }
    return false;
  }

  private clearLiveActivityHintsForSession(sessionName: string): boolean {
    const a = this.liveActivityStartedAtBySession.delete(sessionName);
    const b = this.liveActivityDetailBySession.delete(sessionName);
    const d = this.liveActivityStreamingDetailBySession.delete(sessionName);
    this.liveActivityLastStreamingNotifyAtBySession.delete(sessionName);
    return a || b || d;
  }

  getSnapshot(): WatchApplicationContext {
    const tasks = this.buildWatchTasks();
    return {
      v: 1,
      snapshotStatus: this.snapshotStatus,
      generatedAt: this.generatedAt,
      currentServerId: this.currentServerId,
      servers: cloneServerRows(this.servers),
      sessions: this.filterSnapshotSessions(this.buildSessions()),
      ...(tasks.length > 0 ? { tasks } : {}),
      aiSummaryEnabled: this.proUnlocked,
      apiKey: this.resolveApiKey(),
    };
  }

  setApiKey(apiKey: string | null): void {
    this.apiKeyOverride = apiKey;
    if (apiKey === null) {
      this.aiSummaryCooldownAt.clear();
    }
    this.maybePush();
  }

  private getCurrentPrefSignature(): string {
    const orderRaw = this.readCachedPrefEntry(`${SYNCED_PREF_STORAGE_PREFIX}tab_order`).raw;
    const pinnedRaw = this.readCachedPrefEntry(`${SYNCED_PREF_STORAGE_PREFIX}tab_pinned`).raw;
    return `${orderRaw === null ? 'N' : `S${orderRaw.length}:${orderRaw}`}|${pinnedRaw === null ? 'N' : `S${pinnedRaw.length}:${pinnedRaw}`}`;
  }

  setServers(servers: WatchServerRow[]): void {
    const dedup = new Map<string, WatchServerRow>();
    for (const server of servers) {
      dedup.set(server.id, { ...server });
    }
    const nextServers = [...dedup.values()];
    const prefSignature = this.getCurrentPrefSignature();
    if (sameServerRows(this.servers, nextServers) && this.lastSyncedPrefSignature === prefSignature) return;
    this.servers = nextServers;
    this.lastSyncedPrefSignature = prefSignature;
    this.maybePush();
  }

  private buildServerScopeKey(
    serverId: string | null | undefined,
    scope?: { externalRelayOrigin?: string | null; accountUserId?: string | null },
  ): string | null {
    if (!serverId) return null;
    const rawRelay = typeof scope?.externalRelayOrigin === 'string' ? scope.externalRelayOrigin.trim().replace(/\/+$/, '') : '';
    let relay = 'primary';
    if (rawRelay) {
      try {
        relay = new URL(rawRelay).origin.toLowerCase();
      } catch {
        relay = rawRelay.toLowerCase();
      }
    }
    const acct = typeof scope?.accountUserId === 'string' ? scope.accountUserId.trim() : '';
    return `${relay}\0${acct}\0${serverId}`;
  }

  private matchesCurrentScope(
    serverId?: string | null,
    scope?: { externalRelayOrigin?: string | null; accountUserId?: string | null },
  ): boolean {
    if (!serverId && !scope) return true;
    const resolvedServerId = serverId ?? this.currentServerId;
    if (!resolvedServerId) return false;
    if (scope) {
      const incoming = this.buildServerScopeKey(resolvedServerId, scope);
      return this.currentServerScopeKey === incoming;
    }
    return this.currentServerId === resolvedServerId;
  }

  setCurrentServerId(
    serverId: string | null,
    scope?: { externalRelayOrigin?: string | null; accountUserId?: string | null },
  ): void {
    const nextScopeKey = scope ? this.buildServerScopeKey(serverId, scope) : (serverId ? this.currentServerScopeKey : null);
    if (this.currentServerId === serverId && (!scope || this.currentServerScopeKey === nextScopeKey)) return;
    const scopeChanged = Boolean(scope && this.currentServerScopeKey && this.currentServerScopeKey !== nextScopeKey);
    this.currentServerId = serverId;
    this.currentServerScopeKey = scope ? nextScopeKey : (serverId === null ? null : this.currentServerScopeKey);
    if (scopeChanged) {
      this.clearSessionProjectionMaps();
      this.lastSyncedPrefSignature = null;
      this.generatedAt = 0;
      this.notifyLiveActivityHints();
      this.refreshSessionSummariesAndNotify();
    }
    this.maybePush();
  }

  setSnapshotStatus(status: WatchSnapshotStatus): void {
    if (this.snapshotStatus === status && status !== 'switching') return;
    this.snapshotStatus = status;
    if (status === 'switching') {
      this.clearSessionProjectionMaps();
      this.lastSyncedPrefSignature = null;
      this.generatedAt = 0;
      this.notifyLiveActivityHints();
      this.refreshSessionSummariesAndNotify();
      this.maybePush(true);
      return;
    }
    this.maybePush();
  }

  /**
   * Atomically clears all user/account-scoped Watch projection state (sessions,
   * servers, globalTasks, brain texts, and pending AI extraction epoch) and pushes
   * a clean reset snapshot immediately without leaking prior account tasks.
   */
  resetAccountState(): void {
    this.apiKeyOverride = null;
    this.servers = [];
    this.currentServerId = null;
    this.currentServerScopeKey = null;
    this.globalTasks = [];
    this.latestBrainTexts = {};
    this.proUnlockEpoch += 1;
    this.aiSummaryCooldownAt.clear();
    this.abortAiSummaryEnrichment();
    this.clearSessionProjectionMaps();
    this.lastSyncedPrefSignature = null;
    this.lastExportedTasksSignature = '';
    this.prefListCache.clear();
    this.lastComparableSnapshot = '';
    this.lastExportedSignature = '';
    this.snapshotStatus = 'stale';
    this.generatedAt = 0;
    this.notifyLiveActivityHints();
    this.refreshSessionSummariesAndNotify();
    this.maybePush(true);
  }

  private clearSessionProjectionMaps(): void {
    this.sessionsByName.clear();
    this.parentSessionByName.clear();
    this.assistantTextBySession.clear();
    this.openToolCountBySession.clear();
    this.openToolKeysBySession.clear();
    this.pendingUserCancelStopBySession.clear();
    this.activityGenerationBySession.clear();
    this.previewBySession.clear();
    this.baseStateBySession.clear();
    this.queueStateBySession.clear();
    this.queueWorkingBySession.clear();
    this.commandReceiptsBySession.clear();
    this.incognitoSessions.clear();
    this.liveActivityStartedAtBySession.clear();
    this.liveActivityDetailBySession.clear();
    this.liveActivityStreamingDetailBySession.clear();
    this.liveActivityLastStreamingNotifyAtBySession.clear();
    this.liveActivityLastTerminalTsBySession.clear();
  }

  beginServerSwitch(
    serverId: string,
    scope?: { externalRelayOrigin?: string | null; accountUserId?: string | null },
  ): void {
    this.currentServerId = serverId;
    this.currentServerScopeKey = scope ? this.buildServerScopeKey(serverId, scope) : this.buildServerScopeKey(serverId);
    this.setSnapshotStatus('switching');
  }

  updateFromSessionList(
    server: WatchServerRow,
    sessions: WatchSessionInput[],
    scope?: { externalRelayOrigin?: string | null; accountUserId?: string | null },
  ): void {
    this.updateFromSessionListWithSubs(server, sessions, [], scope);
  }

  updateFromSessionListWithSubs(
    server: WatchServerRow,
    sessions: WatchSessionInput[],
    subs: WatchSubSessionInput[],
    scope?: { externalRelayOrigin?: string | null; accountUserId?: string | null },
  ): void {
    if (scope && this.currentServerScopeKey !== null && this.buildServerScopeKey(server.id, scope) !== this.currentServerScopeKey) {
      return;
    }
    const prevServers = this.servers;
    const prevServerId = this.currentServerId;
    const prevStatus = this.snapshotStatus;
    const prevSessions = this.sessionsByName;
    const prevParents = this.parentSessionByName;
    this.upsertServer(server);
    this.currentServerId = server.id;
    if (scope) this.currentServerScopeKey = this.buildServerScopeKey(server.id, scope);
    const serverChanged = prevServerId !== server.id || !sameServerRows(prevServers, this.servers);

    const nextSessions = new Map<string, WatchSessionRow>();
    const nextParents = new Map<string, string | null>();
    let hintsChanged = false;

    // Main sessions from session_list
    for (const raw of sessions) {
      if (isIncognitoSession(raw)) {
        this.incognitoSessions.add(raw.name);
        if (this.clearLiveActivityHintsForSession(raw.name)) hintsChanged = true;
        this.assistantTextBySession.delete(raw.name);
        this.previewBySession.delete(raw.name);
      } else {
        this.incognitoSessions.delete(raw.name);
      }
      this.applyQueueEventFromRecord(raw.name, raw as unknown as Record<string, unknown>, 'watch-session-list', false);
      const row = this.buildSessionRow(server.id, raw);
      nextParents.set(row.sessionName, raw.parentSession ?? null);
      const preview = this.previewBySession.get(row.sessionName);
      if (preview && row.previewText === undefined) {
        row.previewText = preview.previewText;
        row.previewUpdatedAt = preview.previewUpdatedAt;
      }
      nextSessions.set(row.sessionName, row);
      if (this.syncLiveActivityStartedAt(raw.name, raw.state)) hintsChanged = true;
    }

    // Sub-sessions from app state (daemon filters them from session_list)
    for (const sub of subs) {
      this.applyQueueEventFromRecord(sub.sessionName, sub as unknown as Record<string, unknown>, 'watch-subsession-list', false);
      const row = this.buildSubSessionRow(server.id, sub);
      nextParents.set(row.sessionName, sub.parentSession ?? null);
      const preview = this.previewBySession.get(row.sessionName);
      if (preview && row.previewText === undefined) {
        row.previewText = preview.previewText;
        row.previewUpdatedAt = preview.previewUpdatedAt;
      }
      nextSessions.set(row.sessionName, row);
    }

    this.sessionsByName = nextSessions;
    this.parentSessionByName = nextParents;
    this.resolveParentTitles();
    const prunedChanged = this.pruneCaches(nextSessions);
    if (prunedChanged) hintsChanged = true;
    this.snapshotStatus = 'fresh';
    if (hintsChanged) this.notifyLiveActivityHints();
    const prefSignature = this.getCurrentPrefSignature();
    const prefChanged = this.lastSyncedPrefSignature !== prefSignature;
    const sessionsUnchanged = !serverChanged
      && !prefChanged
      && prevStatus === 'fresh'
      && !hintsChanged
      && this.generatedAt !== 0
      && sameSessionMaps(prevSessions, this.sessionsByName)
      && sameParentMaps(prevParents, this.parentSessionByName);
    if (sessionsUnchanged) return;
    this.lastSyncedPrefSignature = prefSignature;
    this.refreshSessionSummariesAndNotify();
    this.enqueueAiSummaryEnrichment();
    this.maybePush(this.generatedAt === 0);
  }

  updateSessionState(
    sessionName: string,
    state: string,
    trackLiveActivity = true,
    timestamp = this.now(),
    serverId?: string | null,
    scope?: { externalRelayOrigin?: string | null; accountUserId?: string | null },
  ): boolean {
    if (!this.matchesCurrentScope(serverId, scope)) return false;
    if (trackLiveActivity && this.syncLiveActivityStartedAt(sessionName, state, timestamp)) {
      this.notifyLiveActivityHints();
    }
    const row = this.sessionsByName.get(sessionName);
    if (!row) return false;
    const baseState = normalizeState(state);
    this.baseStateBySession.set(sessionName, baseState);
    const nextState = this.effectiveStateForSession(sessionName, baseState);
    if (row.state === nextState) return false;
    this.sessionsByName.set(sessionName, { ...row, state: nextState });
    this.maybePush();
    return true;
  }

  addSubSession(session: WatchSubSessionInput, serverId = this.currentServerId): boolean {
    if (!serverId) return false;
    const row = this.buildSubSessionRow(serverId, session);
    const prev = this.sessionsByName.get(row.sessionName);
    this.sessionsByName.set(row.sessionName, prev ? { ...prev, ...row } : row);
    this.parentSessionByName.set(row.sessionName, session.parentSession ?? null);
    this.resolveParentTitles(row.sessionName);
    this.maybePush();
    return true;
  }

  /** Update ONLY the display title of an existing Watch sub-session row (preserves state/type/parent). */
  updateSubSessionLabel(sessionName: string, label: string | null): boolean {
    const prev = this.sessionsByName.get(sessionName);
    if (!prev) return false;
    const nextTitle = deriveTitle({ sessionName, label: label ?? undefined });
    if (prev.title === nextTitle) return false;
    this.sessionsByName.set(sessionName, { ...prev, title: nextTitle });
    this.maybePush();
    return true;
  }

  removeSubSession(sessionName: string): boolean {
    const removed = this.sessionsByName.delete(sessionName);
    if (!removed) return false;
    this.parentSessionByName.delete(sessionName);
    this.assistantTextBySession.delete(sessionName);
    this.openToolCountBySession.delete(sessionName);
    this.openToolKeysBySession.delete(sessionName);
    this.pendingUserCancelStopBySession.delete(sessionName);
    this.activityGenerationBySession.delete(sessionName);
    this.previewBySession.delete(sessionName);
    this.refreshSessionSummariesAndNotify();
    this.maybePush();
    return true;
  }

  trackAssistantText(sessionName: string, text: string, eventTimestamp?: number): boolean {
    const preview = extractPreviewText(text);
    if (!preview) {
      this.assistantTextBySession.delete(sessionName);
      return false;
    }
    const hasExplicitTs = eventTimestamp !== undefined;
    const effectiveTs = eventTimestamp ?? this.now();
    this.assistantTextBySession.set(sessionName, { text, ts: effectiveTs });

    const row = this.sessionsByName.get(sessionName);
    const existingPreview = this.previewBySession.get(sessionName);
    if (
      row
      && (
        preview !== existingPreview?.previewText
        || text !== existingPreview?.rawSourceText
        || effectiveTs > (existingPreview?.sourceUpdatedAt ?? -Infinity)
      )
    ) {
      this.previewBySession.set(sessionName, {
        previewText: preview,
        rawSourceText: text,
        previewUpdatedAt: effectiveTs,
        sourceUpdatedAt: effectiveTs,
        ...(hasExplicitTs ? { fromFinalTimelineEvent: true } : {}),
      });
      this.sessionsByName.set(sessionName, { ...row, previewText: preview, previewUpdatedAt: effectiveTs });
      this.refreshSessionSummariesAndNotify();
      this.enqueueAiSummaryEnrichment();
      this.maybePush();
    }
    return true;
  }

  onSessionIdle(
    sessionName: string,
    timestamp = this.now(),
    serverId?: string | null,
    scope?: { externalRelayOrigin?: string | null; accountUserId?: string | null },
  ): boolean {
    if (!this.matchesCurrentScope(serverId, scope)) return false;
    const prevTerminal = this.liveActivityLastTerminalTsBySession.get(sessionName);
    if (typeof timestamp === 'number' && Number.isFinite(timestamp) && (prevTerminal === undefined || timestamp > prevTerminal)) {
      this.liveActivityLastTerminalTsBySession.set(sessionName, timestamp);
    }
    this.openToolCountBySession.delete(sessionName);
    const hasOpenToolKey = (this.openToolKeysBySession.get(sessionName)?.size ?? 0) > 0;
    const clearedTransient = !hasOpenToolKey && this.syncLiveActivityStartedAt(sessionName, 'idle', timestamp);
    const cached = this.assistantTextBySession.get(sessionName);
    const derivedPreview = cached ? extractPreviewText(cached.text) : null;
    if (clearedTransient) this.notifyLiveActivityHints();

    const row = this.sessionsByName.get(sessionName);
    if (!row) return false;
    if ((this.openToolKeysBySession.get(sessionName)?.size ?? 0) > 0) {
      if (row.state !== 'working') {
        this.sessionsByName.set(sessionName, { ...row, state: 'working' });
        this.maybePush();
        return true;
      }
      return false;
    }

    const nextRow: WatchSessionRow = { ...row, state: 'idle' };

    if (derivedPreview && cached) {
      const existingPreview = this.previewBySession.get(sessionName);
      const sameSourceAlreadyCaptured =
        existingPreview !== undefined
        && existingPreview.previewText === derivedPreview
        && existingPreview.rawSourceText === cached.text;
      if (!(sameSourceAlreadyCaptured && existingPreview.fromFinalTimelineEvent)) {
        const sourceTs = sameSourceAlreadyCaptured ? existingPreview.sourceUpdatedAt : cached.ts;
        const preview = {
          previewText: derivedPreview,
          rawSourceText: cached.text,
          previewUpdatedAt: timestamp,
          sourceUpdatedAt: sourceTs,
          ...(existingPreview?.fromFinalTimelineEvent ? { fromFinalTimelineEvent: true } : {}),
        };
        this.previewBySession.set(sessionName, preview);
        nextRow.previewText = derivedPreview;
        nextRow.previewUpdatedAt = timestamp;
      }
    }

    this.sessionsByName.set(sessionName, nextRow);
    this.refreshSessionSummariesAndNotify();
    this.enqueueAiSummaryEnrichment();
    this.maybePush();
    return true;
  }

  handleTimelineEvent(
    event: TimelineEvent,
    serverId?: string | null,
    scope?: { externalRelayOrigin?: string | null; accountUserId?: string | null },
  ): boolean {
    if (!this.matchesCurrentScope(serverId, scope)) return false;
    let changed = false;
    let liveHintChanged = false;
    const isPrivateEvent = isIncognitoSession(event.payload);
    if (isPrivateEvent) {
      this.incognitoSessions.add(event.sessionId);
      if (this.clearLiveActivityHintsForSession(event.sessionId)) liveHintChanged = true;
      this.assistantTextBySession.delete(event.sessionId);
      this.previewBySession.delete(event.sessionId);
      this.refreshSessionSummariesAndNotify();
    }
    const isPrivate = isPrivateEvent || this.incognitoSessions.has(event.sessionId);
    const isAutomation = isRecord(event.payload) && event.payload.automation === true;
    const isStreaming = isRecord(event.payload) && event.payload.streaming === true;
    const allowLiveActivityStart = !isPrivate && !isAutomation;
    const eventTs = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : this.now();
    const lastTerminalTs = this.liveActivityLastTerminalTsBySession.get(event.sessionId);
    const beforeTerminalFence = lastTerminalTs !== undefined && eventTs < lastTerminalTs;
    const queueEvent = queueEventFromTimelineEvent(event);
    if (queueEvent) {
      changed = this.applyQueueEvent(queueEvent) || changed;
    } else if (isRecord(event.payload) && isTransportQueueEventType(event.type) && containsLegacyLiveQueueEvidence(event.payload)) {
      changed = false || changed;
    }
    if (event.type === 'command.ack') {
      changed = this.trackCommandReceipt(event) || changed;
    }
    if (event.type === 'user.message') {
      this.pendingUserCancelStopBySession.delete(event.sessionId);
      if (!isPrivate && !isAutomation && !isStreaming && !beforeTerminalFence) {
        const detail = cleanStrictLiveActivityDetail(event.payload?.text);
        if (detail) {
          const prev = this.liveActivityDetailBySession.get(event.sessionId);
          const prevStream = this.liveActivityStreamingDetailBySession.get(event.sessionId);
          const isStale =
            (prev && eventTs < prev.updatedAt)
            || (prevStream && eventTs < prevStream.updatedAt);
          if (!isStale) {
            if (
              !prev
              || prev.detail !== detail
              || prev.detailKind !== 'user_prompt'
              || eventTs > prev.updatedAt
              || prevStream !== undefined
            ) {
              liveHintChanged = true;
            }
            this.liveActivityDetailBySession.set(event.sessionId, {
              detail,
              detailKind: 'user_prompt',
              updatedAt: eventTs,
            });
            this.liveActivityStreamingDetailBySession.delete(event.sessionId);
            this.liveActivityLastStreamingNotifyAtBySession.delete(event.sessionId);
            if (!this.previewBySession.has(event.sessionId)) {
              this.refreshSessionSummariesAndNotify();
              this.enqueueAiSummaryEnrichment();
            }
          }
        }
      }
    }
    if (event.type === 'tool.call') {
      if (isSdkSubagentTimelineEvent(event)) {
        if (liveHintChanged) this.notifyLiveActivityHints();
        return changed;
      }
      const key = readToolActivityKey(event.payload);
      if (key) {
        const keys = this.openToolKeysBySession.get(event.sessionId) ?? new Set<string>();
        keys.add(key);
        this.openToolKeysBySession.set(event.sessionId, keys);
      } else {
        this.openToolCountBySession.set(event.sessionId, (this.openToolCountBySession.get(event.sessionId) ?? 0) + 1);
      }
    } else if (event.type === 'tool.result') {
      if (isSdkSubagentTimelineEvent(event)) {
        if (liveHintChanged) this.notifyLiveActivityHints();
        return changed;
      }
      const key = readToolActivityKey(event.payload);
      if (key) {
        const keys = this.openToolKeysBySession.get(event.sessionId);
        if (keys?.delete(key) && keys.size === 0) this.openToolKeysBySession.delete(event.sessionId);
      } else {
        const next = Math.max(0, (this.openToolCountBySession.get(event.sessionId) ?? 0) - 1);
        if (next === 0) this.openToolCountBySession.delete(event.sessionId);
        else this.openToolCountBySession.set(event.sessionId, next);
      }
    } else if (event.type === 'session.state') {
      const eventGeneration = normalizeActivityGeneration(event.payload?.activityGeneration as ActivityGenerationLike);
      const state = String(event.payload?.state ?? '');
      if (state !== 'idle' && eventGeneration) this.activityGenerationBySession.set(event.sessionId, eventGeneration);
      if (state === 'idle') {
        const expectedGeneration = this.activityGenerationBySession.get(event.sessionId);
        const userCancelIdle = this.pendingUserCancelStopBySession.delete(event.sessionId)
          || isCancelIdlePayload(event.payload);
        if (isAuthoritativeCleanIdlePayload(event.payload, expectedGeneration)
          || isAuthoritativeCleanIdlePayload(event.payload)
          || userCancelIdle) {
          this.openToolCountBySession.delete(event.sessionId);
          this.openToolKeysBySession.delete(event.sessionId);
          if (eventGeneration) this.activityGenerationBySession.set(event.sessionId, eventGeneration);
        } else {
          this.openToolCountBySession.delete(event.sessionId);
        }
      } else if (isUserCancelStoppingPayload(event.payload)) {
        this.pendingUserCancelStopBySession.add(event.sessionId);
      } else if (isWorkingSessionState(state)) {
        this.pendingUserCancelStopBySession.delete(event.sessionId);
      }
      if (state) {
        if (this.isLiveActivityTerminalState(state) && (lastTerminalTs === undefined || eventTs > lastTerminalTs)) {
          this.liveActivityLastTerminalTsBySession.set(event.sessionId, eventTs);
        }
        const shouldTrackLiveState =
          !isPrivate
          && !(isAutomation && this.isLiveActivityActiveState(state))
          && !(this.isLiveActivityActiveState(state) && beforeTerminalFence);
        if (shouldTrackLiveState && this.syncLiveActivityStartedAt(event.sessionId, state, eventTs)) {
          liveHintChanged = true;
        }
        changed = this.updateSessionState(event.sessionId, state, false, eventTs) || changed;
      }
    }
    if (isRunningTimelineEvent(event)) {
      if (allowLiveActivityStart && !beforeTerminalFence && this.syncLiveActivityStartedAt(event.sessionId, 'working', eventTs)) {
        liveHintChanged = true;
      }
      changed = this.updateSessionState(event.sessionId, 'working', false, eventTs) || changed;
    }
    if (event.type !== 'assistant.text') {
      if (liveHintChanged) this.notifyLiveActivityHints();
      return changed;
    }
    const text = typeof event.payload.text === 'string' ? event.payload.text : '';
    if (isStreaming) {
      if (!isPrivate && text) this.assistantTextBySession.set(event.sessionId, { text, ts: eventTs });
      if (!isPrivate && !isAutomation && !beforeTerminalFence) {
        const row = this.sessionsByName.get(event.sessionId);
        const isActive = this.liveActivityStartedAtBySession.has(event.sessionId)
          || (row ? this.isLiveActivityActiveState(row.state) : false);
        const cleaned = cleanStrictLiveActivityDetail(text);
        if (isActive && cleaned && cleaned.length >= 12) {
          const prevCompleted = this.liveActivityDetailBySession.get(event.sessionId);
          const prevStream = this.liveActivityStreamingDetailBySession.get(event.sessionId);
          const isStale =
            (prevCompleted && (eventTs < prevCompleted.updatedAt || (prevCompleted.detailKind === 'reply' && eventTs <= prevCompleted.updatedAt)))
            || (prevStream && eventTs < prevStream.updatedAt);
          const duplicateStream = Boolean(prevStream && prevStream.detail === cleaned && eventTs <= prevStream.updatedAt);
          if (!isStale && !duplicateStream) {
            const prevEntry = this.resolveLiveActivityMainDetailEntry(event.sessionId);
            const isTransition = !prevEntry || prevEntry.detailKind !== 'reply';
            this.liveActivityStreamingDetailBySession.set(event.sessionId, { detail: cleaned, updatedAt: eventTs });
            const nowMs = this.now();
            const lastNotifyAt = this.liveActivityLastStreamingNotifyAtBySession.get(event.sessionId) ?? 0;
            if (isTransition || nowMs - lastNotifyAt >= 800) {
              this.liveActivityLastStreamingNotifyAtBySession.set(event.sessionId, nowMs);
              liveHintChanged = true;
            }
          }
        }
      }
      if (liveHintChanged) this.notifyLiveActivityHints();
      return changed;
    }
    if (!isPrivate && !isAutomation && !beforeTerminalFence) {
      const cleaned = cleanStrictLiveActivityDetail(text);
      if (cleaned) {
        const prev = this.liveActivityDetailBySession.get(event.sessionId);
        const prevStream = this.liveActivityStreamingDetailBySession.get(event.sessionId);
        const isStale =
          (prev && eventTs < prev.updatedAt)
          || (prevStream && eventTs < prevStream.updatedAt);
        if (!isStale) {
          if (
            !prev
            || prev.detail !== cleaned
            || prev.detailKind !== 'reply'
            || eventTs > prev.updatedAt
            || prevStream !== undefined
          ) {
            liveHintChanged = true;
          }
          this.liveActivityDetailBySession.set(event.sessionId, {
            detail: cleaned,
            detailKind: 'reply',
            updatedAt: eventTs,
          });
          this.liveActivityStreamingDetailBySession.delete(event.sessionId);
          this.liveActivityLastStreamingNotifyAtBySession.delete(event.sessionId);
        }
      }
    }
    if (liveHintChanged) this.notifyLiveActivityHints();
    return isPrivate ? changed : (this.trackAssistantText(event.sessionId, text, eventTs) || changed);
  }

  async pushDurableEvent(event: WatchDurableEvent): Promise<void> {
    await this.pushDurableEventFn(event);
  }

  maybePush(immediate = false): void {
    this.dirty = true;
    this.dirtyVersion += 1;
    // Skip scheduling/serializing the full ~175 KB WatchApplicationContext when
    // no Watch companion is paired (session summaries & Live Activity hints still
    // run independently). Keep `dirty = true` so pairing later flushes immediately.
    if (!this.hasCustomSyncSnapshot && !this.isWatchPairedFn()) {
      this.clearPushTimer();
      return;
    }
    if (immediate) {
      this.clearPushTimer();
      void this.flushDirtySnapshot();
      return;
    }
    this.schedulePushTimer(true);
  }

  private clearPushTimer(): void {
    if (!this.pushTimer) return;
    clearTimeout(this.pushTimer);
    this.pushTimer = null;
  }

  private clearRetryTimer(): void {
    if (!this.retryTimer) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private schedulePushTimer(reset = false): void {
    if (this.flushInFlight) return;
    if (this.pushTimer) {
      if (!reset) return;
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      void this.flushDirtySnapshot();
    }, this.debounceMs);
  }

  private scheduleRetryTimer(): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flushDirtySnapshot();
    }, SNAPSHOT_RETRY_MS);
  }

  private async flushDirtySnapshot(): Promise<void> {
    if (!this.dirty) return;
    if (!this.hasCustomSyncSnapshot && !this.isWatchPairedFn()) return;
    if (this.flushInFlight) {
      this.schedulePushTimer();
      return;
    }
    this.flushInFlight = true;
    const flushVersion = this.dirtyVersion;
    const snapshot = this.getSnapshot();
    const signature = computeWatchProjectionSignature(snapshot);
    if (signature === this.lastExportedSignature && this.lastComparableSnapshot !== '') {
      if (this.dirtyVersion === flushVersion) this.dirty = false;
      this.flushInFlight = false;
      return;
    }
    const comparable = buildComparableSnapshot(snapshot);

    if (comparable === this.lastComparableSnapshot) {
      this.lastExportedSignature = signature;
      if (this.dirtyVersion === flushVersion) this.dirty = false;
      this.flushInFlight = false;
      return;
    }

    try {
      await this.flushSnapshot(comparable, snapshot, signature);
      if (this.dirtyVersion === flushVersion) this.dirty = false;
      this.clearRetryTimer();
    } catch {
      this.dirty = true;
      this.scheduleRetryTimer();
    } finally {
      this.flushInFlight = false;
      if (this.dirty && this.dirtyVersion !== flushVersion) this.schedulePushTimer();
    }
  }

  private async flushSnapshot(comparable: string, snapshot: WatchApplicationContext, signature?: string): Promise<void> {
    if (comparable === this.lastComparableSnapshot) return;
    const emittedAt = this.now();
    const payload: WatchApplicationContext = {
      ...snapshot,
      generatedAt: emittedAt,
      apiKey: this.resolveApiKey(),
    };
    await this.syncSnapshotFn(payload);
    this.generatedAt = emittedAt;
    this.lastComparableSnapshot = comparable;
    if (signature !== undefined) this.lastExportedSignature = signature;
  }

  private upsertServer(server: WatchServerRow): void {
    const next = new Map(this.servers.map((row) => [row.id, row] as const));
    const existing = next.get(server.id);
    const isPinned = server.isPinned !== undefined ? server.isPinned : existing?.isPinned;
    next.set(server.id, isPinned !== undefined ? { ...server, isPinned } : { ...server });
    this.servers = [...next.values()];
  }

  private buildSessionRow(serverId: string, raw: WatchSessionInput): WatchSessionRow {
    const baseState = normalizeState(raw.state);
    this.baseStateBySession.set(raw.name, baseState);
    const row: WatchSessionRow = {
      serverId,
      sessionName: raw.name,
      title: deriveTitle(raw),
      state: this.effectiveStateForSession(raw.name, baseState),
      agentBadge: badgeForType(raw.agentType ?? raw.sessionType),
      isSubSession: isSubSessionName(raw.name, raw.parentSession),
      activeModel: raw.activeModel,
      requestedModel: raw.requestedModel,
    };
    const preview = this.previewBySession.get(row.sessionName);
    if (preview) {
      row.previewText = preview.previewText;
      row.previewUpdatedAt = preview.previewUpdatedAt;
    }
    return this.withQueueProjection(row);
  }

  private buildSubSessionRow(serverId: string, session: WatchSubSessionInput): WatchSessionRow {
    const baseState = normalizeState(session.state ?? 'working');
    this.baseStateBySession.set(session.sessionName, baseState);
    const row: WatchSessionRow = {
      serverId,
      sessionName: session.sessionName,
      title: deriveTitle(session),
      state: this.effectiveStateForSession(session.sessionName, baseState),
      agentBadge: badgeForType(session.sessionType),
      isSubSession: true,
      activeModel: session.activeModel,
      requestedModel: session.requestedModel,
    };
    const preview = this.previewBySession.get(row.sessionName);
    if (preview) {
      row.previewText = preview.previewText;
      row.previewUpdatedAt = preview.previewUpdatedAt;
    }
    return this.withQueueProjection(row);
  }

  private readCachedPrefEntry(key: string): { raw: string | null; list: string[]; set: Set<string>; index: Map<string, number> } {
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(key);
    } catch {
      raw = null;
    }
    const cached = this.prefListCache.get(key);
    if (cached && cached.raw === raw) {
      return cached;
    }
    let list: string[] = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        const rawList = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { v?: unknown }).v)
            ? (parsed as { v: unknown[] }).v
            : [];
        list = rawList.filter((item): item is string => typeof item === 'string' && item.length > 0);
      } catch {
        list = [];
      }
    }
    const entry = {
      raw,
      list,
      set: new Set(list),
      index: new Map(list.map((name, idx) => [name, idx])),
    };
    this.prefListCache.set(key, entry);
    return entry;
  }

  private buildSessions(): WatchSessionRow[] {
    const orderIndex = this.readCachedPrefEntry(`${SYNCED_PREF_STORAGE_PREFIX}tab_order`).index;
    const pinnedSet = this.readCachedPrefEntry(`${SYNCED_PREF_STORAGE_PREFIX}tab_pinned`).set;

    return [...this.sessionsByName.values()]
      .map((row) => ({ ...row, isPinned: pinnedSet.has(row.sessionName) || undefined }))
      .sort((a, b) => {
        const pinDiff = (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0);
        if (pinDiff !== 0) return pinDiff;

        const aOrder = orderIndex.get(a.sessionName);
        const bOrder = orderIndex.get(b.sessionName);
        if (aOrder != null && bOrder != null) return aOrder - bOrder;
        if (aOrder != null) return -1;
        if (bOrder != null) return 1;

        const priorityDiff = STATE_PRIORITY[a.state] - STATE_PRIORITY[b.state];
        if (priorityDiff !== 0) return priorityDiff;
        const titleDiff = compareTextBase(a.title, b.title);
        if (titleDiff !== 0) return titleDiff;
        return compareTextBase(a.sessionName, b.sessionName);
      })
      .map((row) => this.withSessionAiSummary(row));
  }

  private resolveSessionSummaryArgs(row: WatchSessionRow, rawSource: string): NativeProTaskSummaryArgs {
    return {
      taskId: `watch-session:${row.serverId}:${row.sessionName}`,
      title: row.title,
      rawText: rawSource.slice(0, WATCH_AI_SOURCE_MAX_CHARS),
      status: row.state,
      locale: this.locale,
    };
  }

  private resolveTaskSummaryArgs(task: GlobalTaskSummaryRow, rawSummary: string): NativeProTaskSummaryArgs {
    return {
      taskId: task.taskId,
      title: task.title,
      rawText: rawSummary.slice(0, WATCH_AI_SOURCE_MAX_CHARS),
      status: task.status,
      round: task.round,
      locale: this.locale,
    };
  }

  private resolveRawTaskSummarySource(task: GlobalTaskSummaryRow): string {
    const brainText = task.brainSession
      ? this.latestBrainTexts[brainKey(task.serverId, task.brainSession)]?.text
      : undefined;
    return task.liveSummary?.trim()
      || task.lastAudit?.summary?.trim()
      || brainText?.trim()
      || '';
  }

  private resolveSessionSummarySource(sessionName: string): {
    rawSource: string;
    fallbackSource: string;
    updatedAt: number;
  } | null {
    if (this.incognitoSessions.has(sessionName)) return null;
    const preview = this.previewBySession.get(sessionName);
    const detail = this.liveActivityDetailBySession.get(sessionName);
    if (preview && (!detail || preview.previewUpdatedAt >= detail.updatedAt)) {
      return {
        rawSource: preview.rawSourceText,
        fallbackSource: preview.previewText,
        updatedAt: preview.previewUpdatedAt,
      };
    }
    if (detail) {
      return {
        rawSource: detail.detail,
        fallbackSource: detail.detail,
        updatedAt: detail.updatedAt,
      };
    }
    return null;
  }

  private withSessionAiSummary(row: WatchSessionRow): WatchSessionRow {
    if (!row.previewText || this.incognitoSessions.has(row.sessionName)) return row;
    if (!this.proUnlocked || !this.isTaskSummarySupportedFn()) return row;
    const preview = this.previewBySession.get(row.sessionName);
    const rawSource = preview?.rawSourceText ?? row.previewText;
    const sourceUpdatedAt = preview?.sourceUpdatedAt ?? row.previewUpdatedAt;
    const cached = this.getCachedTaskSummaryFn(this.resolveSessionSummaryArgs(row, rawSource));
    if (!cached) return row;
    return {
      ...row,
      previewText: cached,
      isAiSummary: true,
      ...(sourceUpdatedAt !== undefined ? { aiSummarySourceUpdatedAt: sourceUpdatedAt } : {}),
    };
  }

  private buildWatchTasks(): WatchGlobalTaskRow[] {
    if (this.globalTasks.length === 0) return [];
    const sorted = [...this.globalTasks].sort((a, b) => {
      if (a.isTerminal !== b.isTerminal) return a.isTerminal ? 1 : -1;
      const rankDiff = taskWatchSortRank(a) - taskWatchSortRank(b);
      if (rankDiff !== 0) return rankDiff;
      const tsDiff = (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      if (tsDiff !== 0) return tsDiff;
      return a.taskId.localeCompare(b.taskId);
    });
    const canAi = this.proUnlocked && this.isTaskSummarySupportedFn();
    return sorted.slice(0, WATCH_TASK_LIMIT).map((task) => {
      const rawSummary = this.resolveRawTaskSummarySource(task);
      let liveSummary: string | undefined;
      let isAiSummary: boolean | undefined;
      if (rawSummary) {
        if (canAi) {
          const cached = this.getCachedTaskSummaryFn(this.resolveTaskSummaryArgs(task, rawSummary));
          if (cached) {
            liveSummary = cached;
            isAiSummary = true;
          }
        }
        if (!liveSummary) {
          const clamped = clampSingleLineSummary(rawSummary, WATCH_TASK_SUMMARY_MAX_CHARS);
          if (clamped) liveSummary = clamped;
        }
      }
      return {
        taskId: task.taskId,
        serverId: task.serverId,
        ...(task.serverName ? { serverName: task.serverName } : {}),
        ...(task.serverOnline !== undefined ? { serverOnline: task.serverOnline } : {}),
        title: task.title,
        status: task.status,
        ...(task.round !== undefined ? { round: task.round } : {}),
        ...(task.projectName ? { projectName: task.projectName } : {}),
        ...(task.brainSession ? { brainSession: task.brainSession } : {}),
        ...(task.brainLabel ? { brainLabel: task.brainLabel } : {}),
        ...(task.flags.length > 0 ? { flags: [...task.flags] } : {}),
        ...(task.checklist ? { checklist: { ...task.checklist } } : {}),
        ...(liveSummary ? { liveSummary } : {}),
        ...(isAiSummary ? { isAiSummary: true } : {}),
        ...(isAiSummary && task.updatedAt !== undefined ? { aiSummarySourceUpdatedAt: task.updatedAt } : {}),
        ...(task.updatedAt !== undefined ? { updatedAt: task.updatedAt } : {}),
        ...(task.isTerminal !== undefined ? { isTerminal: task.isTerminal } : {}),
        ...(task.needsAttention !== undefined ? { needsAttention: task.needsAttention } : {}),
      };
    });
  }

  private refreshSessionSummariesAndNotify(): void {
    const canAi = this.proUnlocked && this.isTaskSummarySupportedFn();
    const next = new Map<string, WatchSessionSummaryEntry>();
    const fingerprintParts: string[] = [];

    for (const [sessionName, row] of this.sessionsByName.entries()) {
      const source = this.resolveSessionSummarySource(sessionName);
      if (!source) continue;
      let text = '';
      let isAi = false;
      if (canAi) {
        const cached = this.getCachedTaskSummaryFn(this.resolveSessionSummaryArgs(row, source.rawSource));
        if (cached) {
          text = cached;
          isAi = true;
        }
      }
      if (!text) {
        text = clampSingleLineSummary(source.fallbackSource, SESSION_SUMMARY_FALLBACK_MAX_CHARS);
      }
      if (!text) continue;
      next.set(sessionName, {
        text,
        ...(isAi ? { isAi: true } : {}),
        updatedAt: source.updatedAt,
      });
      fingerprintParts.push(`${sessionName}\u0000${isAi ? '1' : '0'}\u0000${text}`);
    }

    fingerprintParts.sort();
    const nextFingerprint = fingerprintParts.join('\u0001');
    if (nextFingerprint === this.lastSessionSummaryFingerprint) return;
    this.lastSessionSummaryFingerprint = nextFingerprint;
    this.cachedSessionSummaryMap = next;
    for (const listener of [...this.sessionPreviewListeners]) {
      listener();
    }
  }

  private pruneCooldowns(nowTs: number): void {
    for (const [key, until] of this.aiSummaryCooldownAt.entries()) {
      if (until <= nowTs) {
        this.aiSummaryCooldownAt.delete(key);
      }
    }
    while (this.aiSummaryCooldownAt.size > WATCH_AI_COOLDOWN_MAX_ENTRIES) {
      const oldest = this.aiSummaryCooldownAt.keys().next().value;
      if (oldest === undefined) break;
      this.aiSummaryCooldownAt.delete(oldest);
    }
  }

  private recordCooldown(fingerprint: string, nowTs: number): void {
    this.aiSummaryCooldownAt.delete(fingerprint);
    this.aiSummaryCooldownAt.set(fingerprint, nowTs + WATCH_SUMMARY_COOLDOWN_MS);
    this.pruneCooldowns(nowTs);
  }

  private isAiEnrichmentEligible(epoch = this.proUnlockEpoch): boolean {
    if (this.disposed || !this.proUnlocked || epoch !== this.proUnlockEpoch) return false;
    if (!this.isTaskSummarySupportedFn() || !this.isWatchPairedFn()) return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    return true;
  }

  private abortQueuedWaitersOnEpochChange(): void {
    if (this.aiEnrichAbortController) {
      this.aiEnrichAbortController.abort();
      this.aiEnrichAbortController = null;
    }
  }

  private abortAiSummaryEnrichment(): void {
    if (this.aiEnrichTimer) {
      clearTimeout(this.aiEnrichTimer);
      this.aiEnrichTimer = null;
    }
    this.abortQueuedWaitersOnEpochChange();
  }

  private enqueueAiSummaryEnrichment(): void {
    if (!this.isAiEnrichmentEligible()) {
      this.abortAiSummaryEnrichment();
      return;
    }
    if (this.coalesceAiEnrichment) {
      if (this.aiEnrichTimer) return;
      this.aiEnrichTimer = setTimeout(() => {
        this.aiEnrichTimer = null;
        this.runAiSummaryEnrichment();
      }, WATCH_AI_ENRICH_COALESCE_MS);
      return;
    }
    this.runAiSummaryEnrichment();
  }

  private runAiSummaryEnrichment(): void {
    if (!this.isAiEnrichmentEligible()) return;
    const remainingBudget = WATCH_AI_ENRICH_MAX_ITEMS - this.aiSummaryInFlight.size;
    if (remainingBudget <= 0) return;

    const nowTs = this.now();
    this.pruneCooldowns(nowTs);

    const candidates: Array<{ fingerprint: string; args: NativeProTaskSummaryArgs; affectsSessions: boolean }> = [];
    const seen = new Set<string>();
    const pushCandidate = (args: NativeProTaskSummaryArgs, affectsSessions: boolean): void => {
      if (candidates.length >= remainingBudget) return;
      const fingerprint = buildTaskSummaryFingerprint(args);
      if (seen.has(fingerprint)) return;
      seen.add(fingerprint);
      if (this.getCachedTaskSummaryFn(args) !== null) return;
      if (this.aiSummaryInFlight.has(fingerprint)) return;
      const cooldownUntil = this.aiSummaryCooldownAt.get(fingerprint);
      if (cooldownUntil !== undefined && nowTs < cooldownUntil) return;
      candidates.push({ fingerprint, args, affectsSessions });
    };

    const sortedTasks = [...this.globalTasks]
      .filter((t) => !t.isTerminal)
      .sort((a, b) => {
        const rankDiff = taskWatchSortRank(a) - taskWatchSortRank(b);
        if (rankDiff !== 0) return rankDiff;
        return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      });
    for (const task of sortedTasks) {
      if (candidates.length >= remainingBudget) break;
      const rawSummary = this.resolveRawTaskSummarySource(task);
      if (!rawSummary) continue;
      pushCandidate(this.resolveTaskSummaryArgs(task, rawSummary), false);
    }

    const sortedSessions = [...this.sessionsByName.values()].sort((a, b) => {
      const rankDiff = STATE_PRIORITY[a.state] - STATE_PRIORITY[b.state];
      if (rankDiff !== 0) return rankDiff;
      return (b.previewUpdatedAt ?? 0) - (a.previewUpdatedAt ?? 0);
    });
    for (const row of sortedSessions) {
      if (candidates.length >= remainingBudget) break;
      const source = this.resolveSessionSummarySource(row.sessionName);
      if (!source) continue;
      pushCandidate(this.resolveSessionSummaryArgs(row, source.rawSource), true);
    }

    const epoch = this.proUnlockEpoch;
    if (!this.aiEnrichAbortController || this.aiEnrichAbortController.signal.aborted) {
      this.aiEnrichAbortController = new AbortController();
    }
    const controller = this.aiEnrichAbortController;
    for (const { fingerprint, args, affectsSessions } of candidates) {
      this.aiSummaryInFlight.add(fingerprint);
      void this.summarizeTaskSummaryFn(args, {
        priority: 'low',
        signal: controller.signal,
        shouldStart: () => (
          !controller.signal.aborted
          && this.aiEnrichAbortController === controller
          && this.isAiEnrichmentEligible(epoch)
        ),
      })
        .then((res) => {
          if (!this.proUnlocked || epoch !== this.proUnlockEpoch) return;
          if (res.summarized && res.summary) {
            if (this.getCachedTaskSummaryFn(args) !== null) {
              this.aiSummaryCooldownAt.delete(fingerprint);
            } else {
              // Prevent tight retry loops if cache storage missed/evicted this fingerprint.
              this.recordCooldown(fingerprint, this.now());
            }
            if (affectsSessions) {
              this.refreshSessionSummariesAndNotify();
            }
            this.maybePush();
          } else if (!controller.signal.aborted && this.isAiEnrichmentEligible(epoch)) {
            this.recordCooldown(fingerprint, this.now());
          }
        })
        .catch(() => {
          if (!controller.signal.aborted && this.isAiEnrichmentEligible(epoch)) {
            this.recordCooldown(fingerprint, this.now());
          }
        })
        .finally(() => {
          this.aiSummaryInFlight.delete(fingerprint);
          if (this.proUnlocked && !this.disposed) {
            if (epoch !== this.proUnlockEpoch) {
              this.refreshSessionSummariesAndNotify();
              this.maybePush();
            }
            this.enqueueAiSummaryEnrichment();
          }
        });
    }
  }

  private filterSnapshotSessions(sessions: WatchSessionRow[]): WatchSessionRow[] {
    const mainCountByServer = new Map<string, number>();
    for (const row of sessions) {
      if (!row.isSubSession) {
        mainCountByServer.set(row.serverId, (mainCountByServer.get(row.serverId) ?? 0) + 1);
      }
    }

    const includedMainKeys = new Set<string>();
    for (const row of sessions) {
      if (row.isSubSession) continue;
      const mainCount = mainCountByServer.get(row.serverId) ?? 0;
      if (mainCount <= WATCH_SNAPSHOT_AUTO_INCLUDE_MAIN_LIMIT || row.isPinned === true) {
        includedMainKeys.add(`${row.serverId}:${row.sessionName}`);
      }
    }

    return sessions.filter((row) => {
      const mainCount = mainCountByServer.get(row.serverId) ?? 0;
      if (mainCount <= WATCH_SNAPSHOT_AUTO_INCLUDE_MAIN_LIMIT) return true;
      if (!row.isSubSession) return row.isPinned === true;
      const parentName = row.parentSessionName ?? this.parentSessionByName.get(row.sessionName) ?? null;
      return parentName !== null && includedMainKeys.has(`${row.serverId}:${parentName}`);
    });
  }

  private pruneCaches(nextSessions: Map<string, WatchSessionRow>): boolean {
    let hintsPruned = false;
    for (const key of [...this.incognitoSessions]) {
      if (!nextSessions.has(key)) this.incognitoSessions.delete(key);
    }
    for (const key of [...this.liveActivityStartedAtBySession.keys()]) {
      if (!nextSessions.has(key) || this.incognitoSessions.has(key)) {
        this.liveActivityStartedAtBySession.delete(key);
        hintsPruned = true;
      }
    }
    for (const key of [...this.liveActivityDetailBySession.keys()]) {
      if (!nextSessions.has(key) || this.incognitoSessions.has(key)) {
        this.liveActivityDetailBySession.delete(key);
        hintsPruned = true;
      }
    }
    for (const key of [...this.liveActivityStreamingDetailBySession.keys()]) {
      if (!nextSessions.has(key) || this.incognitoSessions.has(key)) {
        this.liveActivityStreamingDetailBySession.delete(key);
        this.liveActivityLastStreamingNotifyAtBySession.delete(key);
        hintsPruned = true;
      }
    }
    for (const key of [...this.liveActivityLastTerminalTsBySession.keys()]) {
      if (!nextSessions.has(key)) {
        this.liveActivityLastTerminalTsBySession.delete(key);
      }
    }
    for (const key of [...this.assistantTextBySession.keys()]) {
      if (!nextSessions.has(key)) this.assistantTextBySession.delete(key);
    }
    for (const key of [...this.previewBySession.keys()]) {
      if (!nextSessions.has(key)) this.previewBySession.delete(key);
    }
    for (const key of [...this.activityGenerationBySession.keys()]) {
      if (!nextSessions.has(key)) this.activityGenerationBySession.delete(key);
    }
    for (const key of [...this.pendingUserCancelStopBySession]) {
      if (!nextSessions.has(key)) this.pendingUserCancelStopBySession.delete(key);
    }
    for (const key of [...this.baseStateBySession.keys()]) {
      if (!nextSessions.has(key)) this.baseStateBySession.delete(key);
    }
    for (const key of [...this.queueStateBySession.keys()]) {
      if (!nextSessions.has(key)) this.queueStateBySession.delete(key);
    }
    for (const key of [...this.queueWorkingBySession]) {
      if (!nextSessions.has(key)) this.queueWorkingBySession.delete(key);
    }
    for (const key of [...this.commandReceiptsBySession.keys()]) {
      if (!nextSessions.has(key)) this.commandReceiptsBySession.delete(key);
    }
    return hintsPruned;
  }

  private trackCommandReceipt(event: TimelineEvent): boolean {
    if (!isRecord(event.payload)) return false;
    const commandId = typeof event.payload.commandId === 'string' ? event.payload.commandId.trim() : '';
    const status = typeof event.payload.status === 'string' ? event.payload.status.trim() : '';
    if (!commandId || !status) return false;
    const receipt: WatchQueueReceipt = {
      commandId,
      status,
      ...(typeof event.payload.error === 'string' && event.payload.error.trim() ? { reason: event.payload.error.trim() } : {}),
    };
    const receipts = this.commandReceiptsBySession.get(event.sessionId) ?? new Map<string, WatchQueueReceipt>();
    receipts.set(commandId, receipt);
    this.commandReceiptsBySession.set(event.sessionId, receipts);
    return this.updateRowQueueProjection(event.sessionId);
  }

  private applyQueueEventFromRecord(
    sessionName: string,
    value: Record<string, unknown>,
    source: string,
    projectRow = true,
  ): boolean {
    const recordGeneration = normalizeActivityGeneration(value.activityGeneration as ActivityGenerationLike);
    const currentGeneration = this.activityGenerationBySession.get(sessionName);
    if (isOlderActivityGeneration(value.activityGeneration as ActivityGenerationLike, currentGeneration)) return false;
    if (recordGeneration) this.activityGenerationBySession.set(sessionName, recordGeneration);
    const event = queueEventFromRecord(sessionName, value, source);
    if (!event) return false;
    const previous = this.queueStateBySession.get(sessionName) ?? createTransportQueueReducerState(sessionName);
    const next = this.reduceQueueEventWithGeneration(previous, event);
    if (!next) return false;
    const settledIds = readSettledMessageIds(value.transportPendingSettledMessageIds);
    const withSettled = this.applyExternalSettledIds(
      next,
      'queueEpoch' in event ? event.queueEpoch : '',
      settledIds,
    );
    this.queueStateBySession.set(sessionName, withSettled);
    return projectRow ? this.updateRowQueueProjection(sessionName) : true;
  }

  private applyQueueEvent(event: QueueEvent): boolean {
    const sessionName = event.sessionName;
    const previous = this.queueStateBySession.get(sessionName) ?? createTransportQueueReducerState(sessionName);
    const next = this.reduceQueueEventWithGeneration(previous, event);
    if (!next) return false;
    this.queueStateBySession.set(sessionName, next);
    return this.updateRowQueueProjection(sessionName);
  }

  private reduceQueueEventWithGeneration(
    previous: TransportQueueReducerState,
    event: QueueEvent,
  ): TransportQueueReducerState | null {
    const currentGeneration = this.activityGenerationBySession.get(event.sessionName);
    const eventGeneration = 'activityGeneration' in event ? event.activityGeneration : undefined;
    if (isOlderActivityGeneration(eventGeneration, currentGeneration)) return null;
    const next = reduceTransportQueueEvent(previous, event);
    if (next.degradedEvidence.length !== previous.degradedEvidence.length) return null;
    const normalized = normalizeActivityGeneration(eventGeneration as ActivityGenerationLike);
    if (normalized) this.activityGenerationBySession.set(event.sessionName, normalized);
    return next;
  }

  private applyExternalSettledIds(
    state: TransportQueueReducerState,
    queueEpoch: string,
    settledIds: string[],
  ): TransportQueueReducerState {
    if (!queueEpoch || settledIds.length === 0 || state.queueEpoch !== queueEpoch) return state;
    const deliveredTombstones = { ...state.deliveredTombstones };
    let changed = false;
    for (const id of settledIds) {
      const key = `${queueEpoch}:${id}`;
      if (!deliveredTombstones[key]) {
        deliveredTombstones[key] = true;
        changed = true;
      }
    }
    if (!changed) return state;
    return {
      ...state,
      pendingMessageEntries: state.pendingMessageEntries.filter((entry) => !settledIds.includes(entry.clientMessageId)),
      failedMessageEntries: state.failedMessageEntries.filter((entry) => !settledIds.includes(entry.clientMessageId)),
      deliveredTombstones,
    };
  }

  private hasOpenToolWork(sessionName: string): boolean {
    return (this.openToolCountBySession.get(sessionName) ?? 0) > 0
      || (this.openToolKeysBySession.get(sessionName)?.size ?? 0) > 0;
  }

  private effectiveStateForSession(sessionName: string, baseState: WatchSessionState): WatchSessionState {
    const queueState = this.queueStateBySession.get(sessionName);
    if (queueState && selectSessionHasLiveQueue(queueState)) return 'working';
    if (this.hasOpenToolWork(sessionName)) return 'working';
    return baseState;
  }

  private withQueueProjection(row: WatchSessionRow): WatchSessionRow {
    const queueState = this.queueStateBySession.get(row.sessionName);
    const commandReceipts = this.commandReceiptsBySession.get(row.sessionName);
    if (!queueState && (!commandReceipts || commandReceipts.size === 0)) {
      return hasQueueFields(row) ? withoutQueueFields(row) : row;
    }
    const queueReceipts = queueState ? watchReceiptsFromQueue(queueState) : undefined;
    const baseRow: WatchSessionRow = {
      ...withoutQueueFields(row),
      ...(commandReceipts && commandReceipts.size > 0
        ? { commandReceipts: [...commandReceipts.values()].sort((a, b) => a.commandId.localeCompare(b.commandId)) }
        : {}),
      ...(queueReceipts ? { transportQueueReceipts: queueReceipts } : {}),
    };
    if (!queueState?.queueEpoch || !queueState.queueAuthorityId || queueState.pendingMessageVersion === undefined) return baseRow;
    const liveEntries = watchEntriesFromQueue(selectLiveQueueEntries(queueState));
    const failedEntries = watchEntriesFromQueue(selectFailedQueueEntries(queueState));
    if (liveEntries.length > 0) this.queueWorkingBySession.add(row.sessionName);
    else this.queueWorkingBySession.delete(row.sessionName);
    return {
      ...baseRow,
      state: this.effectiveStateForSession(row.sessionName, row.state),
      queueEpoch: queueState.queueEpoch,
      queueAuthorityId: queueState.queueAuthorityId,
      transportPendingMessageVersion: queueState.pendingMessageVersion,
      transportPendingMessageEntries: liveEntries,
      failedMessageEntries: failedEntries,
    };
  }

  private updateRowQueueProjection(sessionName: string): boolean {
    const row = this.sessionsByName.get(sessionName);
    if (!row) return false;
    const baseState = this.baseStateBySession.get(sessionName) ?? row.state;
    const effectiveState = this.effectiveStateForSession(sessionName, baseState);
    const queueState = this.queueStateBySession.get(sessionName);
    const commandReceipts = this.commandReceiptsBySession.get(sessionName);
    if (
      !queueState
      && (!commandReceipts || commandReceipts.size === 0)
      && !hasQueueFields(row)
      && effectiveState === row.state
    ) {
      return false;
    }
    const nextRow = this.withQueueProjection(row.state === effectiveState ? row : { ...row, state: effectiveState });
    if (sameWatchSessionRow(row, nextRow)) return false;
    this.sessionsByName.set(sessionName, nextRow);
    this.maybePush();
    return true;
  }

  private resolveApiKey(): string | null {
    if (this.apiKeyOverride !== undefined) return this.apiKeyOverride;
    return getApiKey();
  }

  private resolveParentTitles(changedSessionName?: string): void {
    const resolveOne = (sessionName: string): void => {
      const row = this.sessionsByName.get(sessionName);
      if (!row || !row.isSubSession) return;
      const parentSessionName = this.parentSessionByName.get(sessionName);
      const parentTitle = parentSessionName ? this.sessionsByName.get(parentSessionName)?.title : undefined;
      const nextRow = parentTitle
        ? (row.parentTitle === parentTitle && row.parentSessionName === parentSessionName ? row : { ...row, parentTitle, parentSessionName: parentSessionName ?? undefined })
        : row.parentTitle === undefined
          ? row
          : (() => {
              const { parentTitle: _parentTitle, ...rest } = row;
              return rest as WatchSessionRow;
            })();
      if (nextRow !== row) this.sessionsByName.set(sessionName, nextRow);
    };

    if (changedSessionName) {
      resolveOne(changedSessionName);
      const changedRow = this.sessionsByName.get(changedSessionName);
      if (changedRow && !changedRow.isSubSession) {
        for (const [name, parent] of this.parentSessionByName.entries()) {
          if (parent === changedSessionName) resolveOne(name);
        }
      }
      return;
    }

    for (const sessionName of this.sessionsByName.keys()) {
      resolveOne(sessionName);
    }
  }
}

export function createWatchProjectionStore(deps: WatchProjectionStoreDeps = {}): WatchProjectionStore {
  return new WatchProjectionStore(deps);
}

export const watchProjectionStore = new WatchProjectionStore();
