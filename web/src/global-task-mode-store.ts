import {
  GLOBAL_TASK_MODE_MSG,
  GLOBAL_TASK_SNAPSHOT_PATH,
  GLOBAL_TASK_TICKET_PATH,
  GLOBAL_TASK_WS_PATH,
  hasDirectGlobalTaskSessionShare,
  isGlobalTaskAttentionNeeded,
  isGlobalTaskServerSessionScoped,
  isGlobalTaskTerminalStatus,
  isGlobalTaskWithinSyncWindow,
  pickGlobalTaskGroupMetadata,
  type CloudDocAccessChangedEvent,
  type CloudDocLiveOpEvent,
  type CloudDocUpdatedEvent,
  type GlobalTaskAccessScope,
  type GlobalTaskAskAnswerResolvedFrame,
  type GlobalTaskBrainSummary,
  type GlobalTaskBrainTextEvent,
  type GlobalTaskCompletionStats,
  type GlobalTaskGroupMetadata,
  type GlobalTaskNotificationEvent,
  type GlobalTaskSchedulingSummary,
  type GlobalTaskServerFrame,
  type GlobalTaskServerSummary,
  type GlobalTaskShareRole,
  type GlobalTaskSnapshotResponse,
  type GlobalTaskSummaryRow,
} from '@shared/global-task-mode.js';
import { SESSION_SEND_DELIVERY_MODES } from '@shared/session-send-delivery.js';
import { TASK_PAIR_CLOSE_ERROR, type TaskPairCloseAction, type TaskPairCloseResponse } from '@shared/task-pair-close.js';
import { fallbackReadableSessionDisplay, pickReadableSessionDisplay } from '@shared/session-display.js';
import { parseSyncedPreference, type SyncedPreferencePayload } from '@shared/synced-preference.js';
import { formatLabel } from './format-label.js';
import { notifyQuickDataReconnect, notifyQuickDataUpdatedFromServer } from './stores/quick-data-sync.js';
import { invalidateRecentTopics, notifyRecentTopicsReconnect } from './recent-topics-store.js';
import { ApiError, apiFetch, closeServerTaskPair, getApiBaseUrl, getUserPref, saveUserPref, sendSessionViaHttp } from './api.js';
import { isNative } from './native.js';
import { isPcAppDesktop } from './native-platform.js';
import { resolveDescendantGroupIds } from './global-task-groups.js';
import type { AliasEntry } from '@shared/alias-types.js';
import type { MachineRef } from '@shared/machine-reference.js';
import { buildAliasSendExtra } from './util/alias-send.js';
import { buildMachineSendExtra } from './util/machine-send.js';
import { triggerGlobalTaskRowsPrewarmIfUnlocked } from './task-pro-summary.js';
import { registerAuthScopedCleanup } from './stores/auth-scope.js';
import {
  GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY,
  GLOBAL_TASK_RECENT_BRAINS_STORAGE_KEY,
} from './stores/auth-storage-keys.js';

export const GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY = 'imcodes.global-task-mode.muted-servers';
export const GLOBAL_TASK_MUTED_PROJECTS_STORAGE_KEY = 'imcodes.global-task-mode.muted-projects';
export { GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY, GLOBAL_TASK_RECENT_BRAINS_STORAGE_KEY };
export const TASK_MODE_OPEN_STORAGE_KEY = 'imcodes:task-mode-open';
export const RELOAD_INTENT_STORAGE_KEY = 'imcodes:reload-intent';
export const MAX_RECENT_BRAINS = 8;

const RECONNECT_INITIAL_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
const PING_INTERVAL_MS = 30_000;
const MAX_BRAIN_TEXT_CACHE_ENTRIES = 500;
const MAX_SEEN_BRAIN_EVENT_IDS = 1000;

export interface GlobalTaskPinnedBrain {
  serverId: string;
  sessionName: string;
  label?: string;
  projectName?: string;
}

export interface GlobalTaskRecentBrain extends GlobalTaskPinnedBrain {
  lastUsedAt: number;
}

export interface GlobalTaskQuickDispatchBrain extends GlobalTaskGroupMetadata {
  serverId: string;
  serverName: string;
  serverOnline: boolean;
  sessionName: string;
  projectName: string;
  label: string;
  state: string;
  agentType: string;
  pinned: boolean;
  recent: boolean;
  lastUsedAt?: number;
  serverPinned?: boolean;
  sessionPinned?: boolean;
  accessScope?: GlobalTaskAccessScope;
  shareRole?: GlobalTaskShareRole;
}

export interface GlobalTaskQuickDispatchPinContext {
  pinnedServerIds?: ReadonlySet<string>;
  pinnedSessionNames?: ReadonlySet<string>;
  serverOrder?: readonly string[];
  tabOrder?: readonly string[];
  servers?: readonly GlobalTaskServerSummary[];
}

export interface GlobalTaskModeState {
  connected: boolean;
  connecting: boolean;
  loading: boolean;
  error: string | null;
  snapshotSeq: number;
  tasks: GlobalTaskSummaryRow[];
  brains: GlobalTaskBrainSummary[];
  servers: GlobalTaskServerSummary[];
  stats: GlobalTaskCompletionStats | null;
  mutedServerIds: string[];
  mutedProjectKeys: string[];
  pinnedBrains: GlobalTaskPinnedBrain[];
  recentBrains: GlobalTaskRecentBrain[];
  latestBrainTexts: Record<string, GlobalTaskBrainTextEvent>;
  lastSyncedAt: number | null;
}

export interface SendGlobalBrainMessageInput {
  serverId: string;
  sessionName: string;
  text: string;
  taskTitle?: string;
  locale?: string;
  projectName?: string;
  label?: string;
  aliases?: readonly AliasEntry[];
  machines?: readonly MachineRef[];
  extra?: Record<string, unknown>;
}

export type BrainTextListener = (event: GlobalTaskBrainTextEvent) => void;
export type NotificationListener = (event: GlobalTaskNotificationEvent) => void;
export type AskAnswerResolvedListener = (frame: GlobalTaskAskAnswerResolvedFrame) => void;
export type StoreListener = (state: GlobalTaskModeState) => void;

export interface CloudDocSubscriptionMeta {
  editorGeneration?: number;
  editorSessionKey?: string;
  editorSessionToken?: string;
  editorRoomId?: string;
  editorMountId?: string;
  engine?: string;
  mode?: 'view' | 'edit';
}

export type CloudDocStoreEvent =
  | {
      type: typeof GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK;
      docId: string;
      docVersion: number;
      saveSeq: number;
      editorRoomId?: string;
    }
  | ({ type: typeof GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED } & CloudDocUpdatedEvent)
  | ({ type: typeof GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP } & CloudDocLiveOpEvent)
  | ({ type: typeof GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED } & CloudDocAccessChangedEvent)
  | { type: typeof GLOBAL_TASK_MODE_MSG.DOC_RESYNC; ts: number }
  | { type: 'doc.closed'; code: number; reason: string };

export type CloudDocEventListener = (event: CloudDocStoreEvent) => void;

export interface GlobalTaskModeAuthScope {
  userId?: string | null;
  baseUrl?: string | null;
}

function normalizeStoreAuthBaseUrl(baseUrl: string | null | undefined): string {
  if (typeof baseUrl !== 'string') return '';
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

function buildStoreAuthScopeKey(scope: GlobalTaskModeAuthScope | null | undefined): string | null {
  const userId = typeof scope?.userId === 'string' ? scope.userId.trim() : '';
  if (!userId) return null;
  const baseUrl = normalizeStoreAuthBaseUrl(scope?.baseUrl);
  return `${baseUrl}|${userId}`;
}

function mutedServersStorageKeyForScope(scopeKey: string | null): string {
  return scopeKey
    ? `${GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY}.v2:${encodeURIComponent(scopeKey)}`
    : GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY;
}

function mutedProjectsStorageKeyForScope(scopeKey: string | null): string {
  return scopeKey
    ? `${GLOBAL_TASK_MUTED_PROJECTS_STORAGE_KEY}.v2:${encodeURIComponent(scopeKey)}`
    : GLOBAL_TASK_MUTED_PROJECTS_STORAGE_KEY;
}

function pinnedBrainsStorageKeyForScope(scopeKey: string | null): string {
  return scopeKey
    ? `${GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY}.v2:${encodeURIComponent(scopeKey)}`
    : GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY;
}

function recentBrainsStorageKeyForScope(scopeKey: string | null): string {
  return scopeKey
    ? `${GLOBAL_TASK_RECENT_BRAINS_STORAGE_KEY}.v2:${encodeURIComponent(scopeKey)}`
    : GLOBAL_TASK_RECENT_BRAINS_STORAGE_KEY;
}

function clearPinnedAndRecentStorageForScope(scopeKey: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (scopeKey) {
      localStorage.removeItem(pinnedBrainsStorageKeyForScope(scopeKey));
      localStorage.removeItem(recentBrainsStorageKeyForScope(scopeKey));
    }
    localStorage.removeItem(GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY);
    localStorage.removeItem(GLOBAL_TASK_RECENT_BRAINS_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

function readStorageJson<T>(key: string, fallback: T): T {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeStorageJson(key: string, value: unknown): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore restricted/quota-exceeded storage errors cleanly.
  }
}

function hasStoredMutedServerFilter(scopeKey: string | null = null): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    return localStorage.getItem(mutedServersStorageKeyForScope(scopeKey)) !== null;
  } catch {
    return false;
  }
}

function loadMutedServerIds(scopeKey: string | null = null): string[] {
  const raw = readStorageJson<unknown>(mutedServersStorageKeyForScope(scopeKey), []);
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((s) => s.trim()))];
}

function loadMutedProjectKeys(scopeKey: string | null = null): string[] {
  const raw = readStorageJson<unknown>(mutedProjectsStorageKeyForScope(scopeKey), []);
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((s) => s.trim()))];
}

function migrateLegacyMutedFiltersToScope(scopeKey: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const scopedSrvKey = mutedServersStorageKeyForScope(scopeKey);
    const scopedProjKey = mutedProjectsStorageKeyForScope(scopeKey);
    const hasScoped = localStorage.getItem(scopedSrvKey) !== null || localStorage.getItem(scopedProjKey) !== null;
    if (hasScoped) return;
    const legacySrv = localStorage.getItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY);
    const legacyProj = localStorage.getItem(GLOBAL_TASK_MUTED_PROJECTS_STORAGE_KEY);
    if (legacySrv !== null) {
      localStorage.setItem(scopedSrvKey, legacySrv);
      localStorage.removeItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY);
    }
    if (legacyProj !== null) {
      localStorage.setItem(scopedProjKey, legacyProj);
      localStorage.removeItem(GLOBAL_TASK_MUTED_PROJECTS_STORAGE_KEY);
    }
  } catch {
    // Ignore restricted/quota storage errors cleanly.
  }
}

function isDirectSharedServer(server: GlobalTaskServerSummary): boolean {
  if (server.hasDirectShare) return true;
  if (
    server.accessScope === 'server_share'
    || server.accessScope === 'session_share'
    || server.shareRole === 'participant'
  ) {
    return true;
  }
  return Object.values(server.sessionRoles ?? {}).some((role) => role === 'participant');
}

/**
 * Compute default muted server IDs when the user has not explicitly customized the Task Mode server filter.
 * Defaults to showing workspace-pinned servers plus direct collaborator shares (`server_share` / `session_share` / `participant`)
 * and `org_oversight` servers, falling back to all servers when no servers match `pinnedServerIds`.
 */
export function computeDefaultMutedServerIds(
  servers: readonly GlobalTaskServerSummary[],
  pinnedServerIds?: ReadonlySet<string>,
): string[] {
  if (!pinnedServerIds || pinnedServerIds.size === 0 || servers.length === 0) {
    return [];
  }
  const hasMatchingPinned = servers.some((s) => pinnedServerIds.has(s.id));
  if (!hasMatchingPinned) {
    return [];
  }
  return servers
    .filter((s) => !pinnedServerIds.has(s.id) && !isDirectSharedServer(s) && s.accessScope !== 'org_oversight')
    .map((s) => s.id);
}

function sanitizePinnedBrains(raw: unknown): GlobalTaskPinnedBrain[] {
  if (!Array.isArray(raw)) return [];
  const out: GlobalTaskPinnedBrain[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const serverId = typeof obj.serverId === 'string' ? obj.serverId.trim() : '';
    const sessionName = typeof obj.sessionName === 'string' ? obj.sessionName.trim() : '';
    if (!serverId || !sessionName) continue;
    const key = brainKey(serverId, sessionName);
    if (seen.has(key)) continue;
    seen.add(key);
    const rawLabel = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined;
    const projectName = typeof obj.projectName === 'string' && obj.projectName.trim() ? obj.projectName.trim() : undefined;
    const label = rawLabel ? normalizeStoredSessionLabel(rawLabel, projectName, sessionName) : undefined;
    out.push({
      serverId,
      sessionName,
      ...(label ? { label } : {}),
      ...(projectName ? { projectName } : {}),
    });
  }
  return out;
}

function parsePinnedBrainsEnvelope(raw: unknown): SyncedPreferencePayload<GlobalTaskPinnedBrain[]> | null {
  const parsed = parseSyncedPreference<unknown>(raw);
  if (!parsed || !Array.isArray(parsed.v)) return null;
  return { v: sanitizePinnedBrains(parsed.v), t: parsed.t };
}

function parsePinnedBrainsLocalValue(rawText: string | null): SyncedPreferencePayload<GlobalTaskPinnedBrain[]> | null {
  if (!rawText) return null;
  const envelope = parsePinnedBrainsEnvelope(rawText);
  if (envelope) return envelope;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (Array.isArray(parsed)) {
      const migrated = sanitizePinnedBrains(parsed);
      // Empty legacy un-enveloped array has no write timestamp (treat as t=0 untouched default)
      // so a fresh device never overwrites synced remote stars with [].
      return migrated.length > 0 ? { v: migrated, t: 1 } : null;
    }
  } catch {
    // Ignore malformed legacy data.
  }
  return null;
}

function readLocalPinnedBrainsPayload(scopeKey: string | null = null): SyncedPreferencePayload<GlobalTaskPinnedBrain[]> | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return parsePinnedBrainsLocalValue(localStorage.getItem(pinnedBrainsStorageKeyForScope(scopeKey)));
  } catch {
    return null;
  }
}

function samePinnedBrains(a: readonly GlobalTaskPinnedBrain[], b: readonly GlobalTaskPinnedBrain[]): boolean {
  if (a.length !== b.length) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function loadRecentBrains(scopeKey: string | null = null): GlobalTaskRecentBrain[] {
  const raw = readStorageJson<unknown>(recentBrainsStorageKeyForScope(scopeKey), []);
  if (!Array.isArray(raw)) return [];
  const out: GlobalTaskRecentBrain[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const serverId = typeof obj.serverId === 'string' ? obj.serverId.trim() : '';
    const sessionName = typeof obj.sessionName === 'string' ? obj.sessionName.trim() : '';
    if (!serverId || !sessionName) continue;
    const key = brainKey(serverId, sessionName);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      serverId,
      sessionName,
      lastUsedAt: Number(obj.lastUsedAt ?? 0) || 0,
      ...(typeof obj.label === 'string' && obj.label.trim() ? { label: obj.label.trim() } : {}),
      ...(typeof obj.projectName === 'string' && obj.projectName.trim() ? { projectName: obj.projectName.trim() } : {}),
    });
    if (out.length >= MAX_RECENT_BRAINS) break;
  }
  return out;
}

export function brainKey(serverId: string, sessionName: string): string {
  return `${serverId}\u0000${sessionName}`;
}

export function taskKey(serverId: string, taskId: string): string {
  return `${serverId}\u0000${taskId}`;
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}

function buildSnapshotAclSignature(
  snapshot: GlobalTaskSnapshotResponse,
  clientMutedServerIds?: ReadonlySet<string>,
): string {
  const snapshotMutedServers = new Set(snapshot.appliedFilter?.mutedServerIds ?? []);
  const brainsByServer = new Map<string, Array<{ sessionName: string; shareRole: string }>>();
  for (const b of snapshot.brains ?? []) {
    let list = brainsByServer.get(b.serverId);
    if (!list) {
      list = [];
      brainsByServer.set(b.serverId, list);
    }
    list.push({
      sessionName: b.sessionName,
      shareRole: b.shareRole ?? 'owner',
    });
  }

  const servers = [...(snapshot.servers ?? [])].sort((a, b) => a.id.localeCompare(b.id));
  const parts: string[] = [];
  for (const srv of servers) {
    const scoped = isGlobalTaskServerSessionScoped(srv);
    let sessionsDesc = '';
    if (Array.isArray(srv.allowedBrainSessions)) {
      const sortedSessions = [...srv.allowedBrainSessions].sort();
      sessionsDesc = sortedSessions
        .map((ses) => `${ses}:${srv.sessionRoles?.[ses] ?? srv.shareRole ?? 'viewer'}`)
        .join(',');
    } else if (scoped) {
      const mutedOnWire = snapshot.appliedFilter
        ? snapshotMutedServers.has(srv.id)
        : Boolean(clientMutedServerIds?.has(srv.id));
      const mutedOnClient = Boolean(clientMutedServerIds?.has(srv.id));
      if (!mutedOnWire && !mutedOnClient) {
        const sBrains = (brainsByServer.get(srv.id) ?? []).sort((a, b) => a.sessionName.localeCompare(b.sessionName));
        sessionsDesc = sBrains.map((b) => `${b.sessionName}:${b.shareRole}`).join(',');
      } else {
        sessionsDesc = '*muted-legacy*';
      }
    } else if (srv.sessionRoles) {
      const overrideKeys = Object.keys(srv.sessionRoles).sort();
      sessionsDesc = overrideKeys.map((k) => `${k}:${srv.sessionRoles![k]}`).join(',');
    }
    const directSharedDesc = Array.isArray(srv.directSharedBrainSessions)
      ? [...srv.directSharedBrainSessions].sort().join(',')
      : '';
    parts.push(
      `${srv.id}|${scoped ? 'sessions' : 'full'}|${srv.accessScope ?? 'owner'}|${srv.shareRole ?? 'owner'}|${srv.hasDirectShare ? '1' : '0'}|${srv.hasDirectServerShare ? '1' : '0'}|${srv.hasOrgOversight ? '1' : '0'}|${directSharedDesc}|${sessionsDesc}`,
    );
  }
  return parts.join('||');
}

function sanitizeSchedulingOnAclNarrowing(
  orig: GlobalTaskSchedulingSummary | undefined,
): GlobalTaskSchedulingSummary | undefined {
  if (!orig) return undefined;
  const hiddenCount = Math.max(
    orig.hiddenDependencyCount ?? 0,
    orig.dependsOn?.length ?? 0,
    Object.keys(orig.dependencyTitles ?? {}).length,
  );
  const sanitized: GlobalTaskSchedulingSummary = {
    ...(orig.manual !== undefined ? { manual: orig.manual } : {}),
    ...(hiddenCount > 0 ? { hiddenDependencyCount: hiddenCount } : {}),
    ...(orig.note ? { note: orig.note } : {}),
  };
  if (!sanitized.manual && !sanitized.hiddenDependencyCount && !sanitized.note) {
    return undefined;
  }
  return sanitized;
}

export interface GlobalTaskJumpContext {
  taskId?: string;
  title: string;
  status?: string;
}

export interface PendingTaskQuote {
  serverId: string;
  sessionName: string;
  quote: string;
  nonce: number;
}

const TASK_QUOTE_PREFIX_ZH = '[关于任务「';
const TASK_QUOTE_PREFIX_EN = '[Regarding task "';

export function formatTaskJumpQuote(taskTitle: string, locale?: string): string {
  const cleanTitle = taskTitle.replace(/[\r\n]+/g, ' ').trim();
  if (!cleanTitle) return '';
  const effectiveLocale = (
    locale
    ?? (typeof navigator !== 'undefined' ? navigator.language : '')
    ?? 'en'
  ).toLowerCase();
  if (effectiveLocale.startsWith('zh')) {
    return `${TASK_QUOTE_PREFIX_ZH}${cleanTitle}」]`;
  }
  return `${TASK_QUOTE_PREFIX_EN}${cleanTitle}"]`;
}

export function matchesPendingTaskQuoteTarget(
  pending: PendingTaskQuote | null | undefined,
  serverId: string | null | undefined,
  sessionName: string,
  subId?: string,
): boolean {
  if (!pending || !serverId || pending.serverId !== serverId) return false;
  if (pending.sessionName === sessionName) return true;
  if (subId && (pending.sessionName === subId || pending.sessionName === `deck_sub_${subId}`)) return true;
  return false;
}

export function formatTaskReplyMessage(taskTitle: string, message: string, locale?: string): string {
  const prefix = formatTaskJumpQuote(taskTitle, locale);
  if (!prefix) return message;
  const trimmedStart = message.trimStart();
  if (trimmedStart.startsWith(TASK_QUOTE_PREFIX_ZH) || trimmedStart.startsWith(TASK_QUOTE_PREFIX_EN)) {
    return message;
  }
  return `${prefix}\n${message}`;
}

function activeSortRank(item: GlobalTaskSummaryRow): number {
  if (item.needsAttention) return 0;
  if (
    item.status === 'working'
    || item.status === 'in_audit'
    || item.status === 'awaiting_audit'
    || item.status === 'rework'
  ) {
    return 1;
  }
  if (item.status === 'passed') return 2;
  if (item.status === 'queued' || item.status === 'paused') return 3;
  return 4;
}

export function sortGlobalTaskCards(items: readonly GlobalTaskSummaryRow[]): GlobalTaskSummaryRow[] {
  return [...items].sort((a, b) => {
    if (a.isTerminal !== b.isTerminal) {
      return a.isTerminal ? 1 : -1;
    }
    if (!a.isTerminal) {
      const rankDiff = activeSortRank(a) - activeSortRank(b);
      if (rankDiff !== 0) return rankDiff;
    }
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
}

function buildOrderIndex(order?: readonly string[]): Map<string, number> {
  const index = new Map<string, number>();
  if (!order) return index;
  for (let i = 0; i < order.length; i += 1) {
    const id = order[i];
    if (id && !index.has(id)) {
      index.set(id, i);
    }
  }
  return index;
}

export function sortGlobalTaskServers(
  servers: readonly GlobalTaskServerSummary[],
  pinnedServerIds?: ReadonlySet<string>,
  serverOrder?: readonly string[],
): GlobalTaskServerSummary[] {
  const hasPinned = Boolean(pinnedServerIds && pinnedServerIds.size > 0);
  const hasOrder = Boolean(serverOrder && serverOrder.length > 0);
  if (!hasPinned && !hasOrder) {
    return [...servers];
  }
  const serverOrderIndex = buildOrderIndex(serverOrder);
  return [...servers].sort((a, b) => {
    const aPinned = Boolean(pinnedServerIds?.has(a.id));
    const bPinned = Boolean(pinnedServerIds?.has(b.id));
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    if (!aPinned && a.online !== b.online) {
      return a.online ? -1 : 1;
    }
    const orderA = serverOrderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const orderB = serverOrderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    return a.name.localeCompare(b.name);
  });
}

export function resolveReadableSessionName(
  candidates: ReadonlyArray<string | null | undefined>,
  sessionName?: string | null,
  options?: { defaultLabel?: string; workerLabel?: string },
): string {
  const readable = pickReadableSessionDisplay([...candidates], sessionName);
  if (readable) return formatLabel(readable);
  return fallbackReadableSessionDisplay(sessionName, options);
}

function normalizeStoredSessionLabel(
  label: string | undefined,
  projectName: string | undefined,
  sessionName: string,
): string | undefined {
  const readable = pickReadableSessionDisplay([label, projectName], sessionName);
  return readable ? formatLabel(readable) : undefined;
}

export function resolveQuickDispatchBrains(
  pinned: readonly GlobalTaskPinnedBrain[],
  recent: readonly GlobalTaskRecentBrain[],
  brainsFromSnapshot: readonly GlobalTaskBrainSummary[],
  mutedServerIds: readonly string[],
  pinCtx?: GlobalTaskQuickDispatchPinContext,
  mutedProjectKeys?: readonly string[],
): GlobalTaskQuickDispatchBrain[] {
  const mutedSet = new Set(mutedServerIds);
  const mutedProjects = new Set(mutedProjectKeys ?? []);
  const liveByKey = new Map<string, GlobalTaskBrainSummary>();
  const serversWithBrains = new Set<string>();
  for (const b of brainsFromSnapshot) {
    serversWithBrains.add(b.serverId);
    const key = brainKey(b.serverId, b.sessionName);
    if (mutedSet.has(b.serverId) || mutedProjects.has(key)) continue;
    liveByKey.set(key, b);
  }
  const serversById = pinCtx?.servers
    ? new Map(pinCtx.servers.map((s) => [s.id, s]))
    : null;

  const recentByKey = new Map<string, GlobalTaskRecentBrain>();
  for (const r of recent) {
    const key = brainKey(r.serverId, r.sessionName);
    if (mutedSet.has(r.serverId) || mutedProjects.has(key)) continue;
    recentByKey.set(key, r);
  }

  const pinnedIndexByKey = new Map<string, number>();
  const candidates: GlobalTaskQuickDispatchBrain[] = [];
  const seen = new Set<string>();

  const pushBrain = (
    entry: { serverId: string; sessionName: string; label?: string; projectName?: string; lastUsedAt?: number },
    pinnedFlag: boolean,
    recentFlag: boolean,
  ) => {
    const key = brainKey(entry.serverId, entry.sessionName);
    if (mutedSet.has(entry.serverId) || mutedProjects.has(key)) return;
    if (seen.has(key)) return;
    // Live authorization projection: never re-admit locally cached brains excluded or downgraded by snapshot authorization.
    const live = liveByKey.get(key);
    const serverMeta = serversById?.get(entry.serverId);
    if (serversById && !serverMeta) return;
    if (live) {
      const effectiveRole = live.shareRole ?? serverMeta?.shareRole;
      if (effectiveRole === 'viewer') return;
    } else {
      if (serversWithBrains.has(entry.serverId)) return;
      if (serverMeta && (serverMeta.shareRole === 'viewer' || isGlobalTaskServerSessionScoped(serverMeta))) return;
    }
    const isServerPinned = Boolean(pinCtx?.pinnedServerIds?.has(entry.serverId));
    const isSessionPinned = pinnedFlag || Boolean(pinCtx?.pinnedSessionNames?.has(entry.sessionName));
    if (!isSessionPinned) return;
    seen.add(key);
    const recentEntry = recentByKey.get(key);
    const projectName = live?.projectName ?? entry.projectName ?? recentEntry?.projectName ?? '';
    candidates.push({
      serverId: entry.serverId,
      serverName: live?.serverName ?? serverMeta?.name ?? entry.serverId,
      serverOnline: live?.serverOnline ?? serverMeta?.online ?? false,
      sessionName: entry.sessionName,
      projectName,
      label: resolveReadableSessionName(
        [live?.label, entry.label, recentEntry?.label, projectName],
        entry.sessionName,
      ),
      state: live?.state ?? 'unknown',
      agentType: live?.agentType ?? '',
      pinned: pinnedFlag,
      recent: recentFlag || recentByKey.has(key),
      serverPinned: isServerPinned,
      sessionPinned: isSessionPinned,
      ...(live?.accessScope ? { accessScope: live.accessScope } : {}),
      ...(live?.shareRole ? { shareRole: live.shareRole } : {}),
      ...(live ? pickGlobalTaskGroupMetadata(live) : {}),
      ...(entry.lastUsedAt ?? recentEntry?.lastUsedAt ? { lastUsedAt: entry.lastUsedAt ?? recentEntry?.lastUsedAt } : {}),
    });
  };

  for (let i = 0; i < pinned.length; i += 1) {
    const p = pinned[i]!;
    const key = brainKey(p.serverId, p.sessionName);
    if (!pinnedIndexByKey.has(key)) {
      pinnedIndexByKey.set(key, i);
    }
    pushBrain(p, true, false);
  }
  const sortedRecent = [...recent].sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
  for (const r of sortedRecent) {
    pushBrain(r, false, true);
  }
  for (const live of brainsFromSnapshot) {
    pushBrain(live, false, false);
  }

  const serverOrderIndex = buildOrderIndex(pinCtx?.serverOrder);
  const tabOrderIndex = buildOrderIndex(pinCtx?.tabOrder);

  const tierOf = (item: GlobalTaskQuickDispatchBrain): number => {
    const srv = Boolean(item.serverPinned);
    const ses = Boolean(item.sessionPinned);
    if (srv && ses) return 0;
    if (ses) return 1;
    return 2;
  };

  candidates.sort((a, b) => {
    const tierDiff = tierOf(a) - tierOf(b);
    if (tierDiff !== 0) return tierDiff;

    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.pinned && b.pinned) {
      const idxA = pinnedIndexByKey.get(brainKey(a.serverId, a.sessionName)) ?? Number.MAX_SAFE_INTEGER;
      const idxB = pinnedIndexByKey.get(brainKey(b.serverId, b.sessionName)) ?? Number.MAX_SAFE_INTEGER;
      if (idxA !== idxB) return idxA - idxB;
    }

    const usedDiff = (b.lastUsedAt || 0) - (a.lastUsedAt || 0);
    if (usedDiff !== 0) return usedDiff;

    if (a.serverOnline !== b.serverOnline) return a.serverOnline ? -1 : 1;

    const srvOrderA = serverOrderIndex.get(a.serverId) ?? Number.MAX_SAFE_INTEGER;
    const srvOrderB = serverOrderIndex.get(b.serverId) ?? Number.MAX_SAFE_INTEGER;
    if (srvOrderA !== srvOrderB) return srvOrderA - srvOrderB;

    const tabOrderA = tabOrderIndex.get(a.sessionName) ?? Number.MAX_SAFE_INTEGER;
    const tabOrderB = tabOrderIndex.get(b.sessionName) ?? Number.MAX_SAFE_INTEGER;
    if (tabOrderA !== tabOrderB) return tabOrderA - tabOrderB;

    const labelCmp = a.label.localeCompare(b.label);
    if (labelCmp !== 0) return labelCmp;
    return a.serverName.localeCompare(b.serverName);
  });

  return candidates;
}

function makeCommandId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `gt_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export class GlobalTaskModeStore {
  private ws: WebSocket | null = null;
  private connectionGeneration = 0;
  private running = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<StoreListener>();
  private brainTextListeners = new Set<BrainTextListener>();
  private notificationListeners = new Set<NotificationListener>();
  private askAnswerResolvedListeners = new Set<AskAnswerResolvedListener>();
  private cloudDocSubscriptions = new Map<string, Set<{ meta: CloudDocSubscriptionMeta; listener: CloudDocEventListener }>>();
  private pendingCloudDocMeta = new Map<string, CloudDocSubscriptionMeta>();
  private activeCloudDocServerEntry = new Map<string, { meta: CloudDocSubscriptionMeta; listener: CloudDocEventListener }>();
  private nextCloudDocEditorGeneration = 0;
  private seenBrainEventIds = new Set<string>();
  private seenNotificationEventIds = new Set<string>();
  private brainStateEventSeq = 0;
  private brainStateEvents = new Map<string, { state: string; ts: number; seq: number }>();
  private activeConsumerCount = 0;
  private brainTextOrder: string[] = [];
  private authScopeKey: string | null = null;
  private filterRevision = 0;
  private aclRevision = 0;
  private lastAcceptedAclSignature: string | null = null;
  private wsFilterSentForRevision = false;
  private hasOpenedSocketOnce = false;
  private wsSnapshotGeneration = 0;
  private sessionResetEpoch = 0;
  private httpSnapshotAbort: AbortController | null = null;
  private sentProjectFilter = false;
  private hasExplicitMutedFilter = hasStoredMutedServerFilter(null);
  private pinnedBrainsPayload: SyncedPreferencePayload<GlobalTaskPinnedBrain[]> | null = readLocalPinnedBrainsPayload();
  private pinnedLocalWriteSeq = 0;
  private pinnedSyncEpoch = 0;
  private pinnedSaveEpoch = 0;
  private pinnedSyncInFlight = false;
  private pinnedSyncQueued = false;
  private pinnedSaveInFlight = false;
  private pinnedSaveQueued = false;
  private syncAbortController: AbortController | null = null;
  private syncListenersAttached = false;
  private state: GlobalTaskModeState = this.createInitialState();

  private createInitialState(): GlobalTaskModeState {
    return {
      connected: false,
      connecting: false,
      loading: false,
      error: null,
      snapshotSeq: 0,
      tasks: [],
      brains: [],
      servers: [],
      stats: null,
      mutedServerIds: loadMutedServerIds(),
      mutedProjectKeys: loadMutedProjectKeys(),
      pinnedBrains: this.pinnedBrainsPayload?.v ?? [],
      recentBrains: loadRecentBrains(),
      latestBrainTexts: {},
      lastSyncedAt: null,
    };
  }

  getState(): GlobalTaskModeState {
    return this.state;
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeBrainText(listener: BrainTextListener): () => void {
    this.brainTextListeners.add(listener);
    return () => {
      this.brainTextListeners.delete(listener);
    };
  }

  subscribeNotifications(listener: NotificationListener): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  subscribeAskAnswerResolved(listener: AskAnswerResolvedListener): () => void {
    this.askAnswerResolvedListeners.add(listener);
    return () => {
      this.askAnswerResolvedListeners.delete(listener);
    };
  }

  allocateCloudDocEditorGeneration(): number {
    this.nextCloudDocEditorGeneration += 1;
    return this.nextCloudDocEditorGeneration;
  }

  private pickPreferredCloudDocEntry(
    entries: Set<{ meta: CloudDocSubscriptionMeta; listener: CloudDocEventListener }>,
  ): { meta: CloudDocSubscriptionMeta; listener: CloudDocEventListener } | undefined {
    const list = [...entries];
    return (
      [...list].reverse().find(
        (e) => e.meta.mode === 'edit' && Boolean(e.meta.editorRoomId) && typeof e.meta.editorGeneration === 'number',
      )
      ?? [...list].reverse().find((e) => e.meta.mode === 'edit' && Boolean(e.meta.editorRoomId))
      ?? [...list].reverse().find((e) => e.meta.mode === 'edit')
      ?? list[list.length - 1]
    );
  }

  private syncActiveCloudDocEntry(
    docId: string,
    entry: { meta: CloudDocSubscriptionMeta; listener: CloudDocEventListener },
  ): void {
    this.activeCloudDocServerEntry.set(docId, entry);
    this.sendDocSubscribeFrame(docId, entry.meta);
  }

  subscribeCloudDoc(
    docId: string,
    meta: CloudDocSubscriptionMeta,
    listener: CloudDocEventListener,
  ): () => void {
    const cleanDocId = docId.trim();
    if (!cleanDocId) return () => {};
    let entries = this.cloudDocSubscriptions.get(cleanDocId);
    if (!entries) {
      entries = new Set();
      this.cloudDocSubscriptions.set(cleanDocId, entries);
    }
    const cleanMeta = Object.fromEntries(
      Object.entries(meta).filter(([, v]) => v !== undefined),
    ) as CloudDocSubscriptionMeta;
    const pending = this.pendingCloudDocMeta.get(cleanDocId);
    const matchesPendingMount = !pending
      || !pending.editorMountId
      || !cleanMeta.editorMountId
      || pending.editorMountId === cleanMeta.editorMountId;
    const mergedMeta: CloudDocSubscriptionMeta = {
      ...(matchesPendingMount ? (pending ?? {}) : {}),
      ...cleanMeta,
    };
    if (matchesPendingMount) {
      this.pendingCloudDocMeta.delete(cleanDocId);
    }
    const entry = { meta: mergedMeta, listener };
    entries.add(entry);
    const releaseAcquire = this.acquire();
    const preferred = this.pickPreferredCloudDocEntry(entries);
    if (preferred === entry || !this.activeCloudDocServerEntry.has(cleanDocId)) {
      if (preferred) {
        this.syncActiveCloudDocEntry(cleanDocId, preferred);
      }
    }
    let cleanedUp = false;
    return () => {
      if (cleanedUp) return;
      cleanedUp = true;
      const set = this.cloudDocSubscriptions.get(cleanDocId);
      if (set) {
        const wasServerTarget = this.activeCloudDocServerEntry.get(cleanDocId) === entry;
        set.delete(entry);
        if (set.size === 0) {
          this.cloudDocSubscriptions.delete(cleanDocId);
          this.pendingCloudDocMeta.delete(cleanDocId);
          this.activeCloudDocServerEntry.delete(cleanDocId);
          this.sendDocUnsubscribeFrame(cleanDocId);
        } else if (wasServerTarget) {
          const fallbackEntry = this.pickPreferredCloudDocEntry(set);
          if (fallbackEntry) {
            this.syncActiveCloudDocEntry(cleanDocId, fallbackEntry);
          } else {
            this.activeCloudDocServerEntry.delete(cleanDocId);
          }
        }
      }
      releaseAcquire();
    };
  }

  updateCloudDocSubscriptionMeta(docId: string, meta: CloudDocSubscriptionMeta): void {
    const cleanDocId = docId.trim();
    if (!cleanDocId) return;
    const patch = Object.fromEntries(
      Object.entries(meta).filter(([, v]) => v !== undefined),
    ) as CloudDocSubscriptionMeta;
    const entries = this.cloudDocSubscriptions.get(cleanDocId);
    if (!entries || entries.size === 0) {
      const prev = this.pendingCloudDocMeta.get(cleanDocId);
      const samePendingMount = !prev
        || !prev.editorMountId
        || !patch.editorMountId
        || prev.editorMountId === patch.editorMountId;
      this.pendingCloudDocMeta.set(cleanDocId, {
        ...(samePendingMount ? (prev ?? {}) : {}),
        ...patch,
      });
      return;
    }
    const targetEntries = patch.editorMountId
      ? [...entries].filter((entry) => entry.meta.editorMountId === patch.editorMountId)
      : [...entries];
    if (targetEntries.length === 0) {
      const prev = this.pendingCloudDocMeta.get(cleanDocId);
      const samePendingMount = !prev
        || !prev.editorMountId
        || !patch.editorMountId
        || prev.editorMountId === patch.editorMountId;
      this.pendingCloudDocMeta.set(cleanDocId, {
        ...(samePendingMount ? (prev ?? {}) : {}),
        ...patch,
      });
      return;
    }
    for (const entry of targetEntries) {
      entry.meta = { ...entry.meta, ...patch };
    }
    const preferred = this.pickPreferredCloudDocEntry(entries);
    const updatedTarget = targetEntries[targetEntries.length - 1]!;
    if (preferred === updatedTarget || this.activeCloudDocServerEntry.get(cleanDocId) === updatedTarget) {
      this.syncActiveCloudDocEntry(cleanDocId, updatedTarget);
    }
  }

  private sendDocSubscribeFrame(docId: string, meta: CloudDocSubscriptionMeta): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
        docId,
        ...(meta.editorGeneration !== undefined ? { editorGeneration: meta.editorGeneration } : {}),
        ...(meta.editorSessionKey !== undefined ? { editorSessionKey: meta.editorSessionKey } : {}),
        ...(meta.editorSessionToken !== undefined ? { editorSessionToken: meta.editorSessionToken } : {}),
        ...(meta.engine !== undefined ? { engine: meta.engine } : {}),
        ...(meta.mode !== undefined ? { mode: meta.mode } : {}),
      }));
    } catch {
      // Close/reconnect resends active subscriptions cleanly.
    }
  }

  private sendDocUnsubscribeFrame(docId: string, editorSessionToken?: string, collaboraSaving = false): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_UNSUBSCRIBE,
        docId,
        ...(editorSessionToken ? { releaseSession: true, editorSessionToken } : {}),
        ...(collaboraSaving ? { collaboraSaving: true } : {}),
      }));
    } catch {
      // Ignore send errors on closing socket.
    }
  }

  releaseCloudDocEditorSession(docId: string, editorSessionToken: string, collaboraSaving = false): void {
    this.sendDocUnsubscribeFrame(docId, editorSessionToken, collaboraSaving);
  }

  sendCloudDocLiveAck(payload: {
    docId: string;
    opId: string;
    editorGeneration: number;
    applied: boolean;
    reason?: string;
  }): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
        docId: payload.docId,
        opId: payload.opId,
        editorGeneration: payload.editorGeneration,
        applied: payload.applied,
        ...(payload.reason ? { reason: payload.reason } : {}),
      }));
      return true;
    } catch {
      return false;
    }
  }

  acquire(): () => void {
    this.activeConsumerCount += 1;
    if (this.activeConsumerCount === 1) {
      void this.start();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeConsumerCount = Math.max(0, this.activeConsumerCount - 1);
      if (this.activeConsumerCount === 0) {
        this.stop();
      }
    };
  }

  getLatestBrainText(serverId: string, sessionName: string): GlobalTaskBrainTextEvent | undefined {
    return this.state.latestBrainTexts[brainKey(serverId, sessionName)];
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(this.state);
      } catch {
        // Never allow one subscriber failure to break store delivery.
      }
    }
  }

  private setState(partial: Partial<GlobalTaskModeState>): void {
    this.state = { ...this.state, ...partial };
    this.emit();
  }

  private readonly handleWindowWake = (): void => {
    if (!this.running) return;
    void this.syncPinnedBrainsFromServer();
  };

  private readonly handleVisibilityChange = (): void => {
    if (!this.running || typeof document === 'undefined' || document.visibilityState !== 'visible') return;
    void this.syncPinnedBrainsFromServer();
  };

  private readonly handleStorageEvent = (event: StorageEvent): void => {
    const pinnedKey = pinnedBrainsStorageKeyForScope(this.authScopeKey);
    if (!this.running || event.key !== pinnedKey) return;
    const incoming = parsePinnedBrainsLocalValue(event.newValue);
    const local = this.readLatestPinnedPayload();
    if (incoming && (!local || incoming.t >= local.t)) {
      this.pinnedLocalWriteSeq += 1;
      this.applySyncedPinnedPayload(incoming, false);
    } else if (local && incoming && incoming.t < local.t) {
      writeStorageJson(pinnedKey, local);
    }
  };

  private attachSyncListeners(): void {
    if (this.syncListenersAttached) return;
    this.syncListenersAttached = true;
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', this.handleWindowWake);
      window.addEventListener('online', this.handleWindowWake);
      window.addEventListener('storage', this.handleStorageEvent);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  private detachSyncListeners(): void {
    if (!this.syncListenersAttached) return;
    this.syncListenersAttached = false;
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', this.handleWindowWake);
      window.removeEventListener('online', this.handleWindowWake);
      window.removeEventListener('storage', this.handleStorageEvent);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  private readLatestPinnedPayload(): SyncedPreferencePayload<GlobalTaskPinnedBrain[]> | null {
    const disk = readLocalPinnedBrainsPayload(this.authScopeKey);
    const memory = this.pinnedBrainsPayload;
    return disk && (!memory || disk.t > memory.t) ? disk : memory;
  }

  private applySyncedPinnedPayload(payload: SyncedPreferencePayload<GlobalTaskPinnedBrain[]>, writeDisk: boolean): void {
    this.pinnedBrainsPayload = payload;
    if (writeDisk) {
      writeStorageJson(pinnedBrainsStorageKeyForScope(this.authScopeKey), payload);
    }
    if (!samePinnedBrains(this.state.pinnedBrains, payload.v)) {
      this.setState({ pinnedBrains: payload.v });
    }
  }

  private pinnedSaveToken = 0;
  private pinnedSyncToken = 0;

  private async flushPinnedSaveQueue(): Promise<void> {
    if (this.pinnedSaveInFlight) {
      this.pinnedSaveQueued = true;
      return;
    }
    this.pinnedSaveInFlight = true;
    const loopEpoch = this.pinnedSaveEpoch;
    const myToken = ++this.pinnedSaveToken;
    try {
      do {
        this.pinnedSaveQueued = false;
        const payload = this.pinnedBrainsPayload;
        if (!payload || this.pinnedSaveEpoch !== loopEpoch) break;
        try {
          await saveUserPref(GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY, JSON.stringify(payload));
        } catch {
          // Preserve local payload; subsequent lifecycle sync reconciles when reachable.
        }
      } while (this.pinnedSaveQueued && this.pinnedSaveEpoch === loopEpoch);
    } finally {
      if (this.pinnedSaveToken === myToken) {
        this.pinnedSaveInFlight = false;
      }
    }
  }

  async syncPinnedBrainsFromServer(): Promise<void> {
    if (this.pinnedSyncInFlight) {
      this.pinnedSyncQueued = true;
      return;
    }
    this.pinnedSyncInFlight = true;
    const loopEpoch = this.pinnedSyncEpoch;
    const myToken = ++this.pinnedSyncToken;
    try {
      do {
        this.pinnedSyncQueued = false;
        const writeSeqAtStart = this.pinnedLocalWriteSeq;
        const signal = this.syncAbortController?.signal;
        if (signal?.aborted) break;
        try {
          const raw = await getUserPref(GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY, { strict: true, signal });
          if (this.pinnedSyncEpoch !== loopEpoch || signal?.aborted) break;
          // If a local toggle occurred while GET was in flight, never overwrite it with the stale response.
          if (this.pinnedLocalWriteSeq !== writeSeqAtStart) continue;

          if (raw !== null) {
            const remote = parsePinnedBrainsEnvelope(raw);
            if (!remote) continue;
            const local = this.readLatestPinnedPayload();
            if (!local || remote.t >= local.t) {
              this.applySyncedPinnedPayload(remote, true);
            } else {
              await this.flushPinnedSaveQueue();
            }
          } else {
            const local = this.readLatestPinnedPayload();
            if (local) {
              this.applySyncedPinnedPayload(local, true);
              await this.flushPinnedSaveQueue();
            }
          }
        } catch {
          // Transient read failure is never treated as missing preference.
        }
      } while (this.pinnedSyncQueued && this.pinnedSyncEpoch === loopEpoch);
    } finally {
      if (this.pinnedSyncToken === myToken) {
        this.pinnedSyncInFlight = false;
      }
    }
  }

  async start(): Promise<void> {
    if (this.running && (this.ws || this.state.connecting || this.reconnectTimer)) {
      return;
    }
    this.running = true;
    if (!this.syncAbortController || this.syncAbortController.signal.aborted) {
      this.syncAbortController = new AbortController();
    }
    this.attachSyncListeners();
    void this.syncPinnedBrainsFromServer();
    await this.connectOnce();
  }

  stop(): void {
    this.running = false;
    this.connectionGeneration += 1;
    this.sessionResetEpoch += 1;
    this.pinnedSyncEpoch += 1;
    this.pinnedSyncToken += 1;
    this.pinnedSyncInFlight = false;
    this.pinnedSyncQueued = false;
    this.detachSyncListeners();
    if (this.httpSnapshotAbort) {
      this.httpSnapshotAbort.abort();
      this.httpSnapshotAbort = null;
    }
    if (this.syncAbortController) {
      this.syncAbortController.abort();
      this.syncAbortController = null;
    }
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    this.wsFilterSentForRevision = false;
    this.hasOpenedSocketOnce = false;
    if (ws) {
      try { ws.close(1000, 'global task mode stopped'); } catch { /* ignore */ }
    }
    this.setState({ connected: false, connecting: false, loading: false });
  }

  refresh(): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.REFRESH }));
        return;
      } catch {
        // Fall through to HTTP snapshot fallback.
      }
    }
    void this.fetchSnapshotHttp();
  }

  async fetchSnapshotHttp(): Promise<GlobalTaskSnapshotResponse> {
    const search = new URLSearchParams();
    if (this.state.mutedServerIds.length > 0) {
      search.set('mutedServerIds', this.state.mutedServerIds.join(','));
    }
    if (this.state.mutedProjectKeys.length > 0) {
      search.set('mutedProjectKeys', JSON.stringify(this.state.mutedProjectKeys));
    }
    const qs = search.toString();
    const capturedFilterRev = this.filterRevision;
    const capturedAclRev = this.aclRevision;
    const capturedHadPriorAcl = this.lastAcceptedAclSignature !== null;
    const capturedAuthScope = this.authScopeKey;
    const capturedWsSnapGen = this.wsSnapshotGeneration;
    const capturedResetEpoch = this.sessionResetEpoch;
    const capturedBrainStateSeq = this.brainStateEventSeq;
    if (this.httpSnapshotAbort) {
      this.httpSnapshotAbort.abort();
    }
    const controller = new AbortController();
    this.httpSnapshotAbort = controller;
    try {
      const snapshot = await apiFetch<GlobalTaskSnapshotResponse>(
        `${GLOBAL_TASK_SNAPSHOT_PATH}${qs ? `?${qs}` : ''}`,
        { signal: controller.signal },
      );
      if (
        controller.signal.aborted
        || this.filterRevision !== capturedFilterRev
        || this.aclRevision !== capturedAclRev
        || this.authScopeKey !== capturedAuthScope
        || this.wsSnapshotGeneration !== capturedWsSnapGen
        || this.sessionResetEpoch !== capturedResetEpoch
      ) {
        return snapshot;
      }
      if (!capturedHadPriorAcl && this.lastAcceptedAclSignature !== null) {
        const incomingAclSig = buildSnapshotAclSignature(snapshot, new Set(this.state.mutedServerIds));
        if (incomingAclSig !== this.lastAcceptedAclSignature) {
          this.setState({ stats: null });
          if (this.httpSnapshotAbort === controller) {
            this.httpSnapshotAbort = null;
          }
          if (!this.wsFilterSentForRevision && (this.running || this.activeConsumerCount > 0)) {
            void this.fetchSnapshotHttp().catch(() => {});
          }
          return snapshot;
        }
      }
      this.applySnapshot(snapshot, { httpStartBrainSeq: capturedBrainStateSeq });
      return snapshot;
    } finally {
      if (this.httpSnapshotAbort === controller) {
        this.httpSnapshotAbort = null;
      }
    }
  }

  hasExplicitMutedServerFilter(): boolean {
    return this.hasExplicitMutedFilter || hasStoredMutedServerFilter(this.authScopeKey);
  }

  private sendFilterFrame(mutedServerIds: readonly string[], mutedProjectKeys: readonly string[]): boolean {
    const includeProjects = mutedProjectKeys.length > 0 || this.sentProjectFilter;
    if (mutedProjectKeys.length > 0) {
      this.sentProjectFilter = true;
    } else if (includeProjects) {
      this.sentProjectFilter = false;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({
          type: GLOBAL_TASK_MODE_MSG.SET_FILTER,
          mutedServerIds,
          ...(includeProjects ? { mutedProjectKeys } : {}),
        }));
        this.wsFilterSentForRevision = true;
        return true;
      } catch {
        this.wsFilterSentForRevision = false;
        return false;
      }
    }
    this.wsFilterSentForRevision = false;
    return false;
  }

  private syncFilterWithFallback(): void {
    const sent = this.sendFilterFrame(this.state.mutedServerIds, this.state.mutedProjectKeys);
    if (!sent && (this.running || this.activeConsumerCount > 0)) {
      void this.fetchSnapshotHttp().catch(() => {});
    }
  }

  setAuthScope(scope: GlobalTaskModeAuthScope | null, options?: { sync?: boolean }): void {
    const prevScopeKey = this.authScopeKey;
    const nextScopeKey = buildStoreAuthScopeKey(scope);
    if (nextScopeKey === prevScopeKey) return;
    if (prevScopeKey !== null) {
      // Logout (A -> null), account switch (A -> B), or signed-in origin switch
      // (origin1|A -> origin2|A): clear previous scope's pinned/recent storage
      // while preserving muted server/project filters per P0-6.
      clearPinnedAndRecentStorageForScope(prevScopeKey);
    }
    this.authScopeKey = nextScopeKey;
    this.pinnedLocalWriteSeq += 1;
    this.pinnedSaveEpoch += 1;
    this.pinnedSaveToken += 1;
    this.pinnedSaveInFlight = false;
    this.pinnedSaveQueued = false;
    this.seenBrainEventIds.clear();
    this.seenNotificationEventIds.clear();
    this.brainStateEventSeq = 0;
    this.brainStateEvents.clear();
    this.brainTextOrder = [];
    this.filterRevision += 1;
    this.aclRevision += 1;
    this.lastAcceptedAclSignature = null;
    this.wsFilterSentForRevision = false;
    this.wsSnapshotGeneration += 1;
    if (this.httpSnapshotAbort) {
      this.httpSnapshotAbort.abort();
      this.httpSnapshotAbort = null;
    }
    if (nextScopeKey) {
      migrateLegacyMutedFiltersToScope(nextScopeKey);
      this.hasExplicitMutedFilter = hasStoredMutedServerFilter(nextScopeKey);
      const nextMutedServers = loadMutedServerIds(nextScopeKey);
      const nextMutedProjects = loadMutedProjectKeys(nextScopeKey);
      const nextPinnedPayload = readLocalPinnedBrainsPayload(nextScopeKey);
      this.pinnedBrainsPayload = nextPinnedPayload;
      const nextRecentBrains = loadRecentBrains(nextScopeKey);
      this.setState({
        tasks: [],
        brains: [],
        servers: [],
        stats: null,
        latestBrainTexts: {},
        lastSyncedAt: null,
        snapshotSeq: 0,
        mutedServerIds: nextMutedServers,
        mutedProjectKeys: nextMutedProjects,
        pinnedBrains: nextPinnedPayload?.v ?? [],
        recentBrains: nextRecentBrains,
      });
      if (options?.sync !== false) {
        this.syncFilterWithFallback();
      }
    } else {
      this.hasExplicitMutedFilter = hasStoredMutedServerFilter(null);
      const nextMutedServers = loadMutedServerIds(null);
      const nextMutedProjects = loadMutedProjectKeys(null);
      this.pinnedBrainsPayload = null;
      this.setState({
        tasks: [],
        brains: [],
        servers: [],
        stats: null,
        latestBrainTexts: {},
        lastSyncedAt: null,
        snapshotSeq: 0,
        mutedServerIds: nextMutedServers,
        mutedProjectKeys: nextMutedProjects,
        pinnedBrains: [],
        recentBrains: [],
      });
    }
  }

  private applyMutedFilterState(nextMuted: string[]): void {
    const mutedSet = new Set(nextMuted);

    const nextLatestBrainTexts: Record<string, GlobalTaskBrainTextEvent> = {};
    for (const [key, event] of Object.entries(this.state.latestBrainTexts)) {
      if (!mutedSet.has(event.serverId)) nextLatestBrainTexts[key] = event;
    }

    this.setState({
      mutedServerIds: nextMuted,
      tasks: this.state.tasks.filter((t) => !mutedSet.has(t.serverId)),
      brains: this.state.brains.filter((b) => !mutedSet.has(b.serverId)),
      latestBrainTexts: nextLatestBrainTexts,
    });

    this.syncFilterWithFallback();
  }

  setMutedServerIds(mutedServerIds: readonly string[]): void {
    const nextMuted = [...new Set(mutedServerIds.map((id) => id.trim()).filter(Boolean))];
    this.hasExplicitMutedFilter = true;
    this.filterRevision += 1;
    this.wsFilterSentForRevision = false;
    writeStorageJson(mutedServersStorageKeyForScope(this.authScopeKey), nextMuted);
    this.applyMutedFilterState(nextMuted);
  }

  /**
   * Apply a computed default server filter without persisting an explicit user preference.
   * Returns true if the active filter changed.
   */
  applyDefaultMutedServerIds(mutedServerIds: readonly string[]): boolean {
    if (this.hasExplicitMutedServerFilter()) return false;
    const nextMuted = [...new Set(mutedServerIds.map((id) => id.trim()).filter(Boolean))];
    const currentSet = new Set(this.state.mutedServerIds);
    if (nextMuted.length === currentSet.size && nextMuted.every((id) => currentSet.has(id))) {
      return false;
    }
    this.filterRevision += 1;
    this.wsFilterSentForRevision = false;
    this.applyMutedFilterState(nextMuted);
    return true;
  }

  toggleMutedServer(serverId: string): void {
    const trimmed = serverId.trim();
    if (!trimmed) return;
    const exists = this.state.mutedServerIds.includes(trimmed);
    const next = exists
      ? this.state.mutedServerIds.filter((id) => id !== trimmed)
      : [...this.state.mutedServerIds, trimmed];
    this.setMutedServerIds(next);
  }

  unmuteServers(serverIds: readonly string[]): boolean {
    const toUnmute = new Set(serverIds.map((id) => id.trim()).filter(Boolean));
    if (toUnmute.size === 0) return false;
    const next = this.state.mutedServerIds.filter((id) => !toUnmute.has(id));
    if (next.length === this.state.mutedServerIds.length) return false;
    this.setMutedServerIds(next);
    return true;
  }

  setMutedProjectKeys(projectKeys: readonly string[]): void {
    const nextMuted = [...new Set(projectKeys.map((key) => key.trim()).filter(Boolean))];
    this.filterRevision += 1;
    this.wsFilterSentForRevision = false;
    writeStorageJson(mutedProjectsStorageKeyForScope(this.authScopeKey), nextMuted);
    this.setState({
      mutedProjectKeys: nextMuted,
    });
    this.syncFilterWithFallback();
  }

  toggleMutedProject(projectKey: string): void {
    const trimmed = projectKey.trim();
    if (!trimmed) return;
    const exists = this.state.mutedProjectKeys.includes(trimmed);
    const next = exists
      ? this.state.mutedProjectKeys.filter((k) => k !== trimmed)
      : [...this.state.mutedProjectKeys, trimmed];
    this.setMutedProjectKeys(next);
  }

  toggleMutedGroup(groupId: string): void {
    const trimmed = groupId.trim();
    if (!trimmed) return;
    const groupIds = resolveDescendantGroupIds(this.state.servers, trimmed);
    const groupServerIds = this.state.servers
      .filter((s) => s.groupId && groupIds.has(s.groupId.trim()))
      .map((s) => s.id);
    if (groupServerIds.length === 0) return;
    const mutedSet = new Set(this.state.mutedServerIds);
    const allEnabled = groupServerIds.every((id) => !mutedSet.has(id));
    if (allEnabled) {
      for (const id of groupServerIds) mutedSet.add(id);
    } else {
      for (const id of groupServerIds) mutedSet.delete(id);
    }
    this.setMutedServerIds([...mutedSet]);
  }

  togglePinnedBrain(entry: GlobalTaskPinnedBrain): void {
    const serverId = entry.serverId.trim();
    const sessionName = entry.sessionName.trim();
    if (!serverId || !sessionName) return;
    const key = brainKey(serverId, sessionName);
    const exists = this.state.pinnedBrains.some((p) => brainKey(p.serverId, p.sessionName) === key);
    const normalizedLabel = normalizeStoredSessionLabel(entry.label, entry.projectName, sessionName);
    const next = exists
      ? this.state.pinnedBrains.filter((p) => brainKey(p.serverId, p.sessionName) !== key)
      : [
        ...this.state.pinnedBrains,
        {
          serverId,
          sessionName,
          ...(normalizedLabel ? { label: normalizedLabel } : {}),
          ...(entry.projectName ? { projectName: entry.projectName } : {}),
        },
      ];
    const prevPayload = this.readLatestPinnedPayload();
    const payload: SyncedPreferencePayload<GlobalTaskPinnedBrain[]> = {
      v: next,
      t: Math.max(Date.now(), (prevPayload?.t ?? 0) + 1),
    };
    this.pinnedLocalWriteSeq += 1;
    this.pinnedBrainsPayload = payload;
    writeStorageJson(pinnedBrainsStorageKeyForScope(this.authScopeKey), payload);
    this.setState({ pinnedBrains: next });
    void this.flushPinnedSaveQueue();
  }

  recordRecentBrain(entry: Omit<GlobalTaskRecentBrain, 'lastUsedAt'> & { lastUsedAt?: number }): void {
    const serverId = entry.serverId.trim();
    const sessionName = entry.sessionName.trim();
    if (!serverId || !sessionName) return;
    const key = brainKey(serverId, sessionName);
    const normalizedLabel = normalizeStoredSessionLabel(entry.label, entry.projectName, sessionName);
    const nextEntry: GlobalTaskRecentBrain = {
      serverId,
      sessionName,
      lastUsedAt: entry.lastUsedAt ?? Date.now(),
      ...(normalizedLabel ? { label: normalizedLabel } : {}),
      ...(entry.projectName ? { projectName: entry.projectName } : {}),
    };
    const next = [
      nextEntry,
      ...this.state.recentBrains.filter((r) => brainKey(r.serverId, r.sessionName) !== key),
    ].slice(0, MAX_RECENT_BRAINS);
    writeStorageJson(recentBrainsStorageKeyForScope(this.authScopeKey), next);
    this.setState({ recentBrains: next });
  }

  async sendGlobalBrainMessage(input: SendGlobalBrainMessageInput): Promise<void> {
    const serverId = input.serverId.trim();
    const sessionName = input.sessionName.trim();
    const body = input.text.trim();
    if (!serverId || !sessionName) {
      throw new Error('serverId and sessionName are required');
    }
    if (!body) {
      throw new Error('message text is required');
    }
    // Resolve aliases and machine markers strictly against raw user body BEFORE
    // wrapping with `taskTitle` so quoted headers never expand markers out of band.
    const resolvedExtra: Record<string, unknown> = {
      ...(input.aliases ? buildAliasSendExtra(body, input.aliases) : {}),
      ...(input.machines ? buildMachineSendExtra(body, input.machines) : {}),
      ...(input.extra ?? {}),
    };

    const finalText = input.taskTitle?.trim()
      ? formatTaskReplyMessage(input.taskTitle, body, input.locale)
      : body;

    const payload: Record<string, unknown> = {
      ...(Object.keys(resolvedExtra).length > 0 ? resolvedExtra : {}),
      sessionName,
      text: finalText,
      commandId: makeCommandId(),
      deliveryMode: SESSION_SEND_DELIVERY_MODES.APPEND,
    };

    await sendSessionViaHttp(serverId, payload, { accountUserId: null });

    this.recordRecentBrain({
      serverId,
      sessionName,
      label: input.label,
      projectName: input.projectName,
    });
  }

  async closeTaskPair(input: {
    serverId: string;
    taskId: string;
    action: TaskPairCloseAction;
    force?: boolean;
  }): Promise<TaskPairCloseResponse> {
    const serverId = input.serverId.trim();
    const taskId = input.taskId.trim();
    if (!serverId || !taskId) {
      return { ok: false, error: TASK_PAIR_CLOSE_ERROR.INVALID_REQUEST };
    }
    const result = await closeServerTaskPair(serverId, taskId, {
      action: input.action,
      ...(input.force !== undefined ? { force: input.force } : {}),
    });
    if (result.ok && result.status) {
      const targetKey = taskKey(serverId, taskId);
      const updatedAt = typeof result.updatedAt === 'number' && Number.isFinite(result.updatedAt)
        ? result.updatedAt
        : Date.now();
      const nextTasks = sortGlobalTaskCards(
        this.state.tasks.map((row) => {
          if (taskKey(row.serverId, row.taskId) !== targetKey) return row;
          const nextStatus = result.status!;
          const nextFlags = result.effect === 'forced' && !row.flags.includes('unaudited')
            ? row.flags
            : row.flags;
          return {
            ...row,
            status: nextStatus,
            flags: nextFlags,
            isTerminal: isGlobalTaskTerminalStatus(nextStatus),
            needsAttention: isGlobalTaskAttentionNeeded(nextStatus, nextFlags),
            updatedAt,
            ...(result.endedAt !== undefined ? { endedAt: result.endedAt } : isGlobalTaskTerminalStatus(nextStatus) ? { endedAt: updatedAt } : {}),
          };
        }),
      );
      this.setState({ tasks: nextTasks, lastSyncedAt: Date.now() });
    }
    return result;
  }

  clearSessionState(): void {
    this.activeConsumerCount = 0;
    this.stop();
    this.pinnedLocalWriteSeq += 1;
    this.pinnedSaveEpoch += 1;
    this.pinnedSaveToken += 1;
    this.pinnedSaveInFlight = false;
    this.pinnedSaveQueued = false;
    this.pinnedBrainsPayload = null;
    this.seenBrainEventIds.clear();
    this.seenNotificationEventIds.clear();
    this.brainStateEventSeq = 0;
    this.brainStateEvents.clear();
    this.cloudDocSubscriptions.clear();
    this.pendingCloudDocMeta.clear();
    this.activeCloudDocServerEntry.clear();
    this.nextCloudDocEditorGeneration = 0;
    this.brainTextOrder = [];
    this.filterRevision += 1;
    this.aclRevision += 1;
    this.lastAcceptedAclSignature = null;
    this.wsFilterSentForRevision = false;
    this.wsSnapshotGeneration += 1;
    this.hasExplicitMutedFilter = false;
    this.sentProjectFilter = false;
    const hadAuthScope = this.authScopeKey !== null;
    const prevScopeKey = this.authScopeKey;
    this.authScopeKey = null;
    try {
      if (typeof localStorage !== 'undefined' && !hadAuthScope) {
        localStorage.removeItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY);
        localStorage.removeItem(GLOBAL_TASK_MUTED_PROJECTS_STORAGE_KEY);
      }
    } catch {
      // ignore storage errors
    }
    clearPinnedAndRecentStorageForScope(prevScopeKey);
    this.state = {
      connected: false,
      connecting: false,
      loading: false,
      error: null,
      snapshotSeq: 0,
      tasks: [],
      brains: [],
      servers: [],
      stats: null,
      mutedServerIds: [],
      mutedProjectKeys: [],
      pinnedBrains: [],
      recentBrains: [],
      latestBrainTexts: {},
      lastSyncedAt: null,
    };
    this.emit();
  }

  clearPinnedAndRecentState(): void {
    this.pinnedLocalWriteSeq += 1;
    this.pinnedSaveEpoch += 1;
    this.pinnedSaveToken += 1;
    this.pinnedSaveInFlight = false;
    this.pinnedSaveQueued = false;
    this.pinnedBrainsPayload = null;
    clearPinnedAndRecentStorageForScope(this.authScopeKey);
    if (this.state.pinnedBrains.length === 0 && this.state.recentBrains.length === 0) return;
    this.setState({
      pinnedBrains: [],
      recentBrains: [],
    });
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private async connectOnce(): Promise<void> {
    if (!this.running) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const gen = ++this.connectionGeneration;
    this.setState({ connecting: true, loading: this.state.lastSyncedAt == null, error: null });

    let ticket: string;
    try {
      const res = await apiFetch<{ ticket: string }>(GLOBAL_TASK_TICKET_PATH, { method: 'POST' });
      ticket = res.ticket;
    } catch (err) {
      if (!this.running || gen !== this.connectionGeneration) return;
      const message = err instanceof Error ? err.message : 'ws_ticket_failed';
      this.setState({ connecting: false, loading: false, error: message });
      if (err instanceof ApiError && err.status === 401) {
        return;
      }
      this.scheduleReconnect(gen);
      return;
    }

    if (!this.running || gen !== this.connectionGeneration) return;

    const wsBase = getApiBaseUrl().replace(/^http/, 'ws').replace(/\/$/, '');
    const wsUrl = `${wsBase}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(ticket)}`;

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      this.setState({
        connecting: false,
        loading: false,
        error: err instanceof Error ? err.message : 'ws_construct_failed',
      });
      this.scheduleReconnect(gen);
      return;
    }

    this.ws = ws;

    ws.addEventListener('open', () => {
      if (!this.running || this.ws !== ws || gen !== this.connectionGeneration) {
        try { ws.close(1000, 'stale socket'); } catch { /* ignore */ }
        return;
      }
      const isReconnect = this.hasOpenedSocketOnce;
      this.hasOpenedSocketOnce = true;
      this.reconnectAttempts = 0;
      this.wsFilterSentForRevision = false;
      this.setState({ connected: true, connecting: false, error: null });
      notifyQuickDataReconnect({ isReconnect });
      notifyRecentTopicsReconnect({ isReconnect });
      this.syncFilterWithFallback();
      for (const [docId, entries] of this.cloudDocSubscriptions.entries()) {
        const preferred = this.pickPreferredCloudDocEntry(entries);
        if (preferred) {
          this.syncActiveCloudDocEntry(docId, preferred);
        }
      }
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        try { ws.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.PING })); } catch { /* ignore */ }
      }, PING_INTERVAL_MS);
    });

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws || gen !== this.connectionGeneration) return;
      let frame: GlobalTaskServerFrame;
      try {
        frame = JSON.parse(String((ev as MessageEvent).data)) as GlobalTaskServerFrame;
      } catch {
        return;
      }
      this.handleServerFrame(frame);
    });

    ws.addEventListener('close', (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.wsFilterSentForRevision = false;
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.setState({ connected: false, connecting: false, loading: false });
      const closeCode = typeof (ev as CloseEvent)?.code === 'number' ? (ev as CloseEvent).code : 0;
      const closeReason = typeof (ev as CloseEvent)?.reason === 'string' ? (ev as CloseEvent).reason : '';
      if (closeCode === 4003) {
        for (const entries of [...this.cloudDocSubscriptions.values()]) {
          for (const entry of [...entries]) {
            try {
              entry.listener({ type: 'doc.closed', code: closeCode, reason: closeReason });
            } catch {
              // isolate subscriber failures
            }
          }
        }
      }
      if (this.running && gen === this.connectionGeneration) {
        this.scheduleReconnect(gen);
      }
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.setState({ error: 'websocket_error' });
    });
  }

  private scheduleReconnect(gen: number): void {
    if (!this.running || gen !== this.connectionGeneration) return;
    if (this.reconnectTimer) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_INITIAL_MS * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 10);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.running || gen !== this.connectionGeneration) return;
      void this.connectOnce();
    }, delay);
  }

  private isSessionAuthorizedForFrame(serverId: string, sessionName: string): boolean {
    if (this.state.snapshotSeq === 0) return true;
    const srv = this.state.servers.find((s) => s.id === serverId);
    if (!srv) return false;
    if (Array.isArray(srv.allowedBrainSessions)) {
      return srv.allowedBrainSessions.includes(sessionName);
    }
    if (isGlobalTaskServerSessionScoped(srv)) {
      const bKey = brainKey(serverId, sessionName);
      return this.state.brains.some((b) => brainKey(b.serverId, b.sessionName) === bKey);
    }
    return true;
  }

  private isWsSnapshotFilterMatch(frame: GlobalTaskSnapshotResponse): boolean {
    if (frame.filterConfirmed === false) {
      if (!this.wsFilterSentForRevision || this.httpSnapshotAbort !== null) return false;
      if (this.state.mutedServerIds.length > 0 || this.state.mutedProjectKeys.length > 0) return false;
    }
    if (frame.appliedFilter) {
      if (!sameStringSet(frame.appliedFilter.mutedServerIds ?? [], this.state.mutedServerIds)) return false;
      if (!sameStringSet(frame.appliedFilter.mutedProjectKeys ?? [], this.state.mutedProjectKeys)) return false;
    }
    if (frame.filterConfirmed === undefined && frame.appliedFilter === undefined) {
      if (!this.wsFilterSentForRevision && this.httpSnapshotAbort !== null) return false;
      if (
        !this.wsFilterSentForRevision
        && (this.state.mutedServerIds.length > 0 || this.state.mutedProjectKeys.length > 0)
      ) {
        return false;
      }
    }
    return true;
  }

  private applyAclOnlyFromSnapshot(snapshot: GlobalTaskSnapshotResponse): void {
    const mutedSet = new Set(this.state.mutedServerIds);
    const mutedProjectSet = new Set(this.state.mutedProjectKeys);
    const servers = snapshot.servers ?? [];
    const allowedServerById = new Map(servers.map((s) => [s.id, s]));
    const snapshotMutedServers = new Set(snapshot.appliedFilter?.mutedServerIds ?? []);
    const snapshotMutedProjects = new Set(snapshot.appliedFilter?.mutedProjectKeys ?? []);
    const snapshotBrainsByKey = new Map<string, GlobalTaskBrainSummary>();
    const snapshotServersWithBrains = new Set<string>();
    for (const b of snapshot.brains ?? []) {
      snapshotBrainsByKey.set(brainKey(b.serverId, b.sessionName), b);
      snapshotServersWithBrains.add(b.serverId);
    }

    const isAllowedExistingSession = (serverId: string, sessionName: string): boolean => {
      const srv = allowedServerById.get(serverId);
      if (!srv) return false;
      const bKey = brainKey(serverId, sessionName);
      if (mutedSet.has(serverId) || mutedProjectSet.has(bKey)) return false;
      if (Array.isArray(srv.allowedBrainSessions)) {
        return srv.allowedBrainSessions.includes(sessionName);
      }
      if (isGlobalTaskServerSessionScoped(srv)) {
        const snapshotExcluded = snapshotMutedServers.has(serverId) || snapshotMutedProjects.has(bKey);
        if (!snapshotExcluded && !snapshotBrainsByKey.has(bKey)) {
          return false;
        }
      }
      return true;
    };

    const incomingAclSig = buildSnapshotAclSignature(snapshot, mutedSet);
    const aclChanged = this.lastAcceptedAclSignature !== null && incomingAclSig !== this.lastAcceptedAclSignature;

    const snapshotTaskByKey = new Map<string, GlobalTaskSummaryRow>();
    if (aclChanged) {
      for (const st of snapshot.tasks ?? []) {
        snapshotTaskByKey.set(taskKey(st.serverId, st.taskId), st);
      }
    }

    const nextBrains = this.state.brains
      .filter((b) => isAllowedExistingSession(b.serverId, b.sessionName))
      .map(({
        groupId: _oldGroupId,
        groupName: _oldGroupName,
        parentGroupId: _oldParentId,
        parentGroupName: _oldParentName,
        groupAncestors: _oldGroupAncestors,
        ownerLabel: _oldOwnerLabel,
        ...b
      }) => {
        const snapBrain = snapshotBrainsByKey.get(brainKey(b.serverId, b.sessionName));
        const srv = allowedServerById.get(b.serverId)!;
        const effectiveRole = snapBrain?.shareRole ?? srv.sessionRoles?.[b.sessionName] ?? srv.shareRole;
        return {
          ...b,
          serverName: srv.name,
          serverOnline: srv.online,
          ...(effectiveRole ? { shareRole: effectiveRole } : {}),
          ...(snapBrain?.accessScope ? { accessScope: snapBrain.accessScope } : srv.accessScope ? { accessScope: srv.accessScope } : {}),
          ...pickGlobalTaskGroupMetadata(srv),
        };
      });
    const allowedStateKeys = new Set(
      nextBrains
        .filter((b) => {
          const srv = allowedServerById.get(b.serverId);
          return hasDirectGlobalTaskSessionShare(srv, b.sessionName, b.accessScope);
        })
        .map((b) => brainKey(b.serverId, b.sessionName)),
    );
    for (const k of [...this.brainStateEvents.keys()]) {
      if (!allowedStateKeys.has(k)) this.brainStateEvents.delete(k);
    }

    const nextTasks = this.state.tasks
      .filter((t) => isAllowedExistingSession(t.serverId, t.brainSession))
      .map(({
        groupId: _oldGroupId,
        groupName: _oldGroupName,
        parentGroupId: _oldParentId,
        parentGroupName: _oldParentName,
        groupAncestors: _oldGroupAncestors,
        ownerLabel: _oldOwnerLabel,
        ...t
      }) => {
        const snapTask = aclChanged ? snapshotTaskByKey.get(taskKey(t.serverId, t.taskId)) : undefined;
        const snapBrain = snapshotBrainsByKey.get(brainKey(t.serverId, t.brainSession));
        const srv = allowedServerById.get(t.serverId)!;
        const effectiveRole = snapTask?.shareRole ?? snapBrain?.shareRole ?? srv.sessionRoles?.[t.brainSession] ?? srv.shareRole;
        const effectiveScope = snapTask?.accessScope ?? snapBrain?.accessScope ?? srv.accessScope;
        const groupFields = pickGlobalTaskGroupMetadata(srv);
        if (!aclChanged) {
          return {
            ...t,
            serverName: srv.name,
            serverOnline: srv.online,
            ...(effectiveRole ? { shareRole: effectiveRole } : {}),
            ...(effectiveScope ? { accessScope: effectiveScope } : {}),
            ...groupFields,
          };
        }
        const { scheduling: _oldScheduling, ...restTask } = t;
        const nextScheduling = snapTask
          ? snapTask.scheduling
          : sanitizeSchedulingOnAclNarrowing(t.scheduling);
        return {
          ...restTask,
          serverName: srv.name,
          serverOnline: srv.online,
          ...(effectiveRole ? { shareRole: effectiveRole } : {}),
          ...(effectiveScope ? { accessScope: effectiveScope } : {}),
          ...groupFields,
          ...(nextScheduling ? { scheduling: nextScheduling } : {}),
        };
      });

    const nextLatestBrainTexts: Record<string, GlobalTaskBrainTextEvent> = {};
    const nextBrainTextOrder: string[] = [];
    for (const key of this.brainTextOrder) {
      const ev = this.state.latestBrainTexts[key];
      if (!ev || !isAllowedExistingSession(ev.serverId, ev.sessionName)) continue;
      const srv = allowedServerById.get(ev.serverId)!;
      if (
        !Array.isArray(srv.allowedBrainSessions)
        && snapshotServersWithBrains.has(ev.serverId)
        && !snapshotBrainsByKey.has(key)
        && !snapshotMutedServers.has(ev.serverId)
        && !snapshotMutedProjects.has(key)
        && !nextTasks.some((t) => t.serverId === ev.serverId && t.brainSession === ev.sessionName)
      ) {
        continue;
      }
      nextLatestBrainTexts[key] = { ...ev, serverName: srv.name };
      nextBrainTextOrder.push(key);
    }
    this.brainTextOrder = nextBrainTextOrder;

    this.lastAcceptedAclSignature = incomingAclSig;
    if (aclChanged) {
      this.aclRevision += 1;
      if (this.httpSnapshotAbort) {
        this.httpSnapshotAbort.abort();
        this.httpSnapshotAbort = null;
      }
    }

    this.setState({
      servers,
      brains: nextBrains,
      tasks: nextTasks,
      latestBrainTexts: nextLatestBrainTexts,
      ...(aclChanged ? { stats: null, loading: true } : {}),
    });

    if (aclChanged) {
      this.syncFilterWithFallback();
    }
  }

  private handleServerFrame(frame: GlobalTaskServerFrame): void {
    if (!frame || typeof frame !== 'object') return;

    if (frame.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT) {
      if (this.isWsSnapshotFilterMatch(frame)) {
        this.wsSnapshotGeneration += 1;
        if (this.httpSnapshotAbort) {
          this.httpSnapshotAbort.abort();
          this.httpSnapshotAbort = null;
        }
        this.applySnapshot(frame);
      } else {
        this.applyAclOnlyFromSnapshot(frame);
      }
      return;
    }

    if (frame.type === GLOBAL_TASK_MODE_MSG.UPSERT) {
      const task = frame.task;
      if (
        !task
        || this.state.mutedServerIds.includes(task.serverId)
        || !this.isSessionAuthorizedForFrame(task.serverId, task.brainSession)
      ) {
        return;
      }
      const key = taskKey(task.serverId, task.taskId);
      const remaining = this.state.tasks.filter((item) => taskKey(item.serverId, item.taskId) !== key);
      const nextTasks = isGlobalTaskWithinSyncWindow(task)
        ? sortGlobalTaskCards([...remaining, task])
        : sortGlobalTaskCards(remaining);
      this.setState({ tasks: nextTasks, lastSyncedAt: Date.now() });
      triggerGlobalTaskRowsPrewarmIfUnlocked([task], { maxItems: 2 });
      return;
    }

    if (frame.type === GLOBAL_TASK_MODE_MSG.BRAIN_TEXT) {
      const event = frame.event;
      if (!event || !event.eventId || this.state.mutedServerIds.includes(event.serverId)) return;
      const key = brainKey(event.serverId, event.sessionName);
      if (this.state.mutedProjectKeys.includes(key)) return;
      if (!this.isSessionAuthorizedForFrame(event.serverId, event.sessionName)) return;
      if (this.seenBrainEventIds.has(event.eventId)) return;
      this.rememberBrainEventId(event.eventId);

      const nextMap = { ...this.state.latestBrainTexts, [key]: event };
      this.brainTextOrder = [...this.brainTextOrder.filter((k) => k !== key), key];
      while (this.brainTextOrder.length > MAX_BRAIN_TEXT_CACHE_ENTRIES) {
        const oldest = this.brainTextOrder.shift();
        if (oldest) delete nextMap[oldest];
      }

      this.setState({ latestBrainTexts: nextMap });
      for (const listener of [...this.brainTextListeners]) {
        try {
          listener(event);
        } catch {
          // isolate subscriber failures
        }
      }
      return;
    }

    if (frame.type === GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED) {
      const serverId = typeof frame.serverId === 'string' ? frame.serverId.trim() : '';
      const sessionName = typeof frame.sessionName === 'string' ? frame.sessionName.trim() : '';
      const toolUseId = typeof frame.toolUseId === 'string' && frame.toolUseId.trim()
        ? frame.toolUseId.trim()
        : undefined;
      const eventId = typeof frame.eventId === 'string' && frame.eventId.trim()
        ? frame.eventId.trim()
        : undefined;
      const questionEventIdHash = typeof frame.questionEventIdHash === 'string' && frame.questionEventIdHash.trim()
        ? frame.questionEventIdHash.trim()
        : undefined;
      if (!serverId || !sessionName || (!toolUseId && !eventId && !questionEventIdHash)) return;
      const normalizedFrame: GlobalTaskAskAnswerResolvedFrame = {
        type: GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED,
        serverId,
        sessionName,
        ...(toolUseId ? { toolUseId } : {}),
        ...(eventId ? { eventId } : {}),
        ...(questionEventIdHash ? { questionEventIdHash } : {}),
        ...(typeof frame.answer === 'string' ? { answer: frame.answer } : {}),
        disposition: frame.disposition === 'dismissed' ? 'dismissed' : 'answered',
        resolvedAt: typeof frame.resolvedAt === 'number' && Number.isFinite(frame.resolvedAt)
          ? frame.resolvedAt
          : Date.now(),
      };
      for (const listener of [...this.askAnswerResolvedListeners]) {
        try {
          listener(normalizedFrame);
        } catch {
          // isolate subscriber failures
        }
      }
      return;
    }

    if (frame.type === GLOBAL_TASK_MODE_MSG.NOTIFICATION) {
      const event = frame.event;
      if (!event || !event.eventId || !event.title) return;
      if (this.seenNotificationEventIds.has(event.eventId)) return;
      this.seenNotificationEventIds.add(event.eventId);
      if (this.seenNotificationEventIds.size > MAX_SEEN_BRAIN_EVENT_IDS) {
        const oldest = this.seenNotificationEventIds.values().next().value;
        if (oldest !== undefined) this.seenNotificationEventIds.delete(oldest);
      }
      for (const listener of [...this.notificationListeners]) {
        try {
          listener(event);
        } catch {
          // isolate subscriber failures
        }
      }
      return;
    }

    if (frame.type === GLOBAL_TASK_MODE_MSG.BRAIN_STATE) {
      const serverId = typeof frame.serverId === 'string' ? frame.serverId.trim() : '';
      const sessionName = typeof frame.sessionName === 'string' ? frame.sessionName.trim() : '';
      const nextState = typeof frame.state === 'string' ? frame.state.trim() : '';
      const ts = typeof frame.ts === 'number' && Number.isFinite(frame.ts) ? frame.ts : 0;
      if (!serverId || !sessionName || !nextState) return;
      if (this.state.mutedServerIds.includes(serverId)) return;
      const key = brainKey(serverId, sessionName);
      if (this.state.mutedProjectKeys.includes(key)) return;
      if (!this.isSessionAuthorizedForFrame(serverId, sessionName)) return;
      const srv = this.state.servers.find((s) => s.id === serverId);
      if (!hasDirectGlobalTaskSessionShare(srv, sessionName)) return;
      const prev = this.brainStateEvents.get(key);
      if (prev !== undefined && ts < prev.ts) return;
      this.brainStateEventSeq += 1;
      this.brainStateEvents.set(key, { state: nextState, ts, seq: this.brainStateEventSeq });

      let changed = false;
      const nextBrains = this.state.brains.map((b) => {
        if (b.serverId !== serverId || b.sessionName !== sessionName) return b;
        if (!hasDirectGlobalTaskSessionShare(srv, b.sessionName, b.accessScope)) return b;
        if (b.state === nextState) return b;
        changed = true;
        return { ...b, state: nextState };
      });
      if (changed) {
        this.setState({ brains: nextBrains });
      }
      return;
    }

    if (frame.type === GLOBAL_TASK_MODE_MSG.SERVER_STATE) {
      const { serverId, online } = frame;
      this.setState({
        servers: this.state.servers.map((s) => (s.id === serverId ? { ...s, online } : s)),
        tasks: this.state.tasks.map((t) => (t.serverId === serverId ? { ...t, serverOnline: online } : t)),
        brains: this.state.brains.map((b) => (b.serverId === serverId ? { ...b, serverOnline: online } : b)),
      });
      return;
    }

    if (frame.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK) {
      const entries = this.cloudDocSubscriptions.get(frame.docId);
      if (!entries) return;
      for (const entry of [...entries]) {
        try {
          entry.listener({
            type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK,
            docId: frame.docId,
            docVersion: frame.docVersion,
            saveSeq: frame.saveSeq,
            ...(typeof frame.editorRoomId === 'string' && frame.editorRoomId ? { editorRoomId: frame.editorRoomId } : {}),
          });
        } catch {
          // isolate subscriber failures
        }
      }
      return;
    }

    if (frame.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP) {
      const entries = this.cloudDocSubscriptions.get(frame.docId);
      const frameRoomId = typeof frame.editorRoomId === 'string' ? frame.editorRoomId.trim() : '';
      const targetEntry = entries && frameRoomId
        ? [...entries].find((entry) => {
            if (entry.meta.mode !== 'edit') return false;
            if (entry.meta.editorRoomId !== frameRoomId) return false;
            if (
              typeof entry.meta.editorGeneration !== 'number'
              || entry.meta.editorGeneration !== frame.editorGeneration
            ) {
              return false;
            }
            if (
              frame.editorSessionKey
              && entry.meta.editorSessionKey
              && entry.meta.editorSessionKey !== frame.editorSessionKey
            ) {
              return false;
            }
            return true;
          })
        : undefined;
      if (!targetEntry) {
        this.sendCloudDocLiveAck({
          docId: frame.docId,
          opId: frame.opId,
          editorGeneration: frame.editorGeneration,
          applied: false,
          reason: 'rejected_before_apply',
        });
        return;
      }
      try {
        targetEntry.listener(frame);
      } catch {
        // isolate subscriber failures
      }
      return;
    }

    if (frame.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED) {
      const entries = this.cloudDocSubscriptions.get(frame.docId);
      if (!entries) return;
      for (const entry of [...entries]) {
        try {
          entry.listener(frame);
        } catch {
          // isolate subscriber failures
        }
      }
      return;
    }

    if (frame.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED) {
      const entries = this.cloudDocSubscriptions.get(frame.docId);
      if (!entries) return;
      for (const entry of [...entries]) {
        try {
          entry.listener(frame);
        } catch {
          // isolate subscriber failures
        }
      }
      return;
    }

    if (frame.type === GLOBAL_TASK_MODE_MSG.QUICK_DATA_UPDATED) {
      notifyQuickDataUpdatedFromServer(frame.version);
      return;
    }

    if (frame.type === GLOBAL_TASK_MODE_MSG.RECENT_TOPICS_UPDATED) {
      invalidateRecentTopics();
      return;
    }

    if (frame.type === GLOBAL_TASK_MODE_MSG.DOC_RESYNC) {
      for (const entries of [...this.cloudDocSubscriptions.values()]) {
        for (const entry of [...entries]) {
          try {
            entry.listener({ type: GLOBAL_TASK_MODE_MSG.DOC_RESYNC, ts: frame.ts });
          } catch {
            // isolate subscriber failures
          }
        }
      }
    }
  }

  private applySnapshot(
    snapshot: GlobalTaskSnapshotResponse,
    options?: { httpStartBrainSeq?: number },
  ): void {
    const now = Date.now();
    const snapshotTs = typeof snapshot.ts === 'number' && Number.isFinite(snapshot.ts) ? snapshot.ts : 0;
    const mutedSet = new Set(this.state.mutedServerIds);
    const mutedProjectSet = new Set(this.state.mutedProjectKeys);
    const servers = snapshot.servers ?? [];
    const allowedServerById = new Map(servers.map((s) => [s.id, s]));
    const nextBrainStateEvents = new Map<string, { state: string; ts: number; seq: number }>();
    const brains = (snapshot.brains ?? [])
      .filter((b) => !mutedSet.has(b.serverId))
      .map((b) => {
        const k = brainKey(b.serverId, b.sessionName);
        if (mutedProjectSet.has(k)) return b;
        const srv = allowedServerById.get(b.serverId);
        if (!srv) return b;
        if (!hasDirectGlobalTaskSessionShare(srv, b.sessionName, b.accessScope)) {
          return b;
        }
        if (Array.isArray(srv.allowedBrainSessions) && !srv.allowedBrainSessions.includes(b.sessionName)) {
          return b;
        }
        const rec = this.brainStateEvents.get(k);
        const arrivedDuringHttp = options?.httpStartBrainSeq !== undefined
          && rec !== undefined
          && rec.seq > options.httpStartBrainSeq;
        const newerThanSnapshot = rec !== undefined && snapshotTs > 0 && rec.ts > snapshotTs;
        if (rec && (arrivedDuringHttp || newerThanSnapshot)) {
          nextBrainStateEvents.set(k, rec);
          return b.state === rec.state ? b : { ...b, state: rec.state };
        }
        const effectiveTs = Math.max(rec?.ts ?? 0, snapshotTs);
        if (effectiveTs > 0 || rec !== undefined) {
          nextBrainStateEvents.set(k, {
            state: b.state,
            ts: effectiveTs,
            seq: rec?.seq ?? 0,
          });
        }
        return b;
      });
    this.brainStateEvents = nextBrainStateEvents;
    const allowedBrainKeys = new Set(brains.map((b) => brainKey(b.serverId, b.sessionName)));
    const serversWithBrains = new Set((snapshot.brains ?? []).map((b) => b.serverId));
    const tasks = sortGlobalTaskCards(
      (snapshot.tasks ?? []).filter((t) =>
        !mutedSet.has(t.serverId)
        && !mutedProjectSet.has(brainKey(t.serverId, t.brainSession))
        && isGlobalTaskWithinSyncWindow(t, now),
      ),
    );
    const allowedTaskBrainKeys = new Set(tasks.map((t) => brainKey(t.serverId, t.brainSession)));
    const nextLatestBrainTexts: Record<string, GlobalTaskBrainTextEvent> = {};
    const nextBrainTextOrder: string[] = [];
    const isAllowedBrainText = (event: GlobalTaskBrainTextEvent): boolean => {
      const srv = allowedServerById.get(event.serverId);
      if (!srv) return false;
      const bKey = brainKey(event.serverId, event.sessionName);
      if (mutedSet.has(event.serverId) || mutedProjectSet.has(bKey)) return false;
      if (Array.isArray(srv.allowedBrainSessions)) {
        return srv.allowedBrainSessions.includes(event.sessionName);
      }
      if (allowedBrainKeys.has(bKey)) return true;
      if (serversWithBrains.has(event.serverId) || isGlobalTaskServerSessionScoped(srv)) return false;
      return allowedTaskBrainKeys.has(bKey);
    };
    for (const key of this.brainTextOrder) {
      const event = this.state.latestBrainTexts[key];
      if (!event || !isAllowedBrainText(event)) continue;
      nextLatestBrainTexts[key] = event;
      nextBrainTextOrder.push(key);
    }
    for (const [key, event] of Object.entries(this.state.latestBrainTexts)) {
      if (nextLatestBrainTexts[key] || !isAllowedBrainText(event)) continue;
      nextLatestBrainTexts[key] = event;
      nextBrainTextOrder.push(key);
    }
    this.brainTextOrder = nextBrainTextOrder;
    this.lastAcceptedAclSignature = buildSnapshotAclSignature(snapshot, mutedSet);
    const prevByKey = new Map(this.state.tasks.map((t) => [taskKey(t.serverId, t.taskId), t]));
    this.setState({
      loading: false,
      snapshotSeq: this.state.snapshotSeq + 1,
      tasks,
      brains,
      servers,
      stats: snapshot.stats ?? null,
      latestBrainTexts: nextLatestBrainTexts,
      lastSyncedAt: snapshot.ts ?? Date.now(),
    });
    const changed = tasks.filter((t) => {
      const prev = prevByKey.get(taskKey(t.serverId, t.taskId));
      if (!prev) return !t.isTerminal;
      return prev.status !== t.status
        || prev.round !== t.round
        || prev.liveSummary !== t.liveSummary
        || prev.lastAudit?.summary !== t.lastAudit?.summary
        || prev.lastAudit?.round !== t.lastAudit?.round
        || prev.lastAudit?.verb !== t.lastAudit?.verb;
    });
    triggerGlobalTaskRowsPrewarmIfUnlocked(changed.length > 0 ? changed : tasks, { isSnapshot: true });
  }

  private rememberBrainEventId(eventId: string): void {
    this.seenBrainEventIds.add(eventId);
    if (this.seenBrainEventIds.size > MAX_SEEN_BRAIN_EVENT_IDS) {
      const oldest = this.seenBrainEventIds.values().next().value;
      if (oldest !== undefined) this.seenBrainEventIds.delete(oldest);
    }
  }
}

export const globalTaskModeStore = new GlobalTaskModeStore();
registerAuthScopedCleanup(() => {
  globalTaskModeStore.clearPinnedAndRecentState();
}, { scope: 'storage' });

export function setGlobalTaskModeAuthScope(
  scope: GlobalTaskModeAuthScope | null,
  options?: { sync?: boolean },
): void {
  globalTaskModeStore.setAuthScope(scope, options);
}

export function clearGlobalTaskModeSessionState(): void {
  globalTaskModeStore.clearSessionState();
}

function isSingleWindowTaskModeShell(): boolean {
  return isNative() || isPcAppDesktop();
}

export function readInitialTaskModeOpen(options?: { isSharedRoute?: boolean }): boolean {
  if (options?.isSharedRoute) return false;
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (sessionStorage.getItem(TASK_MODE_OPEN_STORAGE_KEY) === '1') return true;
      const reloadRaw = sessionStorage.getItem(RELOAD_INTENT_STORAGE_KEY);
      if (reloadRaw) {
        const parsed = JSON.parse(reloadRaw) as { showTaskMode?: unknown } | null;
        if (parsed?.showTaskMode === true) return true;
      }
    }
  } catch { /* ignore restricted or malformed sessionStorage */ }

  if (!isSingleWindowTaskModeShell()) return false;
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(TASK_MODE_OPEN_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function syncTaskModeOpenPersistence(open: boolean): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (open) {
        sessionStorage.setItem(TASK_MODE_OPEN_STORAGE_KEY, '1');
      } else {
        sessionStorage.removeItem(TASK_MODE_OPEN_STORAGE_KEY);
        const reloadRaw = sessionStorage.getItem(RELOAD_INTENT_STORAGE_KEY);
        if (reloadRaw) {
          try {
            const parsed = JSON.parse(reloadRaw) as Record<string, unknown> | null;
            if (parsed && parsed.showTaskMode === true) {
              delete parsed.showTaskMode;
              sessionStorage.setItem(RELOAD_INTENT_STORAGE_KEY, JSON.stringify(parsed));
            }
          } catch { /* ignore malformed reload-intent */ }
        }
      }
    }
  } catch { /* ignore restricted sessionStorage */ }

  if (!open || isSingleWindowTaskModeShell()) {
    try {
      if (typeof localStorage !== 'undefined') {
        if (open) localStorage.setItem(TASK_MODE_OPEN_STORAGE_KEY, '1');
        else localStorage.removeItem(TASK_MODE_OPEN_STORAGE_KEY);
      }
    } catch { /* ignore restricted localStorage */ }
  }
}

export function clearTaskModeOpenPersistence(): void {
  syncTaskModeOpenPersistence(false);
}
