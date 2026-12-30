import { MachineGroupTabs } from './MachineGroupTabs.js';
import {
  formatOtherGroupBadge,
  machineGroupsOf,
  resolveMachineGroup,
  searchMachinesAcrossGroups,
  useRememberedMachineGroup,
} from '../machine-grouping.js';
import { filterMachines } from '../hooks/useMachines.js';
import { useState, useRef, useEffect, useLayoutEffect, useMemo, useCallback } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import * as apiModule from '../api.js';
import { createSharedResource, type SharedResource } from '../stores/shared-resource.js';
import { registerTestCacheReset } from '../test-cache-reset-registry.js';
import {
  notifyQuickDataReconnect,
  notifyQuickDataUpdatedFromServer,
  registerQuickDataSyncListeners,
  type QuickDataReconnectOptions,
} from '../stores/quick-data-sync.js';
import { FileBrowser } from './file-browser-lazy.js';
import { useAliases } from '../hooks/useAliases.js';
import { AliasApiError } from '../api/aliases.js';
import {
  ALIAS_DESCRIPTION_MAX,
  validateAliasName,
  validateAliasValue,
  validateAliasDescription,
  validateAliasTags,
  isAliasId,
  type AliasReason,
} from '@shared/alias-types.js';
import type { WsClient } from '../ws-client.js';
import type { MachineListItem } from '../api/machines.js';
import type { JSX, RefObject } from 'preact';
import {
  getDefaultQuickCommands,
  getLocalizedBuiltinQuickPhrases,
  getQuickCommandDescriptionKey,
  getQuickCommandShortLabel,
} from '../quick-commands.js';
import { copyToClipboard } from '../util/clipboard.js';
import { tryBuildAliasDirectLink } from '../util/direct-link.js';
import {
  QUICK_DATA_CUSTOM_LIST_MAX,
  QUICK_DATA_HISTORY_MAX,
  isSyncableQuickDataEntry,
} from '@shared/quick-data.js';
import {
  AGENT_SKILLS_DIRECTORY,
  AGENT_SKILLS_ERROR,
  AGENT_SKILLS_FEATURED_CATALOG,
  AGENT_SKILLS_FEATURED_CATEGORY,
  isAgentSkillName,
  isAgentSkillSource,
  type AgentSkillEntry,
  type AgentSkillFeaturedCategory,
  type AgentSkillFeaturedEntry,
  type AgentSkillSearchResult,
} from '@shared/agent-skills.js';
const KNOWN_AGENT_SKILL_ERRORS = new Set<string>([...Object.values(AGENT_SKILLS_ERROR), 'forbidden', 'not_found']);

function optionalAgentSkillApiFn<K extends keyof typeof agentSkillsApi>(key: K): (typeof agentSkillsApi)[K] | undefined {
  try {
    const candidate = agentSkillsApi[key];
    return typeof candidate === 'function' ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function findFeaturedSkillMatch(name: string, source?: string): AgentSkillFeaturedEntry | undefined {
  if (source) {
    const exact = AGENT_SKILLS_FEATURED_CATALOG.find((entry) => entry.name === name && entry.source === source);
    if (exact) return exact;
  }
  const byName = AGENT_SKILLS_FEATURED_CATALOG.filter((entry) => entry.name === name);
  return byName.length === 1 ? byName[0] : undefined;
}
import {
  AGENT_SKILL_CATEGORY,
  AGENT_SKILL_GROUP_MODE,
  type AgentSkillCategoryKey,
  type AgentSkillGroupMode,
  agentSkillCategoryKey,
  agentSkillDirectoryGroup,
  agentSkillDisplayTitle,
  agentSkillPrimaryGroup,
  agentSkillSourceLabel,
  buildAgentSkillMarker,
  deduplicateAgentSkills,
  filterAgentSkills,
  isProjectAgentSkillGroup,
  parseAgentSkillSearchQuery,
} from '@shared/agent-skill-references.js';
import * as agentSkillsApi from '../api/agent-skills.js';
import {
  cancelTrackedAgentSkillOp,
  clearServerSkillsRecentlyInstalled,
  findMatchingSkillOp,
  formatSkillElapsed,
  getSkillInstallTargetKey,
  startTrackedAgentSkillInstall,
  subscribeServerSkillRefresh,
  type TrackedAgentSkillOp,
  useServerAgentSkillOps,
  useServerRecentlyInstalledSkills,
} from '../api/agent-skills-store.js';
import { MACHINE_IDENTITY_UNAVAILABLE } from '@shared/machine-reference.js';
import { VERIFICATION_MACHINE_KINDS, VERIFICATION_MACHINE_SCOPES, type VerificationMachineProfile, type VerificationMachineScope } from '@shared/verification-machine.js';
import { REMOTE_DESKTOP_POINTER_OVERLAY_CLASS } from '../remote-desktop-pointer-overlay.js';
import { listVerificationMachines, setVerificationMachine } from '../api/verification-machines.js';

export interface QuickData {
  history: string[];                                                 // cross-session
  sessionHistory: Record<string, string[]>;                          // per-session, keyed by session name
  historyTimestamps?: Record<string, number>;                        // epoch ms per history text
  sessionHistoryTimestamps?: Record<string, Record<string, number>>; // epoch ms per session + text
  commands: string[];
  phrases: string[];
}

export const EMPTY_QUICK_DATA: QuickData = { history: [], sessionHistory: {}, commands: [], phrases: [] };

// ── Built-in defaults (not stored in D1, cannot be deleted) ───────────────

export const SESSION_HISTORY_MAX = QUICK_DATA_HISTORY_MAX;
export const GLOBAL_HISTORY_MAX = QUICK_DATA_HISTORY_MAX;
export const CUSTOM_LIST_MAX = QUICK_DATA_CUSTOM_LIST_MAX;

// ── Data helpers ──────────────────────────────────────────────────────────

function dedupPrepend(list: string[], text: string, max: number): string[] {
  return [text, ...list.filter((h) => h !== text)].slice(0, max);
}

function validTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

function readOwnRecordValue<V>(record: Record<string, V> | undefined, key: string): V | undefined {
  if (!record || typeof record !== 'object') return undefined;
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function mapWithEntry<V>(record: Record<string, V> | undefined, key: string, value: V): Record<string, V> {
  const entries = new Map<string, V>(record && typeof record === 'object' ? Object.entries(record) : []);
  entries.set(key, value);
  return Object.fromEntries(entries);
}

function pruneTimestampMap(entries: readonly string[], rawMap: unknown): Record<string, number> | undefined {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return undefined;
  const allowed = new Set(entries);
  const pruned = new Map<string, number>();
  for (const [key, rawVal] of Object.entries(rawMap as Record<string, unknown>)) {
    if (!allowed.has(key)) continue;
    const ts = validTimestamp(rawVal);
    if (ts !== undefined) pruned.set(key, ts);
  }
  return pruned.size > 0 ? Object.fromEntries(pruned) : undefined;
}

function pruneSessionTimestampMaps(
  sessionHistory: Record<string, string[]>,
  rawMaps: unknown,
): Record<string, Record<string, number>> | undefined {
  if (!rawMaps || typeof rawMaps !== 'object' || Array.isArray(rawMaps)) return undefined;
  const pruned = new Map<string, Record<string, number>>();
  for (const [session, rawMap] of Object.entries(rawMaps as Record<string, unknown>)) {
    const entries = readOwnRecordValue(sessionHistory, session);
    if (!entries || entries.length === 0) continue;
    const cleaned = pruneTimestampMap(entries, rawMap);
    if (cleaned) pruned.set(session, cleaned);
  }
  return pruned.size > 0 ? Object.fromEntries(pruned) : undefined;
}

function buildQuickDataWithPrunedTimestamps(
  nextHistory: string[],
  nextSessionHistory: Record<string, string[]>,
  nextHistoryTs: unknown,
  nextSessionTs: unknown,
  commands: string[],
  phrases: string[],
): QuickData {
  const historyTimestamps = pruneTimestampMap(nextHistory, nextHistoryTs);
  const sessionHistoryTimestamps = pruneSessionTimestampMaps(nextSessionHistory, nextSessionTs);
  return {
    history: nextHistory,
    sessionHistory: nextSessionHistory,
    ...(historyTimestamps ? { historyTimestamps } : {}),
    ...(sessionHistoryTimestamps ? { sessionHistoryTimestamps } : {}),
    commands,
    phrases,
  };
}

export function recordHistoryEntry(data: QuickData, text: string, sessionName?: string, now = Date.now()): QuickData {
  const trimmed = text.trim();
  if (!trimmed) return data;
  const ts = validTimestamp(now) ?? Math.trunc(Date.now());
  const nextHistory = dedupPrepend(data.history, trimmed, GLOBAL_HISTORY_MAX);
  const nextHistoryTs = mapWithEntry(data.historyTimestamps, trimmed, ts);
  let nextSessionHistory = data.sessionHistory;
  let nextSessionTs = data.sessionHistoryTimestamps;
  if (sessionName) {
    const prev = readOwnRecordValue(data.sessionHistory, sessionName) ?? [];
    nextSessionHistory = mapWithEntry(
      data.sessionHistory,
      sessionName,
      dedupPrepend(prev, trimmed, SESSION_HISTORY_MAX),
    );
    nextSessionTs = mapWithEntry(
      data.sessionHistoryTimestamps,
      sessionName,
      mapWithEntry(readOwnRecordValue(data.sessionHistoryTimestamps, sessionName), trimmed, ts),
    );
  }
  return buildQuickDataWithPrunedTimestamps(
    nextHistory,
    nextSessionHistory,
    nextHistoryTs,
    nextSessionTs,
    data.commands,
    data.phrases,
  );
}

export function getNavigableHistory(data: QuickData, sessionName?: string): string[] {
  if (!sessionName) return data.history;
  const sessionHist = readOwnRecordValue(data.sessionHistory, sessionName) ?? [];
  return sessionHist.length > 0 ? sessionHist : data.history;
}

export function getHistoryTimestamp(
  data: QuickData,
  text: string,
  scope: HistoryScope,
  sessionName?: string,
): number | undefined {
  if (scope === 'session') {
    if (!sessionName) return undefined;
    const sessionMap = readOwnRecordValue(data.sessionHistoryTimestamps, sessionName);
    return validTimestamp(readOwnRecordValue(sessionMap, text));
  }
  let latest = validTimestamp(readOwnRecordValue(data.historyTimestamps, text));
  if (data.sessionHistoryTimestamps) {
    for (const sessionMap of Object.values(data.sessionHistoryTimestamps)) {
      const candidate = validTimestamp(readOwnRecordValue(sessionMap, text));
      if (candidate !== undefined && (latest === undefined || candidate > latest)) {
        latest = candidate;
      }
    }
  }
  return latest;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatHistoryTimestamp(
  ts: number | undefined,
  now = Date.now(),
): { short: string; full: string } | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return null;
  const ref = new Date(now);
  const yyyy = date.getFullYear();
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const mi = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());
  const datePart = yyyy === ref.getFullYear() ? `${mm}-${dd}` : `${yyyy}-${mm}-${dd}`;
  return {
    short: `${datePart} ${hh}:${mi}`,
    full: `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`,
  };
}

export function getAccountHistory(data: QuickData): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  const append = (items: string[]) => {
    for (const item of items) {
      if (!seen.has(item)) {
        seen.add(item);
        merged.push(item);
      }
    }
  };
  append(data.history);
  for (const items of Object.values(data.sessionHistory)) append(items);
  // Sort timestamped entries newest-first while preserving insertion order for
  // legacy untimestamped entries, then enforce the global 200-item ceiling so
  // the "All" view never exceeds GLOBAL_HISTORY_MAX.
  const hasAnyTimestamp = merged.some((item) => getHistoryTimestamp(data, item, 'global') !== undefined);
  const ordered = hasAnyTimestamp
    ? merged
        .map((item, idx) => ({ item, idx, ts: getHistoryTimestamp(data, item, 'global') ?? -1 }))
        .sort((a, b) => (b.ts !== a.ts ? b.ts - a.ts : a.idx - b.idx))
        .map((entry) => entry.item)
    : merged;
  return ordered.slice(0, GLOBAL_HISTORY_MAX);
}

// ── Hook ──────────────────────────────────────────────────────────────────

interface AuthoritativeAuthScope {
  userId: string;
  baseUrl: string;
  scopeKey: string;
  epoch: number;
}

interface AuthBinding {
  scope: AuthoritativeAuthScope | null;
  epoch: number;
  controller: AbortController;
}

interface PendingQuickDataSnapshot {
  v: 3;
  entryId: string;
  clientId: string;
  scopeKey: string;
  updatedAt: number;
  baseline: QuickData;
  target: QuickData;
  removedAllTexts?: string[];
  localOnlyOps?: PreHydrationOp[];
  syncConfirmed?: boolean;
}

interface PendingQuickDataSlot {
  storageKey: string;
  entryId: string;
  snapshot: PendingQuickDataSnapshot;
  legacyLocal?: {
    baseline: QuickData | null;
    target: QuickData | null;
  };
}

type PreHydrationOp =
  | { type: 'record_history'; text: string; sessionName?: string; ts: number }
  | { type: 'remove_history'; text: string }
  | { type: 'remove_session_history'; sessionName: string; text: string }
  | { type: 'clear_history' }
  | { type: 'clear_session_history'; sessionName: string }
  | { type: 'add_command'; cmd: string }
  | { type: 'remove_command'; cmd: string }
  | { type: 'add_phrase'; phrase: string }
  | { type: 'remove_phrase'; phrase: string };

let _instanceCounter = 0;
function generateClientInstanceId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch { /* ignore */ }
  return `qp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}_${++_instanceCounter}`;
}

interface PendingSaveTuple {
  revision: number;
  entryId: string;
  clientId: string;
  binding: AuthBinding;
  baselineSnapshot: QuickData;
  expectedVersion: string | null;
  target: QuickData;
  removedAllTexts: string[];
}

let _clientInstanceId = generateClientInstanceId();
let _debounceTimer: ReturnType<typeof setTimeout> | null = null;
let _pendingSaveTuple: PendingSaveTuple | null = null;
let _hasHydratedFromServer = false;
let _mutatedBeforeHydration = false;
let _visibilityInstalled = false;
let _visibilityHandler: (() => void) | null = null;
let _focusHandler: (() => void) | null = null;
let _pageHideHandler: (() => void) | null = null;
let _authUnsubscribe: (() => void) | null = null;
let _saveRevision = 0;
let _inFlightSaves = 0;
let _inFlightFetches = 0;
let _fetchEpoch = 0;
let _lastFetchFailed = false;
let _pendingRetryOnFetchFailure = false;
let _fetchSawLocalMutation = false;
let _pendingBlindInvalidation = false;
const _pendingRemoteVersions = new Set<string>();
const _knownOwnPutVersionSet = new Set<string>();
const _knownOwnPutVersionOrder: string[] = [];
const MAX_PENDING_REMOTE_VERSIONS = 64;
const MAX_KNOWN_OWN_PUT_VERSIONS = 32;
const MAX_COALESCED_FETCH_PASSES = 16;
let _baseline: QuickData | null = null;
let _syncedData: QuickData = EMPTY_QUICK_DATA;
let _inMemoryLocalOnly: QuickData = EMPTY_QUICK_DATA;
let _unpersistedLocalOnlyScopeKey: string | null = null;
let _unpersistedLocalOnlyOps: PreHydrationOp[] = [];
const _unpersistedAppliedEntryIds = new Set<string>();
let _syncConfirmedSlotScopeKey: string | null = null;
const _syncConfirmedPendingEntryIds = new Set<string>();
let _serverVersion: string | null = null;
let _boundBinding: AuthBinding | null = null;
const _inFlightControllers = new Set<AbortController>();
const _pendingRemovedAllTexts = new Set<string>();
let _preHydrationOps: PreHydrationOp[] = [];

const QUICK_DATA_PENDING_KEY_PREFIX = 'imcodes.quick_data.pending:';
const QUICK_DATA_LOCAL_ONLY_KEY_PREFIX = 'imcodes.quick_data.local_only:';
const KEEPALIVE_SAFE_BODY_BYTES = 60_000;
const PERMANENT_4XX_WARN_INTERVAL_MS = 60_000;
let _lastPermanent4xxWarnAt = 0;

function apiFetch<T = unknown>(path: string, opts?: RequestInit): Promise<T> {
  return opts === undefined ? apiModule.apiFetch<T>(path) : apiModule.apiFetch<T>(path, opts);
}

/**
 * Normalize an API base URL while preserving any service sub-path on the same
 * origin (e.g. `https://host.test/tenant-a/` vs `https://host.test/tenant-b`),
 * so distinct tenant/proxy paths never collide under one storage scope.
 */
function normalizeAuthBaseUrl(baseUrl: string | null | undefined): string {
  if (typeof baseUrl !== 'string') return '';
  const trimmed = baseUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin.toLowerCase()}${cleanPath}`;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

function readExpectedUserIdFromApi(): string | null {
  try {
    const fn = (apiModule as { getExpectedUserId?: unknown }).getExpectedUserId;
    if (typeof fn !== 'function') return null;
    const raw = (fn as () => string | null)();
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function readApiBaseUrlFromApi(): string {
  try {
    const fn = (apiModule as { getApiBaseUrl?: unknown }).getApiBaseUrl;
    if (typeof fn === 'function') {
      const raw = (fn as () => string)();
      if (typeof raw === 'string') return normalizeAuthBaseUrl(raw);
    }
  } catch { /* ignore */ }
  const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
  return normalizeAuthBaseUrl(origin);
}

function readAuthIdentityEpochFromApi(): number {
  try {
    const fn = (apiModule as { getAuthIdentityEpoch?: unknown }).getAuthIdentityEpoch;
    if (typeof fn === 'function') {
      const val = (fn as () => number)();
      if (typeof val === 'number' && Number.isFinite(val)) return val;
    }
  } catch { /* ignore */ }
  return 0;
}

function getAuthoritativeAuthScope(): AuthoritativeAuthScope | null {
  const userId = readExpectedUserIdFromApi();
  if (!userId) return null;
  const baseUrl = readApiBaseUrlFromApi();
  const epoch = readAuthIdentityEpochFromApi();
  return {
    userId,
    baseUrl,
    scopeKey: `${baseUrl}|${userId}`,
    epoch,
  };
}

function captureCurrentBinding(): AuthBinding {
  const scope = getAuthoritativeAuthScope();
  return {
    scope,
    epoch: scope ? scope.epoch : readAuthIdentityEpochFromApi(),
    controller: new AbortController(),
  };
}

function isBindingCurrent(binding: AuthBinding | null): boolean {
  if (!binding || binding.controller.signal.aborted) return false;
  const current = captureCurrentBinding();
  if (binding.epoch !== current.epoch) return false;
  if (!binding.scope && !current.scope) return true;
  if (!binding.scope || !current.scope) return false;
  return binding.scope.scopeKey === current.scope.scopeKey;
}

function abortBindingAndInFlightRequests(binding?: AuthBinding | null): void {
  const err = typeof DOMException !== 'undefined'
    ? new DOMException('Auth binding changed', 'AbortError')
    : new Error('Auth binding changed');
  try { binding?.controller.abort(err); } catch { /* ignore */ }
  for (const ctrl of [..._inFlightControllers]) {
    try { ctrl.abort(err); } catch { /* ignore */ }
  }
  _inFlightControllers.clear();
}

function getQuickDataPendingScopePrefix(scope: AuthoritativeAuthScope): string {
  return `${QUICK_DATA_PENDING_KEY_PREFIX}${encodeURIComponent(scope.scopeKey)}:`;
}

function getQuickDataPendingStorageKey(scope: AuthoritativeAuthScope | null, clientId = _clientInstanceId): string | null {
  if (!scope || typeof localStorage === 'undefined') return null;
  return `${getQuickDataPendingScopePrefix(scope)}${encodeURIComponent(clientId)}`;
}

function parsePendingLocalOnlyOps(rawOps: unknown): PreHydrationOp[] | undefined {
  if (!Array.isArray(rawOps) || rawOps.length === 0) return undefined;
  const ops: PreHydrationOp[] = [];
  for (const item of rawOps) {
    if (!item || typeof item !== 'object') continue;
    const rawOp = item as Record<string, unknown>;
    switch (rawOp.type) {
      case 'record_history':
        if (typeof rawOp.text === 'string' && typeof rawOp.ts === 'number' && Number.isFinite(rawOp.ts)) {
          ops.push({
            type: 'record_history',
            text: rawOp.text,
            ...(typeof rawOp.sessionName === 'string' ? { sessionName: rawOp.sessionName } : {}),
            ts: Math.trunc(rawOp.ts),
          });
        }
        break;
      case 'remove_history':
        if (typeof rawOp.text === 'string') ops.push({ type: 'remove_history', text: rawOp.text });
        break;
      case 'remove_session_history':
        if (typeof rawOp.sessionName === 'string' && typeof rawOp.text === 'string') {
          ops.push({ type: 'remove_session_history', sessionName: rawOp.sessionName, text: rawOp.text });
        }
        break;
      case 'clear_history':
        ops.push({ type: 'clear_history' });
        break;
      case 'clear_session_history':
        if (typeof rawOp.sessionName === 'string') {
          ops.push({ type: 'clear_session_history', sessionName: rawOp.sessionName });
        }
        break;
      case 'add_command':
        if (typeof rawOp.cmd === 'string') ops.push({ type: 'add_command', cmd: rawOp.cmd });
        break;
      case 'remove_command':
        if (typeof rawOp.cmd === 'string') ops.push({ type: 'remove_command', cmd: rawOp.cmd });
        break;
      case 'add_phrase':
        if (typeof rawOp.phrase === 'string') ops.push({ type: 'add_phrase', phrase: rawOp.phrase });
        break;
      case 'remove_phrase':
        if (typeof rawOp.phrase === 'string') ops.push({ type: 'remove_phrase', phrase: rawOp.phrase });
        break;
    }
  }
  return ops.length > 0 ? ops : undefined;
}

function parsePendingSnapshotSlot(
  raw: string | null,
  storageKey: string,
  expectedScopeKey: string,
): PendingQuickDataSlot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PendingQuickDataSnapshot> | null;
    if (
      !parsed
      || typeof parsed !== 'object'
      || parsed.v !== 3
      || parsed.scopeKey !== expectedScopeKey
      || typeof parsed.entryId !== 'string'
      || !parsed.entryId
      || typeof parsed.clientId !== 'string'
      || !parsed.clientId
    ) {
      return null;
    }
    const rawBaseline = normalizeQuickData(parsed.baseline);
    const rawTarget = normalizeQuickData(parsed.target);
    const legacyBaselineLocal = extractLocalOnlyQuickData(rawBaseline);
    const legacyTargetLocal = extractLocalOnlyQuickData(rawTarget);
    const localOnlyOps = parsePendingLocalOnlyOps(parsed.localOnlyOps);
    return {
      storageKey,
      entryId: parsed.entryId,
      snapshot: {
        v: 3,
        entryId: parsed.entryId,
        clientId: parsed.clientId,
        scopeKey: expectedScopeKey,
        updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
        baseline: sanitizeQuickDataForSync(rawBaseline),
        target: sanitizeQuickDataForSync(rawTarget),
        ...(Array.isArray(parsed.removedAllTexts)
          ? { removedAllTexts: parsed.removedAllTexts.filter((item): item is string => typeof item === 'string') }
          : {}),
        ...(localOnlyOps ? { localOnlyOps } : {}),
        ...(parsed.syncConfirmed === true ? { syncConfirmed: true } : {}),
      },
      ...(!localOnlyOps && (legacyBaselineLocal !== null || legacyTargetLocal !== null)
        ? { legacyLocal: { baseline: legacyBaselineLocal, target: legacyTargetLocal } }
        : {}),
    };
  } catch {
    return null;
  }
}

function writePendingSnapshot(scope: AuthoritativeAuthScope | null, snapshot: PendingQuickDataSnapshot): void {
  const key = getQuickDataPendingStorageKey(scope, snapshot.clientId);
  if (!key || !scope || snapshot.scopeKey !== scope.scopeKey) return;
  try {
    localStorage.setItem(key, JSON.stringify(snapshot));
  } catch { /* ignore quota/private mode errors */ }
}

function readPendingSnapshots(scope: AuthoritativeAuthScope | null): PendingQuickDataSlot[] {
  if (!scope || typeof localStorage === 'undefined') return [];
  const prefix = getQuickDataPendingScopePrefix(scope);
  const slots: PendingQuickDataSlot[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(prefix)) continue;
      const slot = parsePendingSnapshotSlot(localStorage.getItem(k), k, scope.scopeKey);
      if (slot) slots.push(slot);
    }
  } catch { /* ignore */ }
  slots.sort((a, b) => (a.snapshot.updatedAt !== b.snapshot.updatedAt
    ? a.snapshot.updatedAt - b.snapshot.updatedAt
    : a.entryId.localeCompare(b.entryId)));
  return slots;
}

function clearPendingSlotIfEntryId(storageKey: string, expectedScopeKey: string, expectedEntryId: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const slot = parsePendingSnapshotSlot(localStorage.getItem(storageKey), storageKey, expectedScopeKey);
    if (slot && slot.entryId === expectedEntryId) {
      localStorage.removeItem(storageKey);
    }
  } catch { /* ignore */ }
}

function recordSyncConfirmedFallback(scopeKey: string, entryId: string): void {
  if (_syncConfirmedSlotScopeKey !== scopeKey) {
    _syncConfirmedSlotScopeKey = scopeKey;
    _syncConfirmedPendingEntryIds.clear();
  }
  _syncConfirmedPendingEntryIds.add(entryId);
}

function isSlotSyncConfirmed(scope: AuthoritativeAuthScope | null, slot: PendingQuickDataSlot): boolean {
  if (slot.snapshot.syncConfirmed === true) return true;
  if (!scope) return false;
  return _syncConfirmedSlotScopeKey === scope.scopeKey && _syncConfirmedPendingEntryIds.has(slot.entryId);
}

function markPendingSlotSyncConfirmedIfEntryId(
  storageKey: string,
  scope: AuthoritativeAuthScope,
  expectedEntryId: string,
): void {
  if (typeof localStorage === 'undefined') {
    recordSyncConfirmedFallback(scope.scopeKey, expectedEntryId);
    return;
  }
  try {
    const slot = parsePendingSnapshotSlot(localStorage.getItem(storageKey), storageKey, scope.scopeKey);
    if (!slot || slot.entryId !== expectedEntryId) return;
    if (!slotHasLocalOnlyPayload(slot)) {
      localStorage.removeItem(storageKey);
      return;
    }
    const localRemoved = slot.snapshot.removedAllTexts?.filter((item) => !isSyncableQuickDataEntry(item)) ?? [];
    const trimmedRecord: PendingQuickDataSnapshot = {
      v: 3,
      entryId: slot.snapshot.entryId,
      clientId: slot.snapshot.clientId,
      scopeKey: slot.snapshot.scopeKey,
      updatedAt: slot.snapshot.updatedAt,
      baseline: slot.legacyLocal?.baseline ?? EMPTY_QUICK_DATA,
      target: slot.legacyLocal?.target ?? EMPTY_QUICK_DATA,
      ...(localRemoved.length > 0 ? { removedAllTexts: localRemoved } : {}),
      ...(slot.snapshot.localOnlyOps ? { localOnlyOps: slot.snapshot.localOnlyOps } : {}),
      syncConfirmed: true,
    };
    localStorage.setItem(storageKey, JSON.stringify(trimmedRecord));
  } catch {
    recordSyncConfirmedFallback(scope.scopeKey, expectedEntryId);
  }
}

function settleConsolidatedPendingSlotsAfterSync(
  scope: AuthoritativeAuthScope,
  slots: readonly PendingQuickDataSlot[],
): void {
  const diskAppliedIds = new Set(readDiskLocalOnlyStoreRecord(scope).appliedPendingEntryIds);
  for (const slot of slots) {
    if (!slotHasLocalOnlyPayload(slot) || diskAppliedIds.has(slot.entryId)) {
      clearPendingSlotIfEntryId(slot.storageKey, scope.scopeKey, slot.entryId);
    } else {
      markPendingSlotSyncConfirmedIfEntryId(slot.storageKey, scope, slot.entryId);
    }
  }
}

function clearAllPendingSnapshotsForTests(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.startsWith(QUICK_DATA_PENDING_KEY_PREFIX) || k.startsWith(QUICK_DATA_LOCAL_ONLY_KEY_PREFIX))) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch { /* ignore */ }
}

function getQuickDataLocalOnlyStorageKey(scope: AuthoritativeAuthScope | null): string | null {
  if (!scope || typeof localStorage === 'undefined') return null;
  return `${QUICK_DATA_LOCAL_ONLY_KEY_PREFIX}${encodeURIComponent(scope.scopeKey)}`;
}

function extractLocalOnlyQuickData(data: QuickData): QuickData | null {
  const history = data.history.filter((item) => !isSyncableQuickDataEntry(item));
  const sessionHistoryMap = new Map<string, string[]>();
  for (const [session, entries] of Object.entries(data.sessionHistory)) {
    const overlong = entries.filter((item) => !isSyncableQuickDataEntry(item));
    if (overlong.length > 0) sessionHistoryMap.set(session, overlong);
  }
  const commands = data.commands.filter((item) => !isSyncableQuickDataEntry(item));
  const phrases = data.phrases.filter((item) => !isSyncableQuickDataEntry(item));
  if (history.length === 0 && sessionHistoryMap.size === 0 && commands.length === 0 && phrases.length === 0) {
    return null;
  }
  return buildQuickDataWithPrunedTimestamps(
    history,
    Object.fromEntries(sessionHistoryMap),
    data.historyTimestamps,
    data.sessionHistoryTimestamps,
    commands,
    phrases,
  );
}

interface LocalOnlyStoreRecord {
  exists: boolean;
  data: QuickData;
  appliedPendingEntryIds: string[];
}

function readDiskLocalOnlyStoreRecord(scope: AuthoritativeAuthScope | null): LocalOnlyStoreRecord {
  if (!scope) return { exists: false, data: _inMemoryLocalOnly, appliedPendingEntryIds: [] };
  const key = getQuickDataLocalOnlyStorageKey(scope);
  if (!key) return { exists: false, data: _inMemoryLocalOnly, appliedPendingEntryIds: [] };
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { exists: false, data: EMPTY_QUICK_DATA, appliedPendingEntryIds: [] };
    const parsed = JSON.parse(raw) as {
      v?: unknown;
      scopeKey?: unknown;
      data?: unknown;
      appliedPendingEntryIds?: unknown;
    } | null;
    if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 || parsed.scopeKey !== scope.scopeKey) {
      return { exists: false, data: EMPTY_QUICK_DATA, appliedPendingEntryIds: [] };
    }
    const appliedPendingEntryIds = Array.isArray(parsed.appliedPendingEntryIds)
      ? Array.from(new Set(parsed.appliedPendingEntryIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
      : [];
    return {
      exists: true,
      data: extractLocalOnlyQuickData(normalizeQuickData(parsed.data)) ?? EMPTY_QUICK_DATA,
      appliedPendingEntryIds,
    };
  } catch {
    return { exists: false, data: EMPTY_QUICK_DATA, appliedPendingEntryIds: [] };
  }
}

function readLocalOnlyStoreRecord(scope: AuthoritativeAuthScope | null): LocalOnlyStoreRecord {
  const disk = readDiskLocalOnlyStoreRecord(scope);
  if (!scope || _unpersistedLocalOnlyScopeKey !== scope.scopeKey) {
    return disk;
  }
  const mergedData = _unpersistedLocalOnlyOps.length > 0
    ? applyLocalOnlyOpsList(disk.data, _unpersistedLocalOnlyOps)
    : disk.data;
  const appliedSet = new Set<string>(disk.appliedPendingEntryIds);
  for (const id of _unpersistedAppliedEntryIds) appliedSet.add(id);
  return {
    exists: disk.exists || _unpersistedLocalOnlyOps.length > 0,
    data: mergedData,
    appliedPendingEntryIds: Array.from(appliedSet),
  };
}

function readLocalOnlySnapshot(scope: AuthoritativeAuthScope | null): QuickData {
  return readLocalOnlyStoreRecord(scope).data;
}

function clearUnpersistedLocalOnlyFallback(scopeKey?: string): void {
  if (!scopeKey || _unpersistedLocalOnlyScopeKey === scopeKey) {
    _unpersistedLocalOnlyScopeKey = null;
    _unpersistedLocalOnlyOps = [];
    _unpersistedAppliedEntryIds.clear();
  }
  if (!scopeKey) {
    _syncConfirmedSlotScopeKey = null;
    _syncConfirmedPendingEntryIds.clear();
  }
}

function stashUnpersistedLocalOnlyFallback(
  scopeKey: string,
  ops: readonly PreHydrationOp[],
  appliedIds?: readonly string[],
): void {
  if (_unpersistedLocalOnlyScopeKey !== scopeKey) {
    _unpersistedLocalOnlyScopeKey = scopeKey;
    _unpersistedLocalOnlyOps = [];
    _unpersistedAppliedEntryIds.clear();
  }
  if (ops.length > 0) _unpersistedLocalOnlyOps.push(...ops);
  if (appliedIds) {
    for (const id of appliedIds) _unpersistedAppliedEntryIds.add(id);
  }
}

function writeLocalOnlyStoreRecord(
  scope: AuthoritativeAuthScope,
  data: QuickData,
  appliedPendingEntryIds: readonly string[] = [],
): { persisted: boolean; data: QuickData } {
  const key = getQuickDataLocalOnlyStorageKey(scope);
  const cleaned = extractLocalOnlyQuickData(data) ?? EMPTY_QUICK_DATA;
  if (!key) return { persisted: false, data: cleaned };
  const dedupedIds = Array.from(new Set(appliedPendingEntryIds)).slice(-200);
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        v: 1,
        scopeKey: scope.scopeKey,
        data: cleaned,
        ...(dedupedIds.length > 0 ? { appliedPendingEntryIds: dedupedIds } : {}),
      }),
    );
    clearUnpersistedLocalOnlyFallback(scope.scopeKey);
    return { persisted: true, data: cleaned };
  } catch {
    return { persisted: false, data: cleaned };
  }
}

function deriveLocalOnlyDeltaOps(prev: QuickData, next: QuickData): PreHydrationOp[] {
  const ops: PreHydrationOp[] = [];
  const nextHistorySet = new Set(next.history);
  for (const text of prev.history) {
    if (!nextHistorySet.has(text)) ops.push({ type: 'remove_history', text });
  }
  for (let i = next.history.length - 1; i >= 0; i--) {
    const text = next.history[i]!;
    const prevTs = readOwnRecordValue(prev.historyTimestamps, text);
    const nextTs = readOwnRecordValue(next.historyTimestamps, text);
    if (!prev.history.includes(text) || (nextTs !== undefined && nextTs !== prevTs)) {
      ops.push({ type: 'record_history', text, ts: nextTs ?? Math.trunc(Date.now()) });
    }
  }
  const sessions = new Set([...Object.keys(prev.sessionHistory), ...Object.keys(next.sessionHistory)]);
  for (const sessionName of sessions) {
    const prevList = readOwnRecordValue(prev.sessionHistory, sessionName) ?? [];
    const nextList = readOwnRecordValue(next.sessionHistory, sessionName) ?? [];
    const nextSet = new Set(nextList);
    for (const text of prevList) {
      if (!nextSet.has(text)) ops.push({ type: 'remove_session_history', sessionName, text });
    }
    const prevSessionTsMap = readOwnRecordValue(prev.sessionHistoryTimestamps, sessionName);
    const nextSessionTsMap = readOwnRecordValue(next.sessionHistoryTimestamps, sessionName);
    for (let i = nextList.length - 1; i >= 0; i--) {
      const text = nextList[i]!;
      const prevTs = readOwnRecordValue(prevSessionTsMap, text);
      const nextTs = readOwnRecordValue(nextSessionTsMap, text);
      if (!prevList.includes(text) || (nextTs !== undefined && nextTs !== prevTs)) {
        ops.push({ type: 'record_history', text, sessionName, ts: nextTs ?? Math.trunc(Date.now()) });
      }
    }
  }
  const nextCmdSet = new Set(next.commands);
  for (const cmd of prev.commands) if (!nextCmdSet.has(cmd)) ops.push({ type: 'remove_command', cmd });
  for (const cmd of next.commands) if (!prev.commands.includes(cmd)) ops.push({ type: 'add_command', cmd });
  const nextPhraseSet = new Set(next.phrases);
  for (const phrase of prev.phrases) if (!nextPhraseSet.has(phrase)) ops.push({ type: 'remove_phrase', phrase });
  for (const phrase of next.phrases) if (!prev.phrases.includes(phrase)) ops.push({ type: 'add_phrase', phrase });
  return ops;
}

function isLocalOnlyOp(op: PreHydrationOp): boolean {
  switch (op.type) {
    case 'record_history':
    case 'remove_history':
    case 'remove_session_history':
      return !isSyncableQuickDataEntry(op.text);
    case 'add_command':
    case 'remove_command':
      return !isSyncableQuickDataEntry(op.cmd);
    case 'add_phrase':
    case 'remove_phrase':
      return !isSyncableQuickDataEntry(op.phrase);
    case 'clear_history':
    case 'clear_session_history':
      return true;
  }
}

function isSyncHistoryClearOrSyncOp(op: PreHydrationOp): boolean {
  switch (op.type) {
    case 'record_history':
    case 'remove_history':
    case 'remove_session_history':
      return isSyncableQuickDataEntry(op.text);
    case 'add_command':
    case 'remove_command':
      return isSyncableQuickDataEntry(op.cmd);
    case 'add_phrase':
    case 'remove_phrase':
      return isSyncableQuickDataEntry(op.phrase);
    case 'clear_history':
    case 'clear_session_history':
      return true;
  }
}

function filterLocalOnlyOps(ops: readonly PreHydrationOp[]): PreHydrationOp[] {
  return ops.filter(isLocalOnlyOp);
}

function applyLocalOnlyOp(base: QuickData, op: PreHydrationOp): QuickData {
  if (!isLocalOnlyOp(op)) return base;
  if (op.type === 'clear_history') {
    const hasSessionItems = Object.values(base.sessionHistory).some((items) => items.length > 0);
    if (base.history.length === 0 && !hasSessionItems && !base.historyTimestamps && !base.sessionHistoryTimestamps) {
      return base;
    }
  } else if (op.type === 'clear_session_history') {
    if ((readOwnRecordValue(base.sessionHistory, op.sessionName) ?? []).length === 0) return base;
  }
  const applied = applyPreHydrationOp(base, op);
  if (applied === base) return base;
  return extractLocalOnlyQuickData(applied) ?? EMPTY_QUICK_DATA;
}

function applyLocalOnlyOpsList(base: QuickData, ops: readonly PreHydrationOp[]): QuickData {
  let acc = base;
  for (const op of ops) acc = applyLocalOnlyOp(acc, op);
  return acc;
}

function commitLocalOnlyOps(scope: AuthoritativeAuthScope | null, ops: readonly PreHydrationOp[]): QuickData {
  if (ops.length === 0) return readLocalOnlySnapshot(scope);
  const current = readLocalOnlyStoreRecord(scope);
  const next = applyLocalOnlyOpsList(current.data, ops);
  if (next === current.data) return current.data;
  if (scope) {
    const res = writeLocalOnlyStoreRecord(scope, next, current.appliedPendingEntryIds);
    if (!res.persisted) {
      stashUnpersistedLocalOnlyFallback(scope.scopeKey, ops);
    }
    return res.data;
  }
  _inMemoryLocalOnly = next;
  return next;
}

function composeQuickDataView(synced: QuickData, localOnly: QuickData | null | undefined): QuickData {
  const localClean = localOnly ? extractLocalOnlyQuickData(localOnly) : null;
  if (!localClean) return synced;
  return mergeQuickDataThreeWay(EMPTY_QUICK_DATA, localClean, synced);
}

function slotHasLocalOnlyPayload(slot: PendingQuickDataSlot): boolean {
  if (slot.snapshot.localOnlyOps?.length) return true;
  if (slot.legacyLocal) return true;
  return Boolean(slot.snapshot.removedAllTexts?.some((text) => !isSyncableQuickDataEntry(text)));
}

function replayPendingLocalOnlySlots(
  scope: AuthoritativeAuthScope | null,
  slots: readonly PendingQuickDataSlot[],
  localPreOps: readonly PreHydrationOp[],
): QuickData {
  const store = readLocalOnlyStoreRecord(scope);
  const activeSlotIds = new Set(slots.map((s) => s.entryId));
  const appliedIds = new Set(store.appliedPendingEntryIds.filter((id) => activeSlotIds.has(id)));
  let next = store.data;
  let dirty = false;
  let metaDirty = appliedIds.size !== store.appliedPendingEntryIds.length;
  const fallbackOps: PreHydrationOp[] = [];
  const newlyAppliedIds: string[] = [];

  for (const slot of slots) {
    if (appliedIds.has(slot.entryId)) {
      continue;
    }
    if (slot.snapshot.localOnlyOps?.length) {
      const updated = applyLocalOnlyOpsList(next, slot.snapshot.localOnlyOps);
      if (updated !== next) {
        next = updated;
        dirty = true;
        fallbackOps.push(...slot.snapshot.localOnlyOps);
      }
      appliedIds.add(slot.entryId);
      newlyAppliedIds.push(slot.entryId);
      metaDirty = true;
      continue;
    }
    if (slot.legacyLocal) {
      const bLocal = slot.legacyLocal.baseline ?? EMPTY_QUICK_DATA;
      const tLocal = slot.legacyLocal.target ?? EMPTY_QUICK_DATA;
      const merged = !store.exists && !dirty
        ? mergeQuickDataThreeWay(EMPTY_QUICK_DATA, tLocal, EMPTY_QUICK_DATA, slot.snapshot.removedAllTexts)
        : mergeQuickDataThreeWay(bLocal, tLocal, next, slot.snapshot.removedAllTexts);
      const cleaned = extractLocalOnlyQuickData(merged) ?? EMPTY_QUICK_DATA;
      if (JSON.stringify(cleaned) !== JSON.stringify(next)) {
        fallbackOps.push(...deriveLocalOnlyDeltaOps(next, cleaned));
        next = cleaned;
        dirty = true;
      }
      appliedIds.add(slot.entryId);
      newlyAppliedIds.push(slot.entryId);
      metaDirty = true;
      continue;
    }
    if (slot.snapshot.removedAllTexts?.length) {
      const removeOps: PreHydrationOp[] = slot.snapshot.removedAllTexts
        .filter((text) => !isSyncableQuickDataEntry(text))
        .map((text) => ({ type: 'remove_history', text }));
      if (removeOps.length > 0) {
        const updated = applyLocalOnlyOpsList(next, removeOps);
        if (updated !== next) {
          next = updated;
          dirty = true;
          fallbackOps.push(...removeOps);
        }
        appliedIds.add(slot.entryId);
        newlyAppliedIds.push(slot.entryId);
        metaDirty = true;
      }
    }
  }

  if (localPreOps.length > 0) {
    const updated = applyLocalOnlyOpsList(next, localPreOps);
    if (updated !== next) {
      next = updated;
      dirty = true;
      fallbackOps.push(...localPreOps);
    }
  }

  if (dirty || newlyAppliedIds.length > 0 || (store.exists && metaDirty)) {
    if (scope) {
      const res = writeLocalOnlyStoreRecord(scope, next, Array.from(appliedIds));
      if (!res.persisted && (fallbackOps.length > 0 || newlyAppliedIds.length > 0)) {
        stashUnpersistedLocalOnlyFallback(scope.scopeKey, fallbackOps, newlyAppliedIds);
      }
      return res.data;
    }
    _inMemoryLocalOnly = next;
  }
  return next;
}

function resetPendingInvalidations(): void {
  _pendingBlindInvalidation = false;
  _pendingRemoteVersions.clear();
}

function recordPendingRemoteVersion(version: string): void {
  if (_pendingBlindInvalidation) return;
  if (_pendingRemoteVersions.size >= MAX_PENDING_REMOTE_VERSIONS) {
    _pendingBlindInvalidation = true;
    _pendingRemoteVersions.clear();
    return;
  }
  _pendingRemoteVersions.add(version);
}

function recordKnownOwnPutVersion(version: string): void {
  _pendingRemoteVersions.delete(version);
  if (_knownOwnPutVersionSet.has(version)) return;
  _knownOwnPutVersionSet.add(version);
  _knownOwnPutVersionOrder.push(version);
  if (_knownOwnPutVersionOrder.length > MAX_KNOWN_OWN_PUT_VERSIONS) {
    const oldest = _knownOwnPutVersionOrder.shift();
    if (oldest !== undefined) _knownOwnPutVersionSet.delete(oldest);
  }
}

function isKnownOwnEchoVersion(version: string | null): boolean {
  return version !== null && (_knownOwnPutVersionSet.has(version) || version === _serverVersion);
}

function hasPendingInvalidation(): boolean {
  return _pendingBlindInvalidation || _pendingRemoteVersions.size > 0;
}

function drainPendingQuickDataRevalidate(binding?: AuthBinding | null): void {
  if (_inFlightSaves > 0 || _inFlightFetches > 0) return;
  if (!hasPendingInvalidation()) return;
  if (binding && !isBindingCurrent(binding)) {
    resetPendingInvalidations();
    return;
  }
  if (!quickDataResource.hasSubscribers()) {
    resetPendingInvalidations();
    return;
  }
  quickDataResource.invalidate();
}

function resetInMemoryQuickDataForAuthChange(revalidateSubscribers: boolean): void {
  if (_debounceTimer) {
    clearTimeout(_debounceTimer);
    _debounceTimer = null;
  }
  _pendingSaveTuple = null;
  abortBindingAndInFlightRequests(_boundBinding);
  _hasHydratedFromServer = false;
  _mutatedBeforeHydration = false;
  _lastPermanent4xxWarnAt = 0;
  _saveRevision += 1;
  _inFlightFetches = 0;
  _fetchEpoch += 1;
  _lastFetchFailed = false;
  _pendingRetryOnFetchFailure = false;
  _fetchSawLocalMutation = false;
  resetPendingInvalidations();
  _knownOwnPutVersionSet.clear();
  _knownOwnPutVersionOrder.length = 0;
  _baseline = null;
  _syncedData = EMPTY_QUICK_DATA;
  _inMemoryLocalOnly = EMPTY_QUICK_DATA;
  clearUnpersistedLocalOnlyFallback();
  _serverVersion = null;
  _boundBinding = captureCurrentBinding();
  _pendingRemovedAllTexts.clear();
  _preHydrationOps = [];
  _pendingPhraseAdds.clear();
  _pendingCommandAdds.clear();
  quickDataResource.mutate(EMPTY_QUICK_DATA);
  if (revalidateSubscribers && quickDataResource.hasSubscribers()) {
    quickDataResource.invalidate();
  }
}

function ensureAuthChangeSubscription(): void {
  if (_authUnsubscribe) return;
  try {
    const fn = (apiModule as { subscribeAuthIdentityChange?: unknown }).subscribeAuthIdentityChange;
    if (typeof fn === 'function') {
      _authUnsubscribe = (fn as (listener: () => void) => () => void)(() => {
        resetInMemoryQuickDataForAuthChange(true);
      });
    }
  } catch { /* ignore */ }
}

// ── Pending-add tracking ─────────────────────────────────────────────────
// User-added custom phrases/commands are persisted via a 2-second debounced
// PUT. In a few uncommon scenarios that window is wide enough to lose data:
//
//   1. The shared resource's `invalidate()` (e.g. tab visibility refresh)
//      triggers a re-fetch. The fetcher returned server data as-is, which
//      OVERWROTE the optimistic resource value containing the just-added
//      phrase. The phrase vanished from the UI; if the user then mutated
//      again, the new `scheduleSave` cancelled the original closure-captured
//      timer, and the phrase was never persisted.
//
//   2. The user closed/reloaded the tab inside the 2-second debounce window.
//      The timer never fired, so the addition was lost server-side.
//
// Fix: track every unsaved phrase/command addition in module-level Sets.
// `applyPendingAdds` layers them onto every server response so optimistic
// items survive `invalidate()`, and the visibility/pagehide handlers flush
// the pending PUT synchronously via fetch `keepalive`. Successful saves
// clear the in-flight snapshot from the pending sets; failures keep them
// in place so the next mutation (or next flush) will retry.
const _pendingPhraseAdds = new Set<string>();
const _pendingCommandAdds = new Set<string>();

function normalizeStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function normalizeQuickData(raw: unknown): QuickData {
  const data = raw && typeof raw === 'object' ? raw as Partial<QuickData> : {};
  const sessionHistoryMap = new Map<string, string[]>();
  if (data.sessionHistory && typeof data.sessionHistory === 'object' && !Array.isArray(data.sessionHistory)) {
    for (const [session, entries] of Object.entries(data.sessionHistory)) {
      sessionHistoryMap.set(session, normalizeStringList(entries).slice(0, SESSION_HISTORY_MAX));
    }
  }
  return buildQuickDataWithPrunedTimestamps(
    normalizeStringList(data.history).slice(0, GLOBAL_HISTORY_MAX),
    Object.fromEntries(sessionHistoryMap),
    data.historyTimestamps,
    data.sessionHistoryTimestamps,
    normalizeStringList(data.commands).slice(0, CUSTOM_LIST_MAX),
    normalizeStringList(data.phrases).slice(0, CUSTOM_LIST_MAX),
  );
}

/**
 * Strip entries longer than 500 UTF-16 code units and enforce the server 200-item
 * ceiling across all arrays so client PUT bodies and baselines match server rules.
 */
export function sanitizeQuickDataForSync(data: QuickData): QuickData {
  const sessionHistoryMap = new Map<string, string[]>();
  for (const [session, entries] of Object.entries(data.sessionHistory)) {
    const syncEntries = entries.filter(isSyncableQuickDataEntry).slice(0, SESSION_HISTORY_MAX);
    sessionHistoryMap.set(session, syncEntries);
  }
  return buildQuickDataWithPrunedTimestamps(
    data.history.filter(isSyncableQuickDataEntry).slice(0, GLOBAL_HISTORY_MAX),
    Object.fromEntries(sessionHistoryMap),
    data.historyTimestamps,
    data.sessionHistoryTimestamps,
    data.commands.filter(isSyncableQuickDataEntry).slice(-CUSTOM_LIST_MAX),
    data.phrases.filter(isSyncableQuickDataEntry).slice(-CUSTOM_LIST_MAX),
  );
}

function unionServerLocal(server: string[], local: string[]): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const item of [...server, ...local]) {
    if (seen.has(item)) continue;
    seen.add(item);
    merged.push(item);
  }
  return merged;
}

function mergeOrderedHistoryLists(
  baselineList: readonly string[],
  localList: readonly string[],
  serverList: readonly string[],
  baselineTsMap: Record<string, number> | undefined,
  localTsMap: Record<string, number> | undefined,
  serverTsMap: Record<string, number> | undefined,
  removedAllSet: ReadonlySet<string>,
  max: number,
): { entries: string[]; timestamps: Record<string, number> | undefined } {
  const baselineSet = new Set(baselineList);
  const localSet = new Set(localList);
  const removed = new Set<string>();
  for (const item of baselineList) {
    if (!localSet.has(item)) removed.add(item);
  }
  for (const item of removedAllSet) {
    if (!localSet.has(item)) removed.add(item);
  }

  // Extract ONLY local additions and genuine local re-sends (newer timestamp
  // than baseline). Unmodified baseline items follow the server's existence
  // and timestamp so deletes performed on another device are never revived.
  const localAddedOrUpdated: string[] = [];
  const localAddedOrUpdatedSet = new Set<string>();
  for (const item of localList) {
    const inBaseline = baselineSet.has(item);
    const baseTs = validTimestamp(readOwnRecordValue(baselineTsMap, item));
    const localTs = validTimestamp(readOwnRecordValue(localTsMap, item));
    const isAdded = !inBaseline;
    const isUpdated = inBaseline && localTs !== undefined && localTs > (baseTs ?? -1);
    if (isAdded || isUpdated) {
      localAddedOrUpdated.push(item);
      localAddedOrUpdatedSet.add(item);
    }
  }

  const survivingServer = serverList.filter((item) => !removed.has(item));
  const combined: string[] = [];
  const seen = new Set<string>();
  for (const item of [...localAddedOrUpdated, ...survivingServer]) {
    if (seen.has(item)) continue;
    seen.add(item);
    combined.push(item);
  }

  const tsMap = new Map<string, number>();
  for (const item of combined) {
    const serverTs = validTimestamp(readOwnRecordValue(serverTsMap, item));
    const localTs = localAddedOrUpdatedSet.has(item)
      ? validTimestamp(readOwnRecordValue(localTsMap, item))
      : undefined;
    const best = localTs !== undefined && serverTs !== undefined
      ? Math.max(localTs, serverTs)
      : (localTs ?? serverTs);
    if (best !== undefined) tsMap.set(item, best);
  }
  const ordered = tsMap.size > 0
    ? combined
        .map((item, idx) => ({ item, idx, ts: tsMap.get(item) ?? -1 }))
        .sort((a, b) => (b.ts !== a.ts ? b.ts - a.ts : a.idx - b.idx))
        .map((entry) => entry.item)
    : combined;
  const entries = ordered.slice(0, max);
  const timestamps = pruneTimestampMap(entries, Object.fromEntries(tsMap));
  return { entries, timestamps };
}

function mergeCustomListThreeWay(
  baselineList: readonly string[],
  localList: readonly string[],
  serverList: readonly string[],
): string[] {
  const localSet = new Set(localList);
  const removed = new Set(baselineList.filter((item) => !localSet.has(item)));
  const added = localList.filter((item) => !baselineList.includes(item));
  return unionServerLocal(serverList.filter((item) => !removed.has(item)), added).slice(-CUSTOM_LIST_MAX);
}

export function mergeQuickDataThreeWay(
  baseline: QuickData,
  local: QuickData,
  server: QuickData,
  removedAllTexts?: readonly string[],
): QuickData {
  const removedAllSet = new Set<string>(removedAllTexts ?? []);
  const globalMerged = mergeOrderedHistoryLists(
    baseline.history,
    local.history,
    server.history,
    baseline.historyTimestamps,
    local.historyTimestamps,
    server.historyTimestamps,
    removedAllSet,
    GLOBAL_HISTORY_MAX,
  );
  const sessionNames = new Set([
    ...Object.keys(baseline.sessionHistory),
    ...Object.keys(local.sessionHistory),
    ...Object.keys(server.sessionHistory),
  ]);
  const sessionHistoryMap = new Map<string, string[]>();
  const sessionTsMap = new Map<string, Record<string, number>>();
  for (const session of sessionNames) {
    const mergedSession = mergeOrderedHistoryLists(
      readOwnRecordValue(baseline.sessionHistory, session) ?? [],
      readOwnRecordValue(local.sessionHistory, session) ?? [],
      readOwnRecordValue(server.sessionHistory, session) ?? [],
      readOwnRecordValue(baseline.sessionHistoryTimestamps, session),
      readOwnRecordValue(local.sessionHistoryTimestamps, session),
      readOwnRecordValue(server.sessionHistoryTimestamps, session),
      removedAllSet,
      SESSION_HISTORY_MAX,
    );
    sessionHistoryMap.set(session, mergedSession.entries);
    if (mergedSession.timestamps) sessionTsMap.set(session, mergedSession.timestamps);
  }
  return buildQuickDataWithPrunedTimestamps(
    globalMerged.entries,
    Object.fromEntries(sessionHistoryMap),
    globalMerged.timestamps,
    Object.fromEntries(sessionTsMap),
    mergeCustomListThreeWay(baseline.commands, local.commands, server.commands),
    mergeCustomListThreeWay(baseline.phrases, local.phrases, server.phrases),
  );
}

export function mergeQuickDataForHydration(server: QuickData, local: QuickData): QuickData {
  return mergeQuickDataThreeWay(EMPTY_QUICK_DATA, local, server);
}

function removeHistoryFromData(data: QuickData, text: string): QuickData {
  const inGlobal = data.history.includes(text);
  let inAnySession = false;
  const nextSessionHistoryMap = new Map<string, string[]>();
  for (const [session, list] of Object.entries(data.sessionHistory)) {
    if (list.includes(text)) {
      inAnySession = true;
      nextSessionHistoryMap.set(session, list.filter((h) => h !== text));
    } else {
      nextSessionHistoryMap.set(session, list);
    }
  }
  if (!inGlobal && !inAnySession) return data;
  return buildQuickDataWithPrunedTimestamps(
    inGlobal ? data.history.filter((h) => h !== text) : data.history,
    Object.fromEntries(nextSessionHistoryMap),
    data.historyTimestamps,
    data.sessionHistoryTimestamps,
    data.commands,
    data.phrases,
  );
}

function applyPreHydrationOp(data: QuickData, op: PreHydrationOp): QuickData {
  switch (op.type) {
    case 'record_history':
      return recordHistoryEntry(data, op.text, op.sessionName, op.ts);
    case 'remove_history':
      return removeHistoryFromData(data, op.text);
    case 'remove_session_history': {
      const sh = readOwnRecordValue(data.sessionHistory, op.sessionName) ?? [];
      if (!sh.includes(op.text)) return data;
      return buildQuickDataWithPrunedTimestamps(
        data.history,
        mapWithEntry(data.sessionHistory, op.sessionName, sh.filter((h) => h !== op.text)),
        data.historyTimestamps,
        data.sessionHistoryTimestamps,
        data.commands,
        data.phrases,
      );
    }
    case 'clear_history':
      return buildQuickDataWithPrunedTimestamps([], {}, undefined, undefined, data.commands, data.phrases);
    case 'clear_session_history': {
      if ((readOwnRecordValue(data.sessionHistory, op.sessionName) ?? []).length === 0) return data;
      return buildQuickDataWithPrunedTimestamps(
        data.history,
        mapWithEntry(data.sessionHistory, op.sessionName, []),
        data.historyTimestamps,
        data.sessionHistoryTimestamps,
        data.commands,
        data.phrases,
      );
    }
    case 'add_command':
      return data.commands.includes(op.cmd)
        ? data
        : { ...data, commands: [...data.commands, op.cmd].slice(-CUSTOM_LIST_MAX) };
    case 'remove_command':
      return data.commands.includes(op.cmd)
        ? { ...data, commands: data.commands.filter((c) => c !== op.cmd) }
        : data;
    case 'add_phrase':
      return data.phrases.includes(op.phrase)
        ? data
        : { ...data, phrases: [...data.phrases, op.phrase].slice(-CUSTOM_LIST_MAX) };
    case 'remove_phrase':
      return data.phrases.includes(op.phrase)
        ? { ...data, phrases: data.phrases.filter((p) => p !== op.phrase) }
        : data;
  }
}

function applyPreHydrationOps(base: QuickData, ops: readonly PreHydrationOp[]): QuickData {
  let acc = base;
  for (const op of ops) acc = applyPreHydrationOp(acc, op);
  return acc;
}

/**
 * Layer pending (unsaved) custom additions onto a server snapshot so an
 * `invalidate()`-triggered re-fetch never wipes optimistic state. Only
 * additions are tracked — removals fall through to the closure-captured
 * `data` payload in the in-flight PUT, which already conveys deletes
 * correctly.
 */
function applyPendingAdds(server: QuickData): QuickData {
  if (_pendingPhraseAdds.size === 0 && _pendingCommandAdds.size === 0) return server;
  const phrases = server.phrases.slice();
  for (const p of _pendingPhraseAdds) if (!phrases.includes(p)) phrases.push(p);
  const commands = server.commands.slice();
  for (const c of _pendingCommandAdds) if (!commands.includes(c)) commands.push(c);
  return {
    ...server,
    phrases: phrases.slice(-CUSTOM_LIST_MAX),
    commands: commands.slice(-CUSTOM_LIST_MAX),
  };
}

function utf8ByteLength(str: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str).byteLength;
  return str.length * 3;
}

function makePendingEntryId(clientId: string, rev: number): string {
  return `${clientId}:${rev}`;
}

function buildPendingSnapshotRecord(
  scope: AuthoritativeAuthScope,
  rev: number,
  target: QuickData,
  extraRemovedAll?: readonly string[],
  clientId = _clientInstanceId,
  baselineOverride?: QuickData,
): PendingQuickDataSnapshot {
  const syncTarget = sanitizeQuickDataForSync(target);
  const removedSet = new Set<string>(_pendingRemovedAllTexts);
  if (extraRemovedAll) {
    for (const item of extraRemovedAll) removedSet.add(item);
  }
  const targetGlobal = new Set(syncTarget.history);
  for (const item of Array.from(removedSet)) {
    if (targetGlobal.has(item) || !isSyncableQuickDataEntry(item)) removedSet.delete(item);
  }
  return {
    v: 3,
    entryId: makePendingEntryId(clientId, rev),
    clientId,
    scopeKey: scope.scopeKey,
    updatedAt: Date.now(),
    baseline: sanitizeQuickDataForSync(baselineOverride ?? _baseline ?? EMPTY_QUICK_DATA),
    target: syncTarget,
    ...(removedSet.size > 0 ? { removedAllTexts: Array.from(removedSet) } : {}),
  };
}

function buildPutBody(data: QuickData, expectedVersion: string | null | undefined): string {
  const syncData = sanitizeQuickDataForSync(data);
  return expectedVersion
    ? JSON.stringify({ data: syncData, expectedVersion })
    : JSON.stringify({ data: syncData });
}

function extractPermanent4xxInfo(err: unknown): { status: number; error: string } | null {
  if (!err || typeof err !== 'object') return null;
  const status = (err as { status?: unknown }).status;
  if (typeof status !== 'number' || status < 400 || status >= 500 || status === 408 || status === 409 || status === 429) {
    return null;
  }
  const explicitCode = (err as { code?: unknown }).code;
  if (typeof explicitCode === 'string' && explicitCode) {
    return { status, error: explicitCode };
  }
  const rawBody = (err as { body?: unknown }).body;
  if (typeof rawBody === 'string') {
    try {
      const parsed = JSON.parse(rawBody) as { error?: unknown; code?: unknown } | null;
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.error === 'string' && parsed.error) return { status, error: parsed.error };
        if (typeof parsed.code === 'string' && parsed.code) return { status, error: parsed.code };
      }
    } catch { /* ignore */ }
  }
  const msg = err instanceof Error && err.message ? err.message : `http_${status}`;
  return { status, error: msg.slice(0, 120) };
}

const MAX_CAS_CONFLICT_RETRIES = 4;

function isStructuredAuthIdentityError(rawBody: string): boolean {
  try {
    const fn = (apiModule as { isAuthIdentityChangedBody?: unknown }).isAuthIdentityChangedBody;
    if (typeof fn === 'function') return Boolean((fn as (b: string) => boolean)(rawBody));
  } catch { /* fallback */ }
  const trimmed = rawBody.trim();
  if (trimmed === 'auth_identity_changed' || trimmed === 'expected_user_id_mismatch') return true;
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown; code?: unknown } | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const topCode = typeof parsed.error === 'string'
      ? parsed.error
      : typeof parsed.code === 'string'
        ? parsed.code
        : '';
    return topCode === 'auth_identity_changed' || topCode === 'expected_user_id_mismatch';
  } catch {
    return false;
  }
}

async function resolveVersionConflictSnapshot(
  err: unknown,
  signal: AbortSignal,
): Promise<{ data: QuickData; version: string } | null> {
  if (!err || typeof err !== 'object') return null;
  if ((err as { status?: unknown }).status !== 409) return null;
  const rawBody = (err as { body?: unknown }).body;
  if (typeof rawBody === 'string') {
    if (isStructuredAuthIdentityError(rawBody)) return null;
    try {
      const parsed = JSON.parse(rawBody) as { error?: unknown; code?: unknown; data?: unknown; version?: unknown } | null;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const topCode = typeof parsed.error === 'string'
        ? parsed.error
        : typeof parsed.code === 'string'
          ? parsed.code
          : '';
      if (topCode !== 'version_conflict') return null;
      if (parsed.data && typeof parsed.version === 'string' && parsed.version) {
        return { data: normalizeQuickData(parsed.data), version: parsed.version };
      }
      const latest = await apiFetch<{ data: QuickData; version?: string }>('/api/quick-data', { signal });
      if (typeof latest?.version !== 'string' || !latest.version) return null;
      return { data: normalizeQuickData(latest.data), version: latest.version };
    } catch {
      return null;
    }
  }
  const errCode = (err as { code?: unknown }).code;
  if (errCode !== 'version_conflict') return null;
  const latest = await apiFetch<{ data: QuickData; version?: string }>('/api/quick-data', { signal });
  if (typeof latest?.version !== 'string' || !latest.version) return null;
  return { data: normalizeQuickData(latest.data), version: latest.version };
}

function scheduleSave(data: QuickData, canPersist: boolean): void {
  if (!canPersist) return;
  const binding = _pendingSaveTuple?.binding ?? _boundBinding ?? captureCurrentBinding();
  if (!isBindingCurrent(binding)) {
    abortBindingAndInFlightRequests(binding);
    return;
  }
  const rev = ++_saveRevision;
  const clientId = _clientInstanceId;
  const entryId = makePendingEntryId(clientId, rev);
  const baselineSnapshot = _pendingSaveTuple ? _pendingSaveTuple.baselineSnapshot : (_baseline ?? EMPTY_QUICK_DATA);
  const expectedVersion = _pendingSaveTuple ? _pendingSaveTuple.expectedVersion : _serverVersion;
  const removedAllTexts = Array.from(_pendingRemovedAllTexts);
  const tuple: PendingSaveTuple = {
    revision: rev,
    entryId,
    clientId,
    binding,
    baselineSnapshot,
    expectedVersion,
    target: data,
    removedAllTexts,
  };
  _pendingSaveTuple = tuple;
  if (binding.scope) {
    writePendingSnapshot(binding.scope, buildPendingSnapshotRecord(binding.scope, rev, data, removedAllTexts, clientId, baselineSnapshot));
  }
  if (_debounceTimer) clearTimeout(_debounceTimer);
  _debounceTimer = setTimeout(() => {
    _debounceTimer = null;
    const activeTuple = _pendingSaveTuple;
    _pendingSaveTuple = null;
    if (!activeTuple) return;
    runSave(activeTuple.target, {
      revision: activeTuple.revision,
      entryId: activeTuple.entryId,
      clientId: activeTuple.clientId,
      binding: activeTuple.binding,
      baselineSnapshot: activeTuple.baselineSnapshot,
      expectedVersion: activeTuple.expectedVersion,
      removedAllTexts: activeTuple.removedAllTexts,
    });
  }, 2000);
}

/**
 * Fire a PUT for the supplied snapshot. Enforces optimistic CAS (`expectedVersion`)
 * when supported by the server: on 409 conflict, fetches/reads the latest server
 * snapshot, rebases this operation's 3-way delta onto it, updates local backup &
 * UI safely, and retries without overwriting newer out-of-order commits.
 */
function runSave(
  data: QuickData,
  opts: {
    keepalive?: boolean;
    revision: number;
    entryId: string;
    clientId: string;
    binding: AuthBinding;
    baselineSnapshot: QuickData;
    expectedVersion: string | null;
    removedAllTexts: readonly string[];
    consolidatedSlots?: readonly PendingQuickDataSlot[];
  },
): void {
  if (!isBindingCurrent(opts.binding)) {
    abortBindingAndInFlightRequests(opts.binding);
    return;
  }
  const snapPhraseAdds = new Set(_pendingPhraseAdds);
  const snapCommandAdds = new Set(_pendingCommandAdds);
  const snapRemovedAll = new Set(_pendingRemovedAllTexts);
  const ctrl = opts.binding.controller;
  _inFlightControllers.add(ctrl);
  _inFlightSaves += 1;

  void (async () => {
    let currTarget = data;
    let currBaseline = sanitizeQuickDataForSync(opts.baselineSnapshot);
    let currExpectedVersion = opts.expectedVersion;
    const currRemovedAll = opts.removedAllTexts;

    try {
      for (let attempt = 0; attempt <= MAX_CAS_CONFLICT_RETRIES; attempt += 1) {
        if (!isBindingCurrent(opts.binding)) return;
        const init: RequestInit = {
          method: 'PUT',
          body: buildPutBody(currTarget, currExpectedVersion),
          signal: ctrl.signal,
        };
        if (opts.keepalive && attempt === 0) init.keepalive = true;

        try {
          const putRes = await apiFetch<{ ok?: boolean; version?: string } | undefined>('/api/quick-data', init);
          if (!isBindingCurrent(opts.binding)) return;
          for (const p of snapPhraseAdds) _pendingPhraseAdds.delete(p);
          for (const c of snapCommandAdds) _pendingCommandAdds.delete(c);
          for (const r of snapRemovedAll) _pendingRemovedAllTexts.delete(r);
          _baseline = sanitizeQuickDataForSync(currTarget);
          if (typeof putRes?.version === 'string' && putRes.version) {
            _serverVersion = putRes.version;
            recordKnownOwnPutVersion(putRes.version);
          }
          if (_saveRevision === opts.revision && _pendingSaveTuple === null) {
            _syncedData = _baseline;
          }
          if (attempt > 0 && _saveRevision === opts.revision) {
            const latestLocalOnly = readLocalOnlySnapshot(opts.binding.scope);
            quickDataResource.mutate(composeQuickDataView(applyPendingAdds(_baseline), latestLocalOnly));
          }
          if (opts.binding.scope) {
            const ownKey = getQuickDataPendingStorageKey(opts.binding.scope, opts.clientId);
            if (ownKey) {
              clearPendingSlotIfEntryId(ownKey, opts.binding.scope.scopeKey, opts.entryId);
            }
            if (opts.consolidatedSlots?.length) {
              settleConsolidatedPendingSlotsAfterSync(opts.binding.scope, opts.consolidatedSlots);
            }
          }
          return;
        } catch (err) {
          if (ctrl.signal.aborted || !isBindingCurrent(opts.binding)) return;
          let conflict: { data: QuickData; version: string } | null = null;
          try {
            conflict = await resolveVersionConflictSnapshot(err, ctrl.signal);
          } catch {
            return;
          }
          if (!conflict) {
            const permanent4xx = extractPermanent4xxInfo(err);
            if (permanent4xx) {
              const now = Date.now();
              if (now - _lastPermanent4xxWarnAt >= PERMANENT_4XX_WARN_INTERVAL_MS) {
                _lastPermanent4xxWarnAt = now;
                console.warn('[quick-data] permanent 4xx save rejection:', permanent4xx);
              }
              return;
            }
            console.error('[quick-data] save failed:', err);
            return;
          }
          if (ctrl.signal.aborted || !isBindingCurrent(opts.binding)) return;

          if (_saveRevision !== opts.revision) {
            // A newer local edit already superseded this save in this tab. If it
            // is still in its debounce window, rebase the active tuple + UI + backup
            // atomically onto the latest server snapshot; otherwise leave the already
            // in-flight newer request to resolve its own CAS conflict untouched.
            rebasePendingDebounceTupleOntoServer(conflict.data, conflict.version, opts.binding);
            return;
          }

          const syncedConflict = sanitizeQuickDataForSync(conflict.data);
          _baseline = syncedConflict;
          _serverVersion = conflict.version;
          if (conflict.version) _pendingRemoteVersions.delete(conflict.version);

          if (attempt >= MAX_CAS_CONFLICT_RETRIES) {
            console.error('[quick-data] save conflict retry budget exhausted');
            return;
          }

          const rebasedTarget = mergeQuickDataThreeWay(currBaseline, currTarget, syncedConflict, currRemovedAll);
          _syncedData = rebasedTarget;
          const latestLocalOnly = readLocalOnlySnapshot(opts.binding.scope);
          quickDataResource.mutate(composeQuickDataView(applyPendingAdds(rebasedTarget), latestLocalOnly));
          if (opts.binding.scope) {
            writePendingSnapshot(
              opts.binding.scope,
              buildPendingSnapshotRecord(
                opts.binding.scope,
                opts.revision,
                rebasedTarget,
                currRemovedAll,
                opts.clientId,
                syncedConflict,
              ),
            );
          }
          currBaseline = syncedConflict;
          currTarget = rebasedTarget;
          currExpectedVersion = conflict.version;
        }
      }
    } finally {
      _inFlightControllers.delete(ctrl);
      _inFlightSaves = Math.max(0, _inFlightSaves - 1);
      drainPendingQuickDataRevalidate(opts.binding);
    }
  })();
}

/**
 * Flush a pending debounced save during page hide / unload.
 * Stores an account-bound, per-tab-unique pending snapshot before attempting
 * network delivery; skips `keepalive` above Chromium's 64 KiB cap.
 */
function flushPendingSave(): void {
  if (!_debounceTimer || !_hasHydratedFromServer) return;
  clearTimeout(_debounceTimer);
  _debounceTimer = null;
  const tuple = _pendingSaveTuple;
  _pendingSaveTuple = null;
  if (!tuple || !isBindingCurrent(tuple.binding)) {
    abortBindingAndInFlightRequests(tuple?.binding ?? _boundBinding);
    return;
  }
  const data = tuple.target;
  if (tuple.binding.scope) {
    writePendingSnapshot(
      tuple.binding.scope,
      buildPendingSnapshotRecord(
        tuple.binding.scope,
        tuple.revision,
        data,
        tuple.removedAllTexts,
        tuple.clientId,
        tuple.baselineSnapshot,
      ),
    );
  }
  const body = buildPutBody(data, tuple.expectedVersion);
  if (utf8ByteLength(body) <= KEEPALIVE_SAFE_BODY_BYTES) {
    runSave(data, {
      keepalive: true,
      revision: tuple.revision,
      entryId: tuple.entryId,
      clientId: tuple.clientId,
      binding: tuple.binding,
      baselineSnapshot: tuple.baselineSnapshot,
      expectedVersion: tuple.expectedVersion,
      removedAllTexts: tuple.removedAllTexts,
    });
  } else {
    runSave(data, {
      revision: tuple.revision,
      entryId: tuple.entryId,
      clientId: tuple.clientId,
      binding: tuple.binding,
      baselineSnapshot: tuple.baselineSnapshot,
      expectedVersion: tuple.expectedVersion,
      removedAllTexts: tuple.removedAllTexts,
    });
  }
}

function consolidatePendingSlots(
  server: QuickData,
  slots: readonly PendingQuickDataSlot[],
  scope: AuthoritativeAuthScope | null = null,
): { merged: QuickData; removedAllTexts: string[]; hasUnconfirmedSync: boolean } {
  let merged = server;
  let hasUnconfirmedSync = false;
  const removedAllSet = new Set<string>();
  for (const slot of slots) {
    if (isSlotSyncConfirmed(scope, slot)) {
      continue;
    }
    hasUnconfirmedSync = true;
    merged = mergeQuickDataThreeWay(
      slot.snapshot.baseline,
      slot.snapshot.target,
      merged,
      slot.snapshot.removedAllTexts,
    );
    if (slot.snapshot.removedAllTexts) {
      for (const item of slot.snapshot.removedAllTexts) {
        if (isSyncableQuickDataEntry(item)) removedAllSet.add(item);
      }
    }
  }
  const mergedGlobal = new Set(merged.history);
  for (const item of Array.from(removedAllSet)) {
    if (mergedGlobal.has(item)) removedAllSet.delete(item);
  }
  return { merged, removedAllTexts: Array.from(removedAllSet), hasUnconfirmedSync };
}

function rebasePendingDebounceTupleOntoServer(
  server: QuickData,
  serverVersion: string | null,
  binding: AuthBinding,
): QuickData | null {
  const activePendingTuple = _pendingSaveTuple;
  if (activePendingTuple === null || _debounceTimer === null) return null;
  const syncedServer = sanitizeQuickDataForSync(server);
  const rebasedTarget = mergeQuickDataThreeWay(
    sanitizeQuickDataForSync(activePendingTuple.baselineSnapshot),
    sanitizeQuickDataForSync(activePendingTuple.target),
    syncedServer,
    activePendingTuple.removedAllTexts,
  );
  const rebasedGlobalSet = new Set(rebasedTarget.history);
  const rebasedRemovedAll = activePendingTuple.removedAllTexts.filter((item) => !rebasedGlobalSet.has(item));
  _baseline = syncedServer;
  _syncedData = rebasedTarget;
  _serverVersion = serverVersion;
  if (serverVersion) _pendingRemoteVersions.delete(serverVersion);
  _pendingSaveTuple = {
    ...activePendingTuple,
    baselineSnapshot: syncedServer,
    expectedVersion: serverVersion,
    target: rebasedTarget,
    removedAllTexts: rebasedRemovedAll,
  };
  if (binding.scope) {
    writePendingSnapshot(
      binding.scope,
      buildPendingSnapshotRecord(
        binding.scope,
        activePendingTuple.revision,
        rebasedTarget,
        rebasedRemovedAll,
        activePendingTuple.clientId,
        syncedServer,
      ),
    );
  }
  const latestLocalOnly = readLocalOnlySnapshot(binding.scope);
  const rebasedView = composeQuickDataView(applyPendingAdds(rebasedTarget), latestLocalOnly);
  quickDataResource.mutate(rebasedView);
  return rebasedView;
}

function applyFetchedQuickDataSnapshot(
  server: QuickData,
  serverVersion: string | null,
  fetchBinding: AuthBinding,
): QuickData {
  const hadPriorHydration = _hasHydratedFromServer;
  _hasHydratedFromServer = true;
  _boundBinding = fetchBinding;
  const rebasedView = hadPriorHydration
    ? rebasePendingDebounceTupleOntoServer(server, serverVersion, fetchBinding)
    : null;
  if (rebasedView !== null) {
    _fetchSawLocalMutation = false;
    return rebasedView;
  }
  if (hadPriorHydration && _inFlightSaves > 0) {
    if (serverVersion && !isKnownOwnEchoVersion(serverVersion)) {
      recordPendingRemoteVersion(serverVersion);
    } else if (!serverVersion) {
      _pendingBlindInvalidation = true;
    }
    const latestLocalOnly = readLocalOnlySnapshot(fetchBinding.scope);
    return composeQuickDataView(applyPendingAdds(_syncedData), latestLocalOnly);
  }
  _serverVersion = serverVersion;
  const syncedServer = sanitizeQuickDataForSync(server);
  const shouldReplayPending = _debounceTimer === null && _inFlightSaves === 0;
  const pendingSlots = shouldReplayPending ? readPendingSnapshots(fetchBinding.scope) : [];
  if (_mutatedBeforeHydration || pendingSlots.length > 0) {
    const preOps = _preHydrationOps.splice(0);
    _mutatedBeforeHydration = false;
    const consolidated = pendingSlots.length > 0
      ? consolidatePendingSlots(syncedServer, pendingSlots, fetchBinding.scope)
      : { merged: syncedServer, removedAllTexts: [] as string[], hasUnconfirmedSync: false };
    const syncedBeforePreOps = consolidated.merged;
    let mergedSync = syncedBeforePreOps;
    const syncPreOps = preOps.filter(isSyncHistoryClearOrSyncOp);
    if (syncPreOps.length > 0) {
      mergedSync = sanitizeQuickDataForSync(applyPreHydrationOps(mergedSync, syncPreOps));
    }
    const hasPreHydrationSyncDelta = syncPreOps.length > 0
      && mergedSync !== syncedBeforePreOps
      && JSON.stringify(mergedSync) !== JSON.stringify(syncedBeforePreOps);
    const localOnly = replayPendingLocalOnlySlots(
      fetchBinding.scope,
      pendingSlots,
      filterLocalOnlyOps(preOps),
    );
    _baseline = syncedServer;
    _syncedData = mergedSync;
    if (consolidated.removedAllTexts.length > 0) {
      const mergedGlobal = new Set(mergedSync.history);
      for (const item of consolidated.removedAllTexts) {
        if (!mergedGlobal.has(item)) _pendingRemovedAllTexts.add(item);
      }
    }
    const composedView = composeQuickDataView(applyPendingAdds(mergedSync), localOnly);
    _fetchSawLocalMutation = false;
    quickDataResource.mutate(composedView);
    if (pendingSlots.length > 0 && fetchBinding.scope) {
      if (consolidated.hasUnconfirmedSync) {
        const rev = ++_saveRevision;
        const clientId = _clientInstanceId;
        const entryId = makePendingEntryId(clientId, rev);
        const ownKey = getQuickDataPendingStorageKey(fetchBinding.scope, clientId);
        const diskAppliedIds = new Set(readDiskLocalOnlyStoreRecord(fetchBinding.scope).appliedPendingEntryIds);
        const ownKeyProtected = Boolean(
          ownKey && pendingSlots.some((s) => s.storageKey === ownKey && slotHasLocalOnlyPayload(s) && !diskAppliedIds.has(s.entryId)),
        );
        if (!ownKeyProtected) {
          writePendingSnapshot(
            fetchBinding.scope,
            buildPendingSnapshotRecord(fetchBinding.scope, rev, mergedSync, consolidated.removedAllTexts, clientId, syncedServer),
          );
        }
        runSave(mergedSync, {
          revision: rev,
          entryId,
          clientId,
          binding: fetchBinding,
          baselineSnapshot: syncedServer,
          expectedVersion: serverVersion,
          removedAllTexts: consolidated.removedAllTexts,
          consolidatedSlots: pendingSlots,
        });
      } else {
        // All slots already had their sync delta confirmed; clean up any whose local-only
        // payload is now confirmed persisted on disk without firing a redundant PUT.
        settleConsolidatedPendingSlotsAfterSync(fetchBinding.scope, pendingSlots);
        if (hasPreHydrationSyncDelta) {
          scheduleSave(mergedSync, true);
        }
      }
    } else if (hasPreHydrationSyncDelta) {
      scheduleSave(mergedSync, true);
    }
    return composedView;
  }
  _baseline = syncedServer;
  _syncedData = syncedServer;
  const latestLocalOnly = readLocalOnlySnapshot(fetchBinding.scope);
  const result = composeQuickDataView(applyPendingAdds(syncedServer), latestLocalOnly);
  if (_fetchSawLocalMutation) {
    _fetchSawLocalMutation = false;
    quickDataResource.mutate(result);
  }
  return result;
}

function buildOfflineFallbackQuickDataView(fetchBinding: AuthBinding): QuickData {
  const latestLocalOnly = readLocalOnlySnapshot(fetchBinding.scope);
  if (_hasHydratedFromServer) {
    return composeQuickDataView(applyPendingAdds(_syncedData), latestLocalOnly);
  }
  const slots = readPendingSnapshots(fetchBinding.scope);
  const consolidatedSync = slots.length > 0
    ? consolidatePendingSlots(EMPTY_QUICK_DATA, slots, fetchBinding.scope).merged
    : EMPTY_QUICK_DATA;
  const syncPreOps = _preHydrationOps.filter(isSyncHistoryClearOrSyncOp);
  const offlineSync = syncPreOps.length > 0
    ? sanitizeQuickDataForSync(applyPreHydrationOps(consolidatedSync, syncPreOps))
    : consolidatedSync;
  const offlineLocal = applyLocalOnlyOpsList(latestLocalOnly, filterLocalOnlyOps(_preHydrationOps));
  return composeQuickDataView(offlineSync, offlineLocal);
}

// Explicit annotation: the fetcher closure references `quickDataResource`
// (in both the merge-on-hydrate path and the keep-current-on-error path),
// so TS needs the type up front to avoid `implicitly any` in the cycle.
let quickDataResource: SharedResource<QuickData> = createSharedResource<QuickData>({
  fetcher: async () => {
    ensureAuthChangeSubscription();
    const fetchBinding = captureCurrentBinding();
    const ctrl = fetchBinding.controller;
    const localFetchEpoch = _fetchEpoch;
    _fetchSawLocalMutation = false;
    _inFlightControllers.add(ctrl);
    _inFlightFetches += 1;
    let lastFetchedSnapshot: { server: QuickData; serverVersion: string | null } | null = null;
    try {
      for (let pass = 0; pass < MAX_COALESCED_FETCH_PASSES; pass += 1) {
        resetPendingInvalidations();
        _pendingRetryOnFetchFailure = false;
        let res: { data: QuickData; version?: string };
        try {
          res = await apiFetch<{ data: QuickData; version?: string }>('/api/quick-data', { signal: ctrl.signal });
        } catch {
          if (!isBindingCurrent(fetchBinding)) {
            return EMPTY_QUICK_DATA;
          }
          _lastFetchFailed = true;
          const shouldRetry = (_pendingRetryOnFetchFailure || hasPendingInvalidation())
            && _inFlightSaves === 0
            && quickDataResource.hasSubscribers()
            && pass + 1 < MAX_COALESCED_FETCH_PASSES;
          if (shouldRetry) {
            _pendingRetryOnFetchFailure = false;
            continue;
          }
          if (_pendingRetryOnFetchFailure) {
            _pendingRetryOnFetchFailure = false;
            _pendingBlindInvalidation = true;
          }
          if (lastFetchedSnapshot !== null) {
            return applyFetchedQuickDataSnapshot(
              lastFetchedSnapshot.server,
              lastFetchedSnapshot.serverVersion,
              fetchBinding,
            );
          }
          return buildOfflineFallbackQuickDataView(fetchBinding);
        }

        if (!isBindingCurrent(fetchBinding)) {
          abortBindingAndInFlightRequests(fetchBinding);
          return normalizeQuickData(quickDataResource.peek().value ?? EMPTY_QUICK_DATA);
        }
        _lastFetchFailed = false;
        _pendingRetryOnFetchFailure = false;
        const server = normalizeQuickData(res.data);
        const serverVersion = typeof res.version === 'string' && res.version ? res.version : null;
        if (serverVersion) {
          _pendingRemoteVersions.delete(serverVersion);
        }
        lastFetchedSnapshot = { server, serverVersion };

        if (
          _inFlightSaves === 0
          && hasPendingInvalidation()
          && quickDataResource.hasSubscribers()
          && pass + 1 < MAX_COALESCED_FETCH_PASSES
        ) {
          continue;
        }
        return applyFetchedQuickDataSnapshot(server, serverVersion, fetchBinding);
      }
      if (lastFetchedSnapshot !== null) {
        return applyFetchedQuickDataSnapshot(
          lastFetchedSnapshot.server,
          lastFetchedSnapshot.serverVersion,
          fetchBinding,
        );
      }
      return buildOfflineFallbackQuickDataView(fetchBinding);
    } finally {
      _inFlightControllers.delete(ctrl);
      if (_fetchEpoch === localFetchEpoch) {
        _inFlightFetches = Math.max(0, _inFlightFetches - 1);
      }
    }
  },
});

function invalidateQuickData(): void {
  if (!quickDataResource.hasSubscribers()) return;
  if (_inFlightSaves > 0 || _inFlightFetches > 0) {
    _pendingBlindInvalidation = true;
    return;
  }
  quickDataResource.invalidate();
}

function handleQuickDataUpdatedFromServer(version?: string | null): void {
  const cleanVersion = typeof version === 'string' && version ? version : null;
  if (isKnownOwnEchoVersion(cleanVersion)) {
    return;
  }
  if (!quickDataResource.hasSubscribers()) return;
  if (_inFlightSaves > 0 || _inFlightFetches > 0) {
    if (cleanVersion) {
      recordPendingRemoteVersion(cleanVersion);
    } else {
      _pendingBlindInvalidation = true;
    }
    return;
  }
  quickDataResource.invalidate();
}

function handleQuickDataReconnect(opts?: QuickDataReconnectOptions): void {
  if (!quickDataResource.hasSubscribers()) return;
  if (_lastFetchFailed || opts?.isReconnect !== false) {
    invalidateQuickData();
    return;
  }
  if (_inFlightFetches > 0 || _inFlightSaves > 0) {
    _pendingRetryOnFetchFailure = true;
  }
}

registerQuickDataSyncListeners({
  onServerUpdate: handleQuickDataUpdatedFromServer,
  onReconnect: handleQuickDataReconnect,
});

export { notifyQuickDataUpdatedFromServer, notifyQuickDataReconnect };

function installQuickDataVisibilityListener(): void {
  ensureAuthChangeSubscription();
  if (_visibilityInstalled || typeof document === 'undefined') return;
  _visibilityHandler = () => {
    if (document.visibilityState === 'visible') {
      invalidateQuickData();
    } else if (document.visibilityState === 'hidden') {
      // Tab is going away (mobile background, window minimize, switch
      // tabs) — flush any pending debounced save synchronously so a
      // quick close/refresh doesn't drop the user's last edit.
      flushPendingSave();
    }
  };
  document.addEventListener('visibilitychange', _visibilityHandler);
  // `pagehide` is the most reliable unload signal across browsers
  // (especially mobile Safari, which throttles visibilitychange and
  // skips beforeunload on swipe-away). Pair it with the visibility
  // hook above for full coverage.
  if (typeof window !== 'undefined') {
    _focusHandler = () => {
      if (document.visibilityState === 'visible') {
        invalidateQuickData();
      }
    };
    window.addEventListener('focus', _focusHandler);
    _pageHideHandler = flushPendingSave;
    window.addEventListener('pagehide', _pageHideHandler);
  }
  _visibilityInstalled = true;
}

function updateQuickData(syncUpdater: (prevSync: QuickData) => QuickData, op?: PreHydrationOp): void {
  const binding = _pendingSaveTuple?.binding ?? _boundBinding ?? captureCurrentBinding();
  const hasPendingTuple = _pendingSaveTuple !== null && _debounceTimer !== null;
  const prevSync = hasPendingTuple
    ? sanitizeQuickDataForSync(_pendingSaveTuple!.target)
    : _syncedData;
  const nextSyncRaw = syncUpdater(prevSync);
  const nextSync = nextSyncRaw === prevSync ? prevSync : sanitizeQuickDataForSync(nextSyncRaw);
  const syncChanged = nextSync !== prevSync;
  const localOp = op && isLocalOnlyOp(op) ? op : undefined;

  let nextLocalOnly: QuickData;
  let localChanged = false;
  if (!_hasHydratedFromServer) {
    const prevPreLocal = binding.scope
      ? applyLocalOnlyOpsList(readLocalOnlySnapshot(binding.scope), filterLocalOnlyOps(_preHydrationOps))
      : _inMemoryLocalOnly;
    if (localOp) {
      const candidate = applyLocalOnlyOp(prevPreLocal, localOp);
      localChanged = candidate !== prevPreLocal;
      nextLocalOnly = candidate;
      if (localChanged) {
        _inMemoryLocalOnly = applyLocalOnlyOp(_inMemoryLocalOnly, localOp);
      }
    } else {
      nextLocalOnly = prevPreLocal;
    }
    if (!syncChanged && !localChanged) return;
    _syncedData = nextSync;
    _mutatedBeforeHydration = true;
    if (op) _preHydrationOps.push(op);
  } else {
    const prevLocal = readLocalOnlySnapshot(binding.scope);
    if (localOp) {
      nextLocalOnly = isBindingCurrent(binding)
        ? commitLocalOnlyOps(binding.scope, [localOp])
        : prevLocal;
      localChanged = nextLocalOnly !== prevLocal && JSON.stringify(nextLocalOnly) !== JSON.stringify(prevLocal);
    } else {
      nextLocalOnly = prevLocal;
    }
    if (!syncChanged && !localChanged) return;
    _syncedData = nextSync;
  }

  if (_inFlightFetches > 0) _fetchSawLocalMutation = true;
  quickDataResource.set(composeQuickDataView(applyPendingAdds(nextSync), nextLocalOnly));
  if (_hasHydratedFromServer && syncChanged) {
    scheduleSave(nextSync, true);
  }
}

export interface UseQuickDataResult {
  data: QuickData;
  loaded: boolean;
  recordHistory: (text: string, sessionName?: string) => void;
  addCommand: (cmd: string) => void;
  addPhrase: (phrase: string) => void;
  removeCommand: (cmd: string) => void;
  removePhrase: (phrase: string) => void;
  removeHistory: (text: string) => void;
  removeSessionHistory: (sessionName: string, text: string) => void;
  clearHistory: () => void;
  clearSessionHistory: (sessionName: string) => void;
}

// The mutators only touch module-level state, so they are module constants: the
// object useQuickData() returns must keep its identity between renders, or
// every memoized consumer (panes, windows, cards, composers) re-renders with it.
const recordHistory = (text: string, sessionName?: string) => {
  const trimmed = text.trim();
  if (!trimmed) return;
  const ts = Math.trunc(Date.now());
  const syncable = isSyncableQuickDataEntry(trimmed);
  if (syncable) _pendingRemovedAllTexts.delete(trimmed);
  updateQuickData(
    syncable ? (prev) => recordHistoryEntry(prev, trimmed, sessionName, ts) : (prev) => prev,
    { type: 'record_history', text: trimmed, sessionName, ts },
  );
};

const addCommand = (cmd: string) => {
  const trimmed = cmd.trim();
  if (!trimmed) return;
  const syncable = isSyncableQuickDataEntry(trimmed);
  // Mark pending BEFORE the optimistic mutation so a racing fetcher
  // (a no-op `set` doesn't trigger one, but defensive ordering keeps
  // the invariant simple) sees the addition.
  if (syncable) _pendingCommandAdds.add(trimmed);
  updateQuickData(
    syncable
      ? (prev) => (prev.commands.includes(trimmed)
          ? prev
          : { ...prev, commands: [...prev.commands, trimmed].slice(-CUSTOM_LIST_MAX) })
      : (prev) => prev,
    { type: 'add_command', cmd: trimmed },
  );
};

const addPhrase = (phrase: string) => {
  const trimmed = phrase.trim();
  if (!trimmed) return;
  const syncable = isSyncableQuickDataEntry(trimmed);
  if (syncable) _pendingPhraseAdds.add(trimmed);
  updateQuickData(
    syncable
      ? (prev) => (prev.phrases.includes(trimmed)
          ? prev
          : { ...prev, phrases: [...prev.phrases, trimmed].slice(-CUSTOM_LIST_MAX) })
      : (prev) => prev,
    { type: 'add_phrase', phrase: trimmed },
  );
};

const removeCommand = (cmd: string) => {
  // If the user adds-then-removes inside the debounce window, drop the
  // pending entry — there is nothing to preserve across a refresh.
  _pendingCommandAdds.delete(cmd);
  const syncable = isSyncableQuickDataEntry(cmd);
  updateQuickData(
    syncable
      ? (prev) => (prev.commands.includes(cmd) ? { ...prev, commands: prev.commands.filter((c) => c !== cmd) } : prev)
      : (prev) => prev,
    { type: 'remove_command', cmd },
  );
};
const removePhrase = (phrase: string) => {
  _pendingPhraseAdds.delete(phrase);
  const syncable = isSyncableQuickDataEntry(phrase);
  updateQuickData(
    syncable
      ? (prev) => (prev.phrases.includes(phrase) ? { ...prev, phrases: prev.phrases.filter((p) => p !== phrase) } : prev)
      : (prev) => prev,
    { type: 'remove_phrase', phrase },
  );
};
const removeHistory = (text: string) => {
  const syncable = isSyncableQuickDataEntry(text);
  if (syncable) _pendingRemovedAllTexts.add(text);
  updateQuickData(
    syncable ? (prev) => removeHistoryFromData(prev, text) : (prev) => prev,
    { type: 'remove_history', text },
  );
};
const removeSessionHistory = (sessionName: string, text: string) => {
  const syncable = isSyncableQuickDataEntry(text);
  updateQuickData(
    syncable
      ? (prev) => {
          const sh = readOwnRecordValue(prev.sessionHistory, sessionName) ?? [];
          if (!sh.includes(text)) return prev;
          return buildQuickDataWithPrunedTimestamps(
            prev.history,
            mapWithEntry(prev.sessionHistory, sessionName, sh.filter((h) => h !== text)),
            prev.historyTimestamps,
            prev.sessionHistoryTimestamps,
            prev.commands,
            prev.phrases,
          );
        }
      : (prev) => prev,
    { type: 'remove_session_history', sessionName, text },
  );
};
const clearHistory = () => {
  updateQuickData((prev) => {
    const hasSessionItems = Object.values(prev.sessionHistory).some((items) => items.length > 0);
    if (prev.history.length === 0 && !hasSessionItems && !prev.historyTimestamps && !prev.sessionHistoryTimestamps) {
      return prev;
    }
    return buildQuickDataWithPrunedTimestamps([], {}, undefined, undefined, prev.commands, prev.phrases);
  }, { type: 'clear_history' });
};
const clearSessionHistory = (sessionName: string) => {
  updateQuickData((prev) => (readOwnRecordValue(prev.sessionHistory, sessionName) ?? []).length === 0
    ? prev
    : buildQuickDataWithPrunedTimestamps(
        prev.history,
        mapWithEntry(prev.sessionHistory, sessionName, []),
        prev.historyTimestamps,
        prev.sessionHistoryTimestamps,
        prev.commands,
        prev.phrases,
      ), { type: 'clear_session_history', sessionName });
};


const QUICK_DATA_ACTIONS = { recordHistory, addCommand, addPhrase, removeCommand, removePhrase, removeHistory, removeSessionHistory, clearHistory, clearSessionHistory };

export function useQuickData(): UseQuickDataResult {
  installQuickDataVisibilityListener();
  const snapshot = quickDataResource.use();
  const data = useMemo(() => normalizeQuickData(snapshot.value ?? EMPTY_QUICK_DATA), [snapshot.value]);
  return useMemo(() => ({ data, loaded: snapshot.loaded, ...QUICK_DATA_ACTIONS }), [data, snapshot.loaded]);
}

export function __simulateReloadForTests(opts?: { clientId?: string }): void {
  if (_debounceTimer) clearTimeout(_debounceTimer);
  _debounceTimer = null;
  _pendingSaveTuple = null;
  abortBindingAndInFlightRequests(_boundBinding);
  _clientInstanceId = opts?.clientId ?? generateClientInstanceId();
  _hasHydratedFromServer = false;
  _mutatedBeforeHydration = false;
  _lastPermanent4xxWarnAt = 0;
  _saveRevision = 0;
  _inFlightSaves = 0;
  _inFlightFetches = 0;
  _fetchEpoch += 1;
  _lastFetchFailed = false;
  _pendingRetryOnFetchFailure = false;
  _fetchSawLocalMutation = false;
  resetPendingInvalidations();
  _knownOwnPutVersionSet.clear();
  _knownOwnPutVersionOrder.length = 0;
  _baseline = null;
  _syncedData = EMPTY_QUICK_DATA;
  _inMemoryLocalOnly = EMPTY_QUICK_DATA;
  clearUnpersistedLocalOnlyFallback();
  _serverVersion = null;
  _boundBinding = null;
  _pendingRemovedAllTexts.clear();
  _preHydrationOps = [];
  _pendingPhraseAdds.clear();
  _pendingCommandAdds.clear();
  if (_authUnsubscribe) {
    try { _authUnsubscribe(); } catch { /* ignore */ }
    _authUnsubscribe = null;
  }
  if (_visibilityHandler && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', _visibilityHandler);
  }
  _visibilityHandler = null;
  if (_focusHandler && typeof window !== 'undefined') {
    window.removeEventListener('focus', _focusHandler);
  }
  _focusHandler = null;
  if (_pageHideHandler && typeof window !== 'undefined') {
    window.removeEventListener('pagehide', _pageHideHandler);
  }
  _pageHideHandler = null;
  _visibilityInstalled = false;
  quickDataResource.disposeForTests();
}

export function __resetQuickDataForTests(): void {
  clearAllPendingSnapshotsForTests();
  __simulateReloadForTests();
}

registerTestCacheReset('quick-input-panel', __resetQuickDataForTests);

// ── Panel component ───────────────────────────────────────────────────────

interface Props {
  open: boolean;
  onClose: () => void;
  onSelect: (text: string) => void;
  onSend: (text: string) => void;
  agentType: string;
  sessionName: string;
  data: QuickData;
  loaded: boolean;
  onAddCommand: (cmd: string) => void;
  onAddPhrase: (phrase: string) => void;
  onRemoveCommand: (cmd: string) => void;
  onRemovePhrase: (phrase: string) => void;
  onRemoveHistory: (text: string) => void;
  onRemoveSessionHistory: (sessionName: string, text: string) => void;
  onClearHistory: () => void;
  onClearSessionHistory: (sessionName: string) => void;
  /** When provided, enables the Files tab for browsing and inserting paths */
  ws?: WsClient | null;
  /** Active server id used for online npx skill installation. */
  serverId?: string;
  sessionCwd?: string;
  onAppendPaths?: (paths: string[]) => void;
  /** Insert a `;;(name)` alias marker into the composer (never the value). */
  onInsertAlias?: (name: string) => void;
  /** Controlled nodes shown in the optional machine tab. */
  machines?: readonly MachineListItem[];
  /** Insert a canonical nodeId marker plus its human-readable display note. */
  onInsertMachine?: (nodeId: string, displayName: string, capabilities?: readonly unknown[]) => void;
  /** Stable project identity used to include project-scoped verification machines. */
  projectKey?: string;
  /** Insert one long-lived verification-machine reference into the composer. */
  onInsertVerificationMachine?: (machine: VerificationMachineProfile) => void;
  /** Discovered agent skills for the active server/session. */
  skills?: readonly AgentSkillEntry[];
  /** Whether the agent skill list is currently refreshing. */
  skillsLoading?: boolean;
  /** Trigger an immediate refresh of the active server/session skills. */
  onRefreshSkills?: () => void;
  /** Insert one selected skill marker into the composer. */
  onInsertSkill?: (skill: AgentSkillEntry) => void;
  /** Canonical markers currently mounted as skill chips in the composer. */
  mountedSkillMarkers?: ReadonlySet<string>;
  /** Controlled tab activation request (seq changes trigger tab switch when open). */
  openTabRequest?: { tab: QuickInputTab; seq: number } | null;
  /** Notifies callers whenever the active QuickInputPanel tab changes. */
  onActiveTabChange?: (tab: QuickInputTab) => void;
  anchorRef?: RefObject<HTMLElement>;
  /** Additional external trigger refs excluded from outside-click close detection. */
  extraAnchorRefs?: readonly RefObject<HTMLElement>[];
  /** Restrict the shared picker to text/history surfaces for non-chat inputs. */
  quickOnly?: boolean;
  /** Optional portal layer for callers rendered inside higher desktop windows. */
  portalZIndex?: number;
  /**
   * Optional host for the portal. Fullscreen callers must supply the active
   * fullscreen element because document.body is outside the rendered
   * fullscreen subtree.
   */
  portalContainer?: Element | null;
}

const HISTORY_PAGE_SIZE = 10;
const TRUNCATE_THRESHOLD = 40;
const BUILTIN_COMMANDS_COLLAPSED_KEY = 'imcodes:qp:builtin-commands-collapsed';
const BUILTIN_PHRASES_COLLAPSED_KEY = 'imcodes:qp:builtin-phrases-collapsed';
type AddTarget = 'command' | 'phrase' | null;
type HistoryScope = 'session' | 'global';
export type QuickInputTab = 'quick' | 'files' | 'skills' | 'alias' | 'machines' | 'verification';
type QpTab = QuickInputTab;
type VerificationSourceTab = 'alias' | 'controlled_node';

function readStoredBoolean(key: string, fallback = false): boolean {
  if (typeof localStorage === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(key);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch { /* ignore */ }
  return fallback;
}

function writeStoredBoolean(key: string, value: boolean): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, value ? 'true' : 'false');
  } catch { /* ignore */ }
}

function normalizeSingleLinePreview(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\n/g, ' ↵ ');
}

/** Truncate long text: "start of text...end of text" */
function truncateMiddle(text: string, max = TRUNCATE_THRESHOLD): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - 3) / 2);
  return text.slice(0, half) + '...' + text.slice(-half);
}

function formatPreviewText(text: string, max = TRUNCATE_THRESHOLD): string {
  return truncateMiddle(normalizeSingleLinePreview(text), max);
}

function CopyCardIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5" y="5" width="9" height="9" rx="1.5" />
      <path d="M11 3H3.5A1.5 1.5 0 0 0 2 4.5V12" />
    </svg>
  );
}

export function QuickInputPanel({
  open, onClose, onSelect, onSend, agentType, sessionName,
  data, loaded,
  onAddCommand, onAddPhrase, onRemoveCommand, onRemovePhrase,
  onRemoveHistory, onRemoveSessionHistory, onClearHistory, onClearSessionHistory,
  ws, serverId, sessionCwd, onAppendPaths, onInsertAlias, machines = [], onInsertMachine,
  projectKey, onInsertVerificationMachine,
  skills = [], skillsLoading = false, onRefreshSkills, onInsertSkill,
  mountedSkillMarkers, openTabRequest, onActiveTabChange,
  anchorRef, extraAnchorRefs, quickOnly = false, portalZIndex,
  portalContainer,
}: Props) {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLDivElement>(null);
  const addInputRef = useRef<HTMLInputElement>(null);
  const [addTarget, setAddTarget] = useState<AddTarget>(null);
  const [addValue, setAddValue] = useState('');
  const [editingItem, setEditingItem] = useState<{ type: 'command' | 'phrase'; original: string } | null>(null);
  const [editValue, setEditValue] = useState('');
  const editInputRef = useRef<HTMLInputElement>(null);
  const [manageCommands, setManageCommands] = useState(false);
  const [managePhrases, setManagePhrases] = useState(false);
  const [builtinCommandsCollapsed, setBuiltinCommandsCollapsed] = useState(() => readStoredBoolean(BUILTIN_COMMANDS_COLLAPSED_KEY, false));
  const [builtinPhrasesCollapsed, setBuiltinPhrasesCollapsed] = useState(() => readStoredBoolean(BUILTIN_PHRASES_COLLAPSED_KEY, false));
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyRequestSeqRef = useRef(0);
  const [historyPage, setHistoryPage] = useState(0);
  const [historyScope, setHistoryScope] = useState<HistoryScope>('session');
  const [historySearch, setHistorySearch] = useState('');
  const [activeTab, setActiveTab] = useState<QpTab>('quick');
  const lastAppliedTabSeqRef = useRef<number>(0);
  const onActiveTabChangeRef = useRef(onActiveTabChange);
  onActiveTabChangeRef.current = onActiveTabChange;

  useLayoutEffect(() => {
    if (!open || !openTabRequest || openTabRequest.seq === lastAppliedTabSeqRef.current) return;
    lastAppliedTabSeqRef.current = openTabRequest.seq;
    if (quickOnly) {
      setActiveTab('quick');
      return;
    }
    const requested = openTabRequest.tab;
    if (requested === 'skills' && !onInsertSkill) {
      setActiveTab('quick');
      return;
    }
    if (requested === 'machines' && machines.length === 0) {
      setActiveTab('quick');
      return;
    }
    if (requested === 'files' && !ws) {
      setActiveTab('quick');
      return;
    }
    setActiveTab(requested);
  }, [open, openTabRequest, quickOnly, onInsertSkill, machines.length, ws]);

  useEffect(() => {
    onActiveTabChangeRef.current?.(activeTab);
  }, [activeTab]);
  const [rememberedMachineGroup, setMachineGroup] = useRememberedMachineGroup(open && activeTab === 'machines');
  const [machineSearch, setMachineSearch] = useState('');
  const machineSearchInputRef = useRef<HTMLInputElement>(null);
  const [skillSearch, setSkillSearch] = useState('');
  const skillSearchInputRef = useRef<HTMLInputElement>(null);
  const [skillSubTab, setSkillSubTab] = useState<'installed' | 'marketplace'>('installed');
  const [marketSearch, setMarketSearch] = useState('');
  const marketSearchInputRef = useRef<HTMLInputElement>(null);
  const [marketCategory, setMarketCategory] = useState<'all' | AgentSkillFeaturedCategory>('all');
  const [skillGroupMode, setSkillGroupMode] = useState<AgentSkillGroupMode>(AGENT_SKILL_GROUP_MODE.DIR);
  const [skillFilterKey, setSkillFilterKey] = useState<string>('all');
  const [collapsedSkillGroups, setCollapsedSkillGroups] = useState<Record<string, boolean>>({});
  const onlineSearchSeqRef = useRef(0);
  const [onlineSearchState, setOnlineSearchState] = useState<
    | { status: 'idle' }
    | { status: 'loading'; query: string }
    | { status: 'ready'; query: string; results: AgentSkillSearchResult[] }
    | { status: 'error'; query: string }
  >({ status: 'idle' });
  const [onlineInstallMessage, setOnlineInstallMessage] = useState<string | null>(null);
  const [opTickNow, setOpTickNow] = useState(() => Date.now());

  const skillsMountedRef = useRef(true);
  useEffect(() => {
    skillsMountedRef.current = true;
    return () => {
      skillsMountedRef.current = false;
      onlineSearchSeqRef.current += 1;
    };
  }, []);

  const effectiveServerId = useMemo(
    () => serverId?.trim() || ws?.getServerId?.()?.trim() || (ws as { serverId?: string } | null)?.serverId?.trim() || '',
    [serverId, ws],
  );
  const skillContextKey = `${effectiveServerId}\0${sessionName}\0${sessionCwd ?? ''}\0${projectKey ?? ''}`;
  const skillContextKeyRef = useRef(skillContextKey);
  skillContextKeyRef.current = skillContextKey;
  const onRefreshSkillsRef = useRef(onRefreshSkills);
  onRefreshSkillsRef.current = onRefreshSkills;
  const prevSkillsSyncRef = useRef<{ serverId: string; skills: readonly AgentSkillEntry[]; loading: boolean }>({
    serverId: effectiveServerId,
    skills,
    loading: skillsLoading,
  });

  const activeSkillOps = useServerAgentSkillOps(effectiveServerId);
  const recentlyInstalledSet = useServerRecentlyInstalledSkills(effectiveServerId);

  useEffect(() => {
    setOnlineInstallMessage(null);
  }, [skillContextKey]);

  useEffect(() => {
    if (!effectiveServerId) return;
    return subscribeServerSkillRefresh(effectiveServerId, () => {
      if (skillsMountedRef.current) {
        onRefreshSkillsRef.current?.();
      }
    });
  }, [effectiveServerId]);

  useEffect(() => {
    if (!open || activeTab !== 'skills' || activeSkillOps.length === 0) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const arm = () => {
      stopTimer();
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      setOpTickNow(Date.now());
      timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        setOpTickNow(Date.now());
      }, 1_000);
    };
    arm();
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', arm);
    }
    return () => {
      stopTimer();
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', arm);
      }
    };
  }, [open, activeTab, activeSkillOps.length]);

  const hasActiveSkillOps = activeSkillOps.length > 0;
  useEffect(() => {
    if (!open || activeTab !== 'skills' || !effectiveServerId) return;
    const listStateFn = optionalAgentSkillApiFn('listAgentSkillsState');
    if (!listStateFn) return;
    const reqCtxKey = skillContextKey;
    const reqServerId = effectiveServerId;
    const ctx = {
      ...(sessionName ? { sessionName } : {}),
      ...(sessionCwd ? { projectDir: sessionCwd } : {}),
    };
    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const syncOnce = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void listStateFn(reqServerId, ctx).then((state) => {
        if (skillsMountedRef.current && skillContextKeyRef.current === reqCtxKey && state.remoteFinished) {
          onRefreshSkillsRef.current?.();
        }
      }).catch(() => {});
    };
    const arm = () => {
      stopTimer();
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      syncOnce();
      if (!hasActiveSkillOps) return;
      timer = setInterval(syncOnce, 2_500);
    };
    arm();
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', arm);
    }
    return () => {
      stopTimer();
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', arm);
      }
    };
  }, [open, activeTab, effectiveServerId, sessionName, sessionCwd, skillContextKey, hasActiveSkillOps]);

  useEffect(() => {
    const prev = prevSkillsSyncRef.current;
    const sameServer = prev.serverId === effectiveServerId;
    const refreshed = sameServer && (prev.skills !== skills || (prev.loading && !skillsLoading));
    prevSkillsSyncRef.current = { serverId: effectiveServerId, skills, loading: skillsLoading };
    if (refreshed && effectiveServerId) {
      clearServerSkillsRecentlyInstalled(effectiveServerId);
    }
  }, [effectiveServerId, skills, skillsLoading]);

  const dedupedSkills = useMemo(() => deduplicateAgentSkills(skills), [skills]);
  const parsedMarketQuery = useMemo(() => parseAgentSkillSearchQuery(marketSearch), [marketSearch]);
  const searchableSkills = useMemo(
    () => filterAgentSkills(dedupedSkills, skillSearch, { mountedMarkers: mountedSkillMarkers }),
    [dedupedSkills, skillSearch, mountedSkillMarkers],
  );
  const getSkillCategoryLabel = useCallback((cat: AgentSkillCategoryKey): string => {
    if (
      cat === AGENT_SKILL_CATEGORY.OFFICE
      || cat === AGENT_SKILL_CATEGORY.AUTOMATION
      || cat === AGENT_SKILL_CATEGORY.ENGINEERING
      || cat === AGENT_SKILL_CATEGORY.DESIGN
    ) {
      return t(`sharedContext.management.agentSkills.featured.categories.${cat}`);
    }
    return t(`quick_input.skills_categories.${cat}`);
  }, [t]);

  const skillFilterOptions = useMemo(() => {
    const counts = new Map<string, { key: string; label: string; count: number; isProject: boolean }>();
    for (const skill of searchableSkills) {
      const key = skillGroupMode === AGENT_SKILL_GROUP_MODE.CATEGORY
        ? agentSkillCategoryKey(skill)
        : agentSkillPrimaryGroup(skill);
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
        if (skillGroupMode === AGENT_SKILL_GROUP_MODE.DIR && isProjectAgentSkillGroup(key, skill)) {
          existing.isProject = true;
        }
      } else {
        counts.set(key, {
          key,
          label: skillGroupMode === AGENT_SKILL_GROUP_MODE.CATEGORY
            ? getSkillCategoryLabel(key as AgentSkillCategoryKey)
            : key,
          count: 1,
          isProject: skillGroupMode === AGENT_SKILL_GROUP_MODE.DIR ? isProjectAgentSkillGroup(key, skill) : false,
        });
      }
    }
    return [...counts.values()];
  }, [searchableSkills, skillGroupMode, getSkillCategoryLabel]);

  const effectiveSkillFilter = useMemo(
    () => (skillFilterKey !== 'all' && skillFilterOptions.some((opt) => opt.key === skillFilterKey) ? skillFilterKey : 'all'),
    [skillFilterKey, skillFilterOptions],
  );

  const visibleSkills = useMemo(() => {
    if (effectiveSkillFilter === 'all') return searchableSkills;
    return searchableSkills.filter((skill) => {
      const key = skillGroupMode === AGENT_SKILL_GROUP_MODE.CATEGORY
        ? agentSkillCategoryKey(skill)
        : agentSkillPrimaryGroup(skill);
      return key === effectiveSkillFilter;
    });
  }, [searchableSkills, effectiveSkillFilter, skillGroupMode]);

  const groupedSkills = useMemo(() => {
    const groups = new Map<string, {
      key: string;
      label: string;
      isProject: boolean;
      secondaryDirs: Set<string>;
      items: AgentSkillEntry[];
    }>();
    for (const skill of visibleSkills) {
      const key = skillGroupMode === AGENT_SKILL_GROUP_MODE.CATEGORY
        ? agentSkillCategoryKey(skill)
        : agentSkillPrimaryGroup(skill);
      const dir = agentSkillDirectoryGroup(skill);
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          label: skillGroupMode === AGENT_SKILL_GROUP_MODE.CATEGORY
            ? getSkillCategoryLabel(key as AgentSkillCategoryKey)
            : key,
          isProject: skillGroupMode === AGENT_SKILL_GROUP_MODE.DIR ? isProjectAgentSkillGroup(key, skill) : false,
          secondaryDirs: new Set<string>(),
          items: [],
        };
        groups.set(key, group);
      } else if (skillGroupMode === AGENT_SKILL_GROUP_MODE.DIR && isProjectAgentSkillGroup(key, skill)) {
        group.isProject = true;
      }
      if (skillGroupMode === AGENT_SKILL_GROUP_MODE.DIR && dir && dir !== key) {
        group.secondaryDirs.add(dir);
      }
      group.items.push(skill);
    }
    return [...groups.values()].map((group) => ({
      key: group.key,
      label: group.label,
      isProject: group.isProject,
      secondaryDir: group.secondaryDirs.size === 1 ? [...group.secondaryDirs][0] : undefined,
      items: group.items,
    }));
  }, [visibleSkills, skillGroupMode, getSkillCategoryLabel]);

  const visibleTitleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const skill of visibleSkills) {
      const label = agentSkillDisplayTitle(skill);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return counts;
  }, [visibleSkills]);

  const findInstalledSkillMatch = useCallback((name: string, source?: string): AgentSkillEntry | undefined => (
    dedupedSkills.find((s) => s.name === name && (!source || !s.source || s.source === source))
  ), [dedupedSkills]);

  const filteredFeaturedCatalog = useMemo(() => {
    const activeCategory = parsedMarketQuery.categoryFilter;
    return AGENT_SKILLS_FEATURED_CATALOG.filter((entry) => {
      if (marketCategory !== 'all' && entry.category !== marketCategory) return false;
      if (activeCategory && !entry.category.toLocaleLowerCase().includes(activeCategory)) return false;
      if (parsedMarketQuery.npxSkill && !entry.name.toLocaleLowerCase().includes(parsedMarketQuery.npxSkill)) return false;
      if (parsedMarketQuery.npxSource && !entry.source.toLocaleLowerCase().includes(parsedMarketQuery.npxSource.toLocaleLowerCase())) return false;
      if (parsedMarketQuery.terms.length > 0) {
        const hay = `${entry.name} ${entry.source} ${entry.category} ${t(entry.summaryKey)}`.toLocaleLowerCase();
        if (!parsedMarketQuery.terms.every((term) => hay.includes(term))) return false;
      }
      return true;
    });
  }, [marketCategory, parsedMarketQuery, t]);

  const invalidateMarketplaceSearch = useCallback(() => {
    onlineSearchSeqRef.current += 1;
    setOnlineSearchState({ status: 'idle' });
    setOnlineInstallMessage(null);
  }, []);

  useEffect(() => {
    if (!open || activeTab !== 'skills') {
      invalidateMarketplaceSearch();
      setSkillSubTab('installed');
    }
  }, [open, activeTab, invalidateMarketplaceSearch]);

  const marketOnlineTerm = parsedMarketQuery.onlineQuery || parsedMarketQuery.npxSource || '';
  const canSearchMarketplace = marketOnlineTerm.trim().length > 0;

  const runOnlineSkillSearch = useCallback(async (rawOverride?: string) => {
    const parsed = rawOverride !== undefined ? parseAgentSkillSearchQuery(rawOverride) : parsedMarketQuery;
    const queryStr = (parsed.onlineQuery || parsed.npxSource || parsed.raw || '')
      .trim()
      .slice(0, AGENT_SKILLS_DIRECTORY.QUERY_CHARS);
    if (!queryStr) return;
    if (typeof agentSkillsApi.searchAgentSkillsDirectory !== 'function') {
      onlineSearchSeqRef.current += 1;
      setOnlineSearchState({ status: 'error', query: queryStr });
      return;
    }
    const seq = ++onlineSearchSeqRef.current;
    setOnlineSearchState({ status: 'loading', query: queryStr });
    setOnlineInstallMessage(null);
    try {
      const results = await agentSkillsApi.searchAgentSkillsDirectory(queryStr);
      if (!skillsMountedRef.current || onlineSearchSeqRef.current !== seq) return;
      setOnlineSearchState({ status: 'ready', query: queryStr, results });
    } catch {
      if (!skillsMountedRef.current || onlineSearchSeqRef.current !== seq) return;
      setOnlineSearchState({ status: 'error', query: queryStr });
    }
  }, [parsedMarketQuery]);

  const openMarketplaceWithQuery = useCallback((rawQuery?: string) => {
    const next = (rawQuery ?? skillSearch).trim();
    setSkillSubTab('marketplace');
    setMarketSearch(next);
    if (next) {
      void runOnlineSkillSearch(next);
    } else {
      invalidateMarketplaceSearch();
    }
  }, [skillSearch, runOnlineSkillSearch, invalidateMarketplaceSearch]);

  const handleMarketSearchChange = useCallback((nextValue: string) => {
    setMarketSearch(nextValue);
    invalidateMarketplaceSearch();
  }, [invalidateMarketplaceSearch]);

  const installOnlineSkill = useCallback((source: string, skillName?: string) => {
    const cleanSource = source.trim();
    const cleanName = skillName?.trim();
    if (!isAgentSkillSource(cleanSource)) return;
    if (cleanName && !isAgentSkillName(cleanName)) return;
    if (!effectiveServerId) {
      setOnlineInstallMessage(t('quick_input.skills_npx_no_server'));
      return;
    }
    if (typeof agentSkillsApi.runAgentSkills !== 'function') {
      setOnlineInstallMessage(t('quick_input.skills_npx_unavailable'));
      return;
    }
    const reqCtxKey = skillContextKey;
    const reqServerId = effectiveServerId;
    setOpTickNow(Date.now());
    setOnlineInstallMessage(null);
    void startTrackedAgentSkillInstall({
      serverId: reqServerId,
      source: cleanSource,
      name: cleanName,
      runFn: agentSkillsApi.runAgentSkills,
      onFinish: (result) => {
        if (!skillsMountedRef.current || skillContextKeyRef.current !== reqCtxKey) return;
        if (!result.ok) {
          if (result.error === AGENT_SKILLS_ERROR.CANCELLED) return;
          const errCode = result.error && KNOWN_AGENT_SKILL_ERRORS.has(result.error) ? result.error : 'generic';
          setOnlineInstallMessage(t(`sharedContext.management.agentSkills.errors.${errCode}`));
        }
      },
    });
  }, [effectiveServerId, skillContextKey, t]);

  const cancelOnlineSkillOp = useCallback((opId: string) => {
    if (!effectiveServerId) return;
    const cancelFn = optionalAgentSkillApiFn('cancelAgentSkillOp')
      ?? (async () => ({ ok: false, error: AGENT_SKILLS_ERROR.DAEMON_OFFLINE }));
    const reqCtxKey = skillContextKey;
    void cancelTrackedAgentSkillOp(effectiveServerId, opId, cancelFn).then((res) => {
      if (!res.ok && skillsMountedRef.current && skillContextKeyRef.current === reqCtxKey) {
        const errCode = res.error && KNOWN_AGENT_SKILL_ERRORS.has(res.error) ? res.error : 'generic';
        setOnlineInstallMessage(t(`sharedContext.management.agentSkills.errors.${errCode}`));
      }
    });
  }, [effectiveServerId, skillContextKey, t]);

  const formatInstallingLabel = useCallback((op: TrackedAgentSkillOp): string => {
    const elapsed = formatSkillElapsed(op.startedAt, opTickNow);
    if (typeof op.progressPct === 'number' && Number.isFinite(op.progressPct)) {
      return t('quick_input.skills_npx_installing_progress', {
        progress: Math.max(0, Math.min(100, Math.round(op.progressPct))),
        elapsed,
      });
    }
    return t('quick_input.skills_npx_installing_elapsed', { elapsed });
  }, [opTickNow, t]);
  const machineGroup = resolveMachineGroup(rememberedMachineGroup, machines);
  // Legacy peers without groups still show every machine, just as before.
  const machineGroups = machineGroupsOf(machines);
  const hasMachineSearch = machineSearch.trim().length > 0;
  const visibleMachineEntries = machineGroups.length > 0
    ? searchMachinesAcrossGroups(
        machines,
        machineGroup,
        machineSearch,
        filterMachines,
        t('controlled_nodes.group_direct'),
      )
    : filterMachines(machines, machineSearch).map((machine) => ({
        machine,
        isOtherGroup: false,
        groupLabels: [] as string[],
      }));
  const [insertedPaths, setInsertedPaths] = useState<string[]>([]);
  const [layoutTick, setLayoutTick] = useState(0);
  const [verificationMachines, setVerificationMachines] = useState<VerificationMachineProfile[]>([]);
  const [verificationLoading, setVerificationLoading] = useState(false);
  const [verificationError, setVerificationError] = useState(false);
  const [verificationBusyTarget, setVerificationBusyTarget] = useState<string | null>(null);
  const [verificationPickerOpen, setVerificationPickerOpen] = useState(false);
  const [verificationSourceTab, setVerificationSourceTab] = useState<VerificationSourceTab>('alias');
  const [verificationScope, setVerificationScope] = useState<VerificationMachineScope>(
    projectKey ? VERIFICATION_MACHINE_SCOPES.PROJECT : VERIFICATION_MACHINE_SCOPES.USER,
  );
  const enabledVerificationMachines = useMemo(
    () => verificationMachines.filter((profile) => profile.enabled),
    [verificationMachines],
  );

  // ── Alias tab state ──
  // Server-authoritative alias data (create/remove invalidate the shared
  // resource so every alias surface updates without a reload). We do NOT reuse
  // the quick-data debounced storage path here — aliases persist immediately.
  const [aliasSearch, setAliasSearch] = useState('');
  const { aliases: allAliases, filtered: filteredAliases, create: createAlias, remove: removeAlias, refetch: refetchAliases } = useAliases(aliasSearch);
  // Alias editor: `null` = closed; `{ original: null }` = creating a new one;
  // `{ original: name }` = editing that alias by its original name.
  // `tags` is carried through the form (not yet user-editable) so that editing
  // an existing alias PRESERVES its tags instead of the upsert clearing them,
  // and so any tags we send are validated with the shared validator (Cx1-6).
  const [aliasForm, setAliasForm] = useState<{ original: string | null; name: string; value: string; description: string; tags: string } | null>(null);
  const [aliasError, setAliasError] = useState<AliasReason | 'generic' | null>(null);
  const [aliasSaving, setAliasSaving] = useState(false);
  const [aliasManaging, setAliasManaging] = useState(false);
  const [copiedAliasLinkName, setCopiedAliasLinkName] = useState<string | null>(null);
  const aliasNameInputRef = useRef<HTMLInputElement>(null);

  // Reset page when scope, session, or history search filter changes
  useEffect(() => { setHistoryPage(0); }, [historyScope, sessionName, historySearch]);

  // Revalidate quick-data whenever the panel opens so history/phrases sent from
  // other devices appear without a manual page reload or visibilitychange.
  const wasOpenRef = useRef(false);
  useEffect(() => {
    const becameOpen = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (becameOpen) {
      invalidateQuickData();
    }
  }, [open]);

  // Refetch server aliases whenever the alias tab becomes visible (or the panel
  // opens on it), so aliases created elsewhere — e.g. by an agent via the
  // save_alias MCP tool, or on another device — show up without a manual reload.
  useEffect(() => {
    if (open && (activeTab === 'alias' || activeTab === 'verification')) refetchAliases();
  }, [open, activeTab, refetchAliases]);

  useEffect(() => {
    setVerificationScope(projectKey ? VERIFICATION_MACHINE_SCOPES.PROJECT : VERIFICATION_MACHINE_SCOPES.USER);
  }, [projectKey]);

  useEffect(() => {
    if (!open || activeTab !== 'verification') return;
    let live = true;
    setVerificationLoading(true);
    setVerificationError(false);
    void listVerificationMachines(projectKey).then((profiles) => {
      if (live) setVerificationMachines(profiles);
    }).catch(() => {
      if (live) setVerificationError(true);
    }).finally(() => {
      if (live) setVerificationLoading(false);
    });
    return () => { live = false; };
  }, [activeTab, open, projectKey]);

  const authorizeVerificationTarget = async (input: {
    alias: string;
    kind: VerificationMachineProfile['kind'];
    target: string;
  }) => {
    const existing = verificationMachines.find((profile) => (
      profile.scope === verificationScope
      && profile.kind === input.kind
      && profile.target === input.target
    ));
    setVerificationBusyTarget(`${input.kind}:${input.target}`);
    setVerificationError(false);
    try {
      await setVerificationMachine({
        ...(existing ? { id: existing.id, expectedRevision: existing.revision } : {}),
        scope: verificationScope,
        scopeKey: verificationScope === VERIFICATION_MACHINE_SCOPES.PROJECT ? projectKey ?? '' : '',
        alias: input.alias,
        kind: input.kind,
        target: input.target,
        enabled: true,
      });
      setVerificationMachines(await listVerificationMachines(projectKey));
      setVerificationPickerOpen(false);
    } catch {
      setVerificationError(true);
    } finally {
      setVerificationBusyTarget(null);
    }
  };

  useEffect(() => {
    if (open && activeTab === 'skills') onRefreshSkillsRef.current?.();
  }, [open, activeTab]);

  // A removed/revoked last machine must not strand the panel on a hidden tab.
  useEffect(() => {
    if (activeTab === 'machines' && machines.length === 0) setActiveTab('quick');
  }, [activeTab, machines.length]);

  useEffect(() => {
    if (activeTab === 'skills' && !onInsertSkill) setActiveTab('quick');
  }, [activeTab, onInsertSkill]);

  useEffect(() => {
    if (quickOnly && activeTab !== 'quick') setActiveTab('quick');
  }, [activeTab, quickOnly]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const refreshLayout = () => setLayoutTick((tick) => tick + 1);
    const viewport = window.visualViewport;
    window.addEventListener('resize', refreshLayout);
    viewport?.addEventListener('resize', refreshLayout);
    viewport?.addEventListener('scroll', refreshLayout);
    return () => {
      window.removeEventListener('resize', refreshLayout);
      viewport?.removeEventListener('resize', refreshLayout);
      viewport?.removeEventListener('scroll', refreshLayout);
    };
  }, [open]);

  // Close on outside click (exclude trigger button to avoid close→reopen flicker)
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current && !panelRef.current.contains(target)
        && !(anchorRef?.current && anchorRef.current.contains(target))
        && !extraAnchorRefs?.some((ref) => ref.current && ref.current.contains(target))) {
        onClose();
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open, onClose, anchorRef, extraAnchorRefs]);

  // Keep keyboard navigation inside the open picker. In particular, the
  // trigger remains focused when the portal opens, so the first Tab must enter
  // the dialog rather than continue through the remote-desktop toolbar.
  useEffect(() => {
    if (!open) return;
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab' || !panelRef.current) return;
      const focusable = Array.from(panelRef.current.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
      ));
      if (focusable.length === 0) return;
      const currentIndex = focusable.indexOf(document.activeElement as HTMLElement);
      const nextIndex = event.shiftKey
        ? (currentIndex <= 0 ? focusable.length - 1 : currentIndex - 1)
        : (currentIndex < 0 || currentIndex === focusable.length - 1 ? 0 : currentIndex + 1);
      event.preventDefault();
      focusable[nextIndex]?.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [open, onClose]);

  // Focus add/edit input when shown
  useEffect(() => {
    if (addTarget) setTimeout(() => addInputRef.current?.focus(), 50);
  }, [addTarget]);
  useEffect(() => {
    if (editingItem) setTimeout(() => editInputRef.current?.focus(), 50);
  }, [editingItem]);
  useEffect(() => {
    if (data.commands.length === 0 && manageCommands) setManageCommands(false);
  }, [data.commands.length, manageCommands]);
  useEffect(() => {
    if (data.phrases.length === 0 && managePhrases) setManagePhrases(false);
  }, [data.phrases.length, managePhrases]);
  useEffect(() => {
    if (allAliases.length === 0 && aliasManaging) setAliasManaging(false);
  }, [allAliases.length, aliasManaging]);
  useEffect(() => {
    if (!open) {
      copyRequestSeqRef.current += 1;
      setManageCommands(false);
      setManagePhrases(false);
      setAliasManaging(false);
      setEditingItem(null);
      setEditValue('');
      setCopiedKey(null);
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    }
  }, [open]);
  useEffect(() => () => {
    copyRequestSeqRef.current += 1;
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
  }, []);
  // Focus the name input only when a form is (re)opened — NOT on every keystroke.
  // `aliasForm` is a fresh object on each field edit, so depending on it re-ran
  // this effect and stole focus back to `name` while typing value/desc/tags.
  // Key on the form IDENTITY instead (`original`; `undefined` = no form open),
  // which is stable across edits within the same form.
  const aliasFormId = aliasForm ? aliasForm.original : undefined;
  useEffect(() => {
    if (aliasFormId === undefined) return;
    const t = setTimeout(() => aliasNameInputRef.current?.focus(), 50);
    return () => clearTimeout(t);
  }, [aliasFormId]);

  const panelStyle = useMemo(() => {
    if (!open) return undefined; // skip computation when closed
    if (typeof window === 'undefined' || window.innerWidth <= 640) return undefined;
    const trigger = anchorRef?.current;
    if (!trigger) return undefined;
    const rect = trigger.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const horizontalInset = 8;
    const verticalInset = 12;
    const triggerGap = 6;
    const width = Math.max(240, Math.min(Math.floor(viewportWidth * 0.75), 1050, viewportWidth - horizontalInset * 2));
    const maxLeft = Math.max(horizontalInset, viewportWidth - width - horizontalInset);
    const left = Math.min(Math.max(rect.left, horizontalInset), maxLeft);
    const rawAbove = Math.floor(rect.top - verticalInset);
    const rawBelow = Math.floor(viewportHeight - rect.bottom - verticalInset);
    const shouldOpenBelow = rawAbove < 200;
    const availableAbove = Math.max(120, rawAbove);
    const availableBelow = Math.max(120, rawBelow);

    const availableHeight = shouldOpenBelow ? availableBelow : availableAbove;
    const uniformHeight = Math.min(availableHeight, Math.max(240, Math.min(Math.floor(viewportHeight * 0.74), 680)));

    const style: JSX.CSSProperties = {
      position: 'fixed',
      left: `${Math.round(left)}px`,
      width: `${Math.round(width)}px`,
      maxWidth: `${Math.round(width)}px`,
      ...(quickOnly ? {} : { height: `${uniformHeight}px` }),
      maxHeight: `${availableHeight}px`,
      zIndex: 10002,
    } as preact.JSX.CSSProperties;

    if (shouldOpenBelow) {
      style.top = `${Math.max(Math.round(rect.bottom + triggerGap), horizontalInset)}px`;
      style.bottom = 'auto'; // clear CSS default bottom: calc(100% + 6px)
    } else {
      style.bottom = `${Math.max(viewportHeight - rect.top + triggerGap, horizontalInset)}px`;
      style.top = 'auto';
    }

    return style;
  }, [anchorRef, layoutTick, open, quickOnly]);

  if (!open) return null;

  const defaultCmds = getDefaultQuickCommands(agentType);
  const activeHistory = historyScope === 'session'
    ? (readOwnRecordValue(data.sessionHistory, sessionName) ?? [])
    : getAccountHistory(data);
  const normalizedHistoryQuery = historySearch.trim().toLowerCase();
  const filteredHistory = normalizedHistoryQuery
    ? activeHistory.filter((item) => item.toLowerCase().includes(normalizedHistoryQuery))
    : activeHistory;
  const totalHistoryPages = Math.ceil(filteredHistory.length / HISTORY_PAGE_SIZE);
  const safeHistoryPage = totalHistoryPages > 0 ? Math.min(historyPage, totalHistoryPages - 1) : 0;
  const historySlice = filteredHistory.slice(safeHistoryPage * HISTORY_PAGE_SIZE, (safeHistoryPage + 1) * HISTORY_PAGE_SIZE);

  const handleSelect = (text: string) => { onSelect(text); onClose(); };
  const handleSend = (text: string) => { onSend(text); onClose(); };

  const handleClear = () => {
    if (historyScope === 'session') onClearSessionHistory(sessionName);
    else onClearHistory();
  };

  const handleRemoveItem = (text: string) => {
    if (historyScope === 'session') onRemoveSessionHistory(sessionName, text);
    else onRemoveHistory(text);
  };

  const commitAdd = () => {
    const v = addValue.trim();
    if (v) {
      if (addTarget === 'command') onAddCommand(v);
      else if (addTarget === 'phrase') onAddPhrase(v);
    }
    setAddValue('');
    setAddTarget(null);
  };

  const handleAddKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter') { e.preventDefault(); commitAdd(); }
    if (e.key === 'Escape') { setAddTarget(null); setAddValue(''); }
  };

  const startEdit = (type: 'command' | 'phrase', original: string) => {
    setEditingItem({ type, original });
    setEditValue(original);
  };

  const commitEdit = () => {
    if (!editingItem) return;
    const v = editValue.trim();
    const { type, original } = editingItem;
    if (v && v !== original) {
      if (type === 'command') { onRemoveCommand(original); onAddCommand(v); }
      else { onRemovePhrase(original); onAddPhrase(v); }
    }
    setEditingItem(null);
    setEditValue('');
  };

  const handleEditKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter') { e.preventDefault(); commitEdit(); }
    if (e.key === 'Escape') { setEditingItem(null); setEditValue(''); }
  };

  const handleCopyItem = (kind: 'command' | 'phrase' | 'skill', value: string, e: JSX.TargetedMouseEvent<HTMLButtonElement>, keySuffix?: string) => {
    e.stopPropagation();
    const itemKey = `${kind}:${keySuffix ?? value}`;
    const requestSeq = ++copyRequestSeqRef.current;
    copyToClipboard(
      value,
      () => {
        if (copyRequestSeqRef.current !== requestSeq) return;
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        setCopiedKey(itemKey);
        const timer = setTimeout(() => {
          if (copiedTimerRef.current !== timer) return;
          copiedTimerRef.current = null;
          setCopiedKey((prev) => (prev === itemKey ? null : prev));
        }, 1500);
        copiedTimerRef.current = timer;
      },
    );
  };

  const toggleBuiltinCollapsed = (kind: 'command' | 'phrase') => {
    if (kind === 'command') {
      setBuiltinCommandsCollapsed((prev) => {
        const next = !prev;
        writeStoredBoolean(BUILTIN_COMMANDS_COLLAPSED_KEY, next);
        return next;
      });
      return;
    }
    setBuiltinPhrasesCollapsed((prev) => {
      const next = !prev;
      writeStoredBoolean(BUILTIN_PHRASES_COLLAPSED_KEY, next);
      return next;
    });
  };

  const toggleManageSection = (kind: 'command' | 'phrase') => {
    if (kind === 'command') {
      setManageCommands((prev) => {
        const next = !prev;
        if (!next && editingItem?.type === 'command') {
          setEditingItem(null);
          setEditValue('');
        }
        return next;
      });
      return;
    }
    setManagePhrases((prev) => {
      const next = !prev;
      if (!next && editingItem?.type === 'phrase') {
        setEditingItem(null);
        setEditValue('');
      }
      return next;
    });
  };

  const renderQuickEntriesSection = ({
    kind,
    title,
    myTitle,
    builtinTitle,
    builtinItems,
    customItems,
    managing,
    builtinCollapsed,
    onRemoveItem,
  }: {
    kind: 'command' | 'phrase';
    title: string;
    myTitle: string;
    builtinTitle: string;
    builtinItems: readonly string[];
    customItems: readonly string[];
    managing: boolean;
    builtinCollapsed: boolean;
    onRemoveItem: (item: string) => void;
  }) => {
    const isCommand = kind === 'command';
    return (
      <section class={`qp-section qp-section-${kind}`} data-qp-section={kind}>
        <div class="qp-section-header">
          <div class="qp-section-title-wrap">
            <h3 class="qp-section-title">{title}</h3>
            <span class="qp-section-count">{builtinItems.length + customItems.length}</span>
          </div>
          {customItems.length > 0 && (
            <div class="qp-section-actions">
              <button
                type="button"
                class={`qp-manage-btn${managing ? ' is-active' : ''}`}
                aria-pressed={managing}
                onClick={() => toggleManageSection(kind)}
              >
                {managing ? t('quick_input.done') : t('quick_input.manage')}
              </button>
            </div>
          )}
        </div>

        {customItems.length > 0 && (
          <div class="qp-subsection qp-subsection-custom">
            <div class="qp-sub-header">
              <span>{myTitle}</span>
              <span class="qp-section-count">{customItems.length}</span>
            </div>
            <div class="qp-custom-grid">
              {customItems.map((item) => (
                editingItem?.type === kind && editingItem.original === item ? (
                  <div key={item} class="qp-custom-card qp-custom-card-editing">
                    <input
                      ref={editInputRef}
                      class="qp-edit-input qp-card-edit-input"
                      value={editValue}
                      onInput={(e) => setEditValue((e.target as HTMLInputElement).value)}
                      onKeyDown={handleEditKeyDown}
                      onBlur={commitEdit}
                    />
                  </div>
                ) : (
                  <div
                    key={item}
                    class={`qp-custom-card${isCommand ? ' is-command' : ''}${managing ? ' is-managing' : ''}`}
                    title={item}
                  >
                    <button
                      type="button"
                      class="qp-custom-card-text"
                      title={item}
                      onClick={() => handleSend(item)}
                    >
                      {normalizeSingleLinePreview(item)}
                    </button>
                    <div class="qp-card-actions">
                      <button
                        type="button"
                        class={`qp-card-action-btn qp-card-copy-btn${copiedKey === `${kind}:${item}` ? ' is-copied' : ''}`}
                        title={copiedKey === `${kind}:${item}` ? t('quick_input.copied_item') : t('quick_input.copy_item')}
                        aria-label={copiedKey === `${kind}:${item}` ? t('quick_input.copied_item') : t('quick_input.copy_item')}
                        onClick={(e) => handleCopyItem(kind, item, e)}
                      >
                        {copiedKey === `${kind}:${item}` ? '✓' : <CopyCardIcon />}
                      </button>
                      {managing && (
                        <>
                          <button
                            type="button"
                            class="qp-card-action-btn qp-card-edit-btn"
                            title={t('quick_input.edit_item')}
                            aria-label={`${t('quick_input.edit_item')} ${item}`}
                            onClick={(e) => { e.stopPropagation(); startEdit(kind, item); }}
                          >✎</button>
                          <button
                            type="button"
                            class="qp-card-action-btn qp-card-del-btn"
                            title={t('quick_input.delete_item')}
                            aria-label={`${t('quick_input.delete_item')} ${item}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (confirm(t('quick_input.confirm_delete'))) onRemoveItem(item);
                            }}
                          >✕</button>
                        </>
                      )}
                    </div>
                  </div>
                )
              ))}
            </div>
          </div>
        )}

        {builtinItems.length > 0 && (
          <div class="qp-subsection qp-subsection-builtin">
            <div class="qp-sub-header qp-sub-header-collapsible">
              <button
                type="button"
                class="qp-sub-header-toggle"
                aria-expanded={!builtinCollapsed}
                onClick={() => toggleBuiltinCollapsed(kind)}
              >
                <span class={`qp-sub-chevron${builtinCollapsed ? ' is-collapsed' : ''}`} aria-hidden="true">⌄</span>
                <span>{builtinTitle}</span>
                <span class="qp-section-count">{builtinItems.length}</span>
              </button>
            </div>
            {!builtinCollapsed && (
              <div class="qp-builtin-chips">
                {builtinItems.map((item) => {
                  const descKey = isCommand ? getQuickCommandDescriptionKey(item) : null;
                  const desc = descKey ? t(descKey) : '';
                  const shortLabel = isCommand ? getQuickCommandShortLabel(item, t) : '';
                  return (
                    <button
                      key={item}
                      type="button"
                      class={`qp-chip-default${isCommand ? ' is-command' : ''}`}
                      data-builtin-command={isCommand ? item : undefined}
                      title={desc || undefined}
                      onClick={() => handleSend(item)}
                    >
                      {isCommand ? (
                        <>
                          <span class="qp-chip-cmd">{item}</span>
                          {shortLabel ? <span class="qp-chip-label">{shortLabel}</span> : null}
                        </>
                      ) : item}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </section>
    );
  };

  // ── Alias tab handlers ──
  const openAliasCreate = () => {
    setAliasError(null);
    setAliasForm({ original: null, name: '', value: '', description: '', tags: '' });
  };
  const openAliasEdit = (name: string) => {
    const entry = allAliases.find((a) => a.name === name);
    if (!entry) return;
    setAliasError(null);
    setAliasForm({ original: entry.name, name: entry.name, value: entry.value, description: entry.description ?? '', tags: (entry.tags ?? []).join(' ') });
  };
  const closeAliasForm = () => {
    setAliasForm(null);
    setAliasError(null);
    setAliasSaving(false);
  };

  const commitAlias = async () => {
    if (!aliasForm || aliasSaving) return;
    const name = aliasForm.name.trim();
    const value = aliasForm.value;
    const description = aliasForm.description.trim();
    // Tags are entered as a free-text, space-separated string; split into the
    // wire array (whitespace-collapsed, empties dropped). The server + shared
    // validateAliasTags remain authoritative on count/length/control chars.
    const tags = aliasForm.tags.trim().split(/\s+/).filter(Boolean);
    // Client-side validation with the shared validators gives instant, localized
    // feedback via the same reason codes the server enforces (server remains
    // authoritative — its AliasApiError reason overrides on any mismatch).
    const nameErr = validateAliasName(name);
    if (nameErr) { setAliasError(nameErr); return; }
    const valueErr = validateAliasValue(value);
    if (valueErr) { setAliasError(valueErr); return; }
    const descErr = validateAliasDescription(description || undefined);
    if (descErr) { setAliasError(descErr); return; }
    // Validate the space-separated tags before sending (Cx1-6); the server is
    // authoritative and also rejects invalid ones — surface `alias_tags_invalid`.
    const tagsErr = validateAliasTags(tags.length > 0 ? tags : undefined);
    if (tagsErr) { setAliasError(tagsErr); return; }

    setAliasSaving(true);
    setAliasError(null);
    try {
      const existing = aliasForm.original
        ? allAliases.find((entry) => entry.name === aliasForm.original)
        : undefined;
      // Preserve the server row id on rename so durable verification-machine
      // associations follow the alias automatically.
      await createAlias({
        ...(existing?.id ? { id: existing.id } : {}),
        name,
        value,
        ...(description ? { description } : {}),
        ...(tags.length > 0 ? { tags } : {}),
      });
      closeAliasForm();
    } catch (err) {
      setAliasSaving(false);
      const reason = err instanceof AliasApiError ? err.reason : null;
      setAliasError(reason ?? 'generic');
    }
  };

  const deleteAliasEntry = async (name: string) => {
    if (!confirm(t('alias.delete_confirm'))) return;
    try {
      await removeAlias(name);
    } catch {
      // Removal failures are non-fatal for the UI; surface a generic notice.
      setAliasError('generic');
    }
  };

  const aliasErrorText = aliasError
    // The limits are passed in rather than restated in each locale string, so a
    // change to the shared constant cannot leave seven translations claiming a
    // number the server no longer enforces.
    ? (aliasError === 'generic'
      ? t('alias.error.generic')
      : t(`alias.error.${aliasError}`, { max: ALIAS_DESCRIPTION_MAX }))
    : null;

  const panel = (
    <>
      <div
        class={`qp-backdrop ${REMOTE_DESKTOP_POINTER_OVERLAY_CLASS}`}
        style={portalZIndex === undefined ? undefined : { zIndex: portalZIndex - 1 }}
        onClick={onClose}
      />
      <div
        class={`qp${quickOnly ? ' is-quick-only' : ''} ${REMOTE_DESKTOP_POINTER_OVERLAY_CLASS}`}
        ref={panelRef}
        style={portalZIndex === undefined ? panelStyle : { ...panelStyle, zIndex: portalZIndex }}
        role="dialog"
        aria-label={t('quick_input.title')}
      >
        {/* Machine tab is present only when the account has controlled nodes. */}
        {!quickOnly && <div class="qp-tabs">
          <button class={`qp-tab${activeTab === 'quick' ? ' active' : ''}`} onClick={() => setActiveTab('quick')}>
            ⚡ {t('quick_input.tab_quick')}
          </button>
          {ws && (
            <button class={`qp-tab${activeTab === 'files' ? ' active' : ''}`} onClick={() => setActiveTab('files')}>
              📁 {t('quick_input.tab_files')}
            </button>
          )}
          {onInsertSkill && (
            <button
              class={`qp-tab${activeTab === 'skills' ? ' active' : ''}`}
              data-testid="qp-tab-skills"
              onClick={() => setActiveTab('skills')}
            >
              ✨ {t('quick_input.tab_skills')}
            </button>
          )}
          <button class={`qp-tab${activeTab === 'alias' ? ' active' : ''}`} onClick={() => setActiveTab('alias')}>
            🔖 {t('alias.tab')}
          </button>
          {machines.length > 0 && (
            <button class={`qp-tab${activeTab === 'machines' ? ' active' : ''}`} onClick={() => setActiveTab('machines')}>
              🖥 {t('quick_input.tab_machines')}
            </button>
          )}
          <button class={`qp-tab${activeTab === 'verification' ? ' active' : ''}`} onClick={() => setActiveTab('verification')}>
            🧪 {t('quick_input.tab_verification')}
          </button>
        </div>}

        {/* Skills tab — JetBrains-style Installed (local-first) | Marketplace (featured + npx/skills.sh). */}
        {activeTab === 'skills' && onInsertSkill && (
          <div class="qp-skill-panel">
            <div class="qp-skill-subtabs" role="tablist" aria-label={t('quick_input.tab_skills')}>
              <button
                key="installed"
                type="button"
                role="tab"
                aria-selected={skillSubTab === 'installed'}
                data-testid="qp-skill-subtab-installed"
                class={`qp-skill-subtab${skillSubTab === 'installed' ? ' active' : ''}`}
                onClick={() => {
                  invalidateMarketplaceSearch();
                  setSkillSubTab('installed');
                }}
              >
                {t('quick_input.skills_tab_installed')} ({dedupedSkills.length})
              </button>
              <button
                key="marketplace"
                type="button"
                role="tab"
                aria-selected={skillSubTab === 'marketplace'}
                data-testid="qp-skill-subtab-marketplace"
                class={`qp-skill-subtab${skillSubTab === 'marketplace' ? ' active' : ''}`}
                onClick={() => setSkillSubTab('marketplace')}
              >
                {t('quick_input.skills_tab_marketplace')}
              </button>
              <button
                type="button"
                class="qp-toolbar-btn qp-skill-refresh-btn"
                data-testid="qp-skill-refresh"
                disabled={skillsLoading || !onRefreshSkills}
                aria-busy={skillsLoading}
                title={t('common.refresh')}
                aria-label={t('common.refresh')}
                onClick={() => { if (!skillsLoading) onRefreshSkills?.(); }}
              >
                ↻ {t('common.refresh')}
              </button>
            </div>

            {skillSubTab === 'installed' ? (
              <>
                <div class="qp-add-row qp-skill-search-row">
                  <input
                    ref={skillSearchInputRef}
                    type="search"
                    class="qp-add-input qp-machine-search-input"
                    data-testid="qp-skill-search"
                    value={skillSearch}
                    onInput={(e) => setSkillSearch((e.target as HTMLInputElement).value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && skillSearch) {
                        e.preventDefault();
                        e.stopPropagation();
                        setSkillSearch('');
                      } else if (e.key === 'Enter' && visibleSkills.length === 0 && skillSearch.trim()) {
                        e.preventDefault();
                        e.stopPropagation();
                        openMarketplaceWithQuery(skillSearch);
                      }
                    }}
                    placeholder={t('quick_input.skills_search_placeholder')}
                    aria-label={t('quick_input.skills_search_placeholder')}
                  />
                  {skillSearch && (
                    <button
                      type="button"
                      class="qp-add-cancel qp-search-clear"
                      data-testid="qp-skill-search-clear"
                      aria-label={t('alias.cancel')}
                      title={t('alias.cancel')}
                      onClick={() => {
                        setSkillSearch('');
                        skillSearchInputRef.current?.focus();
                      }}
                    >✕</button>
                  )}
                  <span class="qp-alias-count" data-testid="qp-skill-count">{visibleSkills.length}</span>
                </div>

                <div class="qp-skill-toolbar">
                  <div class="qp-skill-mode-toggle" role="group" aria-label={t('quick_input.tab_skills')}>
                    <button
                      type="button"
                      class={`qp-skill-mode-btn${skillGroupMode === AGENT_SKILL_GROUP_MODE.DIR ? ' active' : ''}`}
                      data-testid="qp-skill-mode-dir"
                      aria-pressed={skillGroupMode === AGENT_SKILL_GROUP_MODE.DIR}
                      onClick={() => {
                        setSkillGroupMode(AGENT_SKILL_GROUP_MODE.DIR);
                        setSkillFilterKey('all');
                      }}
                    >
                      {t('quick_input.skills_group_by_dir')}
                    </button>
                    <button
                      type="button"
                      class={`qp-skill-mode-btn${skillGroupMode === AGENT_SKILL_GROUP_MODE.CATEGORY ? ' active' : ''}`}
                      data-testid="qp-skill-mode-category"
                      aria-pressed={skillGroupMode === AGENT_SKILL_GROUP_MODE.CATEGORY}
                      onClick={() => {
                        setSkillGroupMode(AGENT_SKILL_GROUP_MODE.CATEGORY);
                        setSkillFilterKey('all');
                      }}
                    >
                      {t('quick_input.skills_group_by_category')}
                    </button>
                  </div>
                  <div class="qp-alias-hint qp-skill-hint">{t('quick_input.skills_usage_hint')}</div>
                </div>

                {skillFilterOptions.length > 0 && (
                  <div class="controlled-nodes-group-filter qp-skill-filter-bar" role="tablist" aria-label={t('quick_input.tab_skills')}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={effectiveSkillFilter === 'all'}
                      data-testid="qp-skill-filter-all"
                      class={`controlled-nodes-team-chip${effectiveSkillFilter === 'all' ? ' is-active' : ''}`}
                      onClick={() => setSkillFilterKey('all')}
                    >
                      {t('quick_input.all')}
                      <span class="controlled-nodes-team-chip-count">{searchableSkills.length}</span>
                    </button>
                    {skillFilterOptions.map((opt, idx) => (
                      <button
                        key={opt.key}
                        type="button"
                        role="tab"
                        aria-selected={effectiveSkillFilter === opt.key}
                        data-testid={`qp-skill-filter-${idx}`}
                        data-skill-filter={opt.key}
                        class={`controlled-nodes-team-chip${effectiveSkillFilter === opt.key ? ' is-active' : ''}`}
                        title={opt.label}
                        onClick={() => setSkillFilterKey((curr) => (curr === opt.key ? 'all' : opt.key))}
                      >
                        {opt.label}
                        <span class="controlled-nodes-team-chip-count">{opt.count}</span>
                      </button>
                    ))}
                  </div>
                )}

                <div class="qp-skill-items" role="listbox" aria-label={t('quick_input.tab_skills')}>
                  {skillsLoading && dedupedSkills.length === 0 ? (
                    <div class="qp-history-empty" data-testid="qp-skill-loading">{t('quick_input.loading')}</div>
                  ) : visibleSkills.length === 0 ? (
                    <div class="qp-history-empty qp-skill-empty-state">
                      <span data-testid="qp-skill-empty">{skillSearch.trim() ? t('skill.no_results') : t('skill.empty')}</span>
                      {skillSearch.trim() && (
                        <button
                          type="button"
                          class="qp-skill-goto-marketplace-btn"
                          data-testid="qp-skill-goto-marketplace"
                          onClick={() => openMarketplaceWithQuery(skillSearch)}
                        >
                          {t('quick_input.skills_search_marketplace_cta', { query: skillSearch.trim() })}
                        </button>
                      )}
                    </div>
                  ) : (
                    <>
                      {groupedSkills.map((group) => {
                        const isCollapsed = Boolean(collapsedSkillGroups[`${skillGroupMode}:${group.key}`]);
                        return (
                          <section key={group.key} class="qp-skill-group" data-skill-group={group.key}>
                            <button
                              type="button"
                              class="qp-skill-group-header"
                              data-testid="qp-skill-group-header"
                              aria-expanded={!isCollapsed}
                              aria-label={t('quick_input.skills_toggle_group', { name: group.label })}
                              onClick={() => setCollapsedSkillGroups((prev) => ({
                                ...prev,
                                [`${skillGroupMode}:${group.key}`]: !prev[`${skillGroupMode}:${group.key}`],
                              }))}
                            >
                              <span class="qp-skill-group-caret" aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
                              <span class="qp-skill-group-title">{group.label}</span>
                              {skillGroupMode === AGENT_SKILL_GROUP_MODE.DIR && (
                                <span class={`qp-skill-scope-badge${group.isProject ? ' is-project' : ''}`}>
                                  {group.isProject ? t('quick_input.skills_scope_project') : t('quick_input.skills_scope_user')}
                                </span>
                              )}
                              {group.secondaryDir && (
                                <span class="qp-skill-group-dir" title={group.secondaryDir}>{group.secondaryDir}</span>
                              )}
                              <span class="qp-skill-group-count">{group.items.length}</span>
                            </button>
                            {!isCollapsed && (
                              <div class="qp-skill-group-grid">
                                {group.items.map((skill, index) => {
                                  const marker = buildAgentSkillMarker(skill, dedupedSkills);
                                  const sourceLabel = agentSkillSourceLabel(skill);
                                  const displayTitle = agentSkillDisplayTitle(skill);
                                  const isMounted = Boolean(mountedSkillMarkers?.has(marker));
                                  const rowKey = `${skill.name}:${skill.uri ?? skill.displayPath ?? skill.source ?? skill.sourceUrl ?? skill.layer ?? index}`;
                                  const copyItemKey = `skill:${rowKey}`;
                                  const isCopied = copiedKey === copyItemKey;
                                  const missingBinsText = skill.missingBins && skill.missingBins.length > 0
                                    ? t('sharedContext.management.agentSkills.missingBins', { bins: skill.missingBins.join(', ') })
                                    : null;
                                  const showDisambig = (visibleTitleCounts.get(displayTitle) ?? 0) > 1;
                                  const disambigHint = skill.source?.trim() || agentSkillDirectoryGroup(skill);
                                  const tooltipParts = [
                                    skill.title && skill.title !== skill.name ? `${skill.title} (${skill.name})` : skill.name,
                                    skill.description?.trim() || '',
                                    sourceLabel,
                                    missingBinsText || '',
                                    marker,
                                  ].filter(Boolean);
                                  return (
                                    <div
                                      key={rowKey}
                                      class={`qp-pill qp-alias-item qp-skill-item${isMounted ? ' is-mounted' : ''}${missingBinsText ? ' has-missing-bins' : ''}`}
                                    >
                                      <button
                                        type="button"
                                        role="option"
                                        aria-selected={isMounted}
                                        class="qp-skill-item-btn"
                                        data-testid={`qp-skill-item-${skill.name}`}
                                        data-skill-marker={marker}
                                        title={tooltipParts.join('\n')}
                                        onClick={() => {
                                          onInsertSkill(skill);
                                          onClose();
                                        }}
                                      >
                                        <span class="qp-skill-title">
                                          {displayTitle}
                                          {showDisambig && disambigHint ? (
                                            <span class="qp-skill-disambig"> @{disambigHint}</span>
                                          ) : null}
                                        </span>
                                        {isMounted && (
                                          <span class="qp-skill-mounted-badge" data-testid={`qp-skill-mounted-${skill.name}`}>
                                            {t('quick_input.skill_mounted')}
                                          </span>
                                        )}
                                        {missingBinsText && (
                                          <span class="qp-skill-missing-indicator" title={missingBinsText} aria-label={missingBinsText}>
                                            <span aria-hidden="true">⚠</span>
                                            <span class="qp-sr-only">{missingBinsText}</span>
                                          </span>
                                        )}
                                      </button>
                                      <button
                                        type="button"
                                        class={`qp-skill-copy-btn${isCopied ? ' is-copied' : ''}`}
                                        data-testid={`qp-skill-copy-${skill.name}`}
                                        title={isCopied ? t('quick_input.copied_item') : t('quick_input.copy_item')}
                                        aria-label={isCopied ? t('quick_input.copied_item') : t('quick_input.copy_item')}
                                        onClick={(e) => handleCopyItem('skill', marker, e, rowKey)}
                                      >
                                        {isCopied ? '✓' : <CopyCardIcon />}
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </section>
                        );
                      })}
                      {skillSearch.trim() && (
                        <div class="qp-skill-market-jump-footer">
                          <button
                            type="button"
                            class="qp-skill-goto-marketplace-btn"
                            data-testid="qp-skill-goto-marketplace"
                            onClick={() => openMarketplaceWithQuery(skillSearch)}
                          >
                            {t('quick_input.skills_search_marketplace_cta', { query: skillSearch.trim() })}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </>
            ) : (
              <div class="qp-skill-marketplace" data-testid="qp-skill-marketplace-pane">
                <div class="qp-add-row qp-skill-search-row">
                  <input
                    ref={marketSearchInputRef}
                    type="search"
                    class="qp-add-input qp-machine-search-input"
                    data-testid="qp-skill-market-search"
                    value={marketSearch}
                    onInput={(e) => handleMarketSearchChange((e.target as HTMLInputElement).value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && marketSearch) {
                        e.preventDefault();
                        e.stopPropagation();
                        handleMarketSearchChange('');
                      } else if (e.key === 'Enter' && canSearchMarketplace) {
                        e.preventDefault();
                        e.stopPropagation();
                        void runOnlineSkillSearch();
                      }
                    }}
                    placeholder={t('quick_input.skills_market_placeholder')}
                    aria-label={t('quick_input.skills_market_placeholder')}
                  />
                  {marketSearch && (
                    <button
                      type="button"
                      class="qp-add-cancel qp-search-clear"
                      data-testid="qp-skill-market-clear"
                      aria-label={t('alias.cancel')}
                      title={t('alias.cancel')}
                      onClick={() => {
                        handleMarketSearchChange('');
                        marketSearchInputRef.current?.focus();
                      }}
                    >✕</button>
                  )}
                  <button
                    type="button"
                    class="qp-toolbar-btn qp-skill-npx-btn"
                    data-testid="qp-skill-npx-search"
                    disabled={!canSearchMarketplace || onlineSearchState.status === 'loading'}
                    title={t('quick_input.skills_npx_search')}
                    aria-label={t('quick_input.skills_npx_search')}
                    onClick={() => void runOnlineSkillSearch()}
                  >
                    {onlineSearchState.status === 'loading' ? t('quick_input.skills_npx_searching') : t('quick_input.skills_npx_search')}
                  </button>
                </div>

                <div class="controlled-nodes-group-filter qp-skill-filter-bar" role="tablist" aria-label={t('quick_input.skills_tab_marketplace')}>
                  {(['all', ...Object.values(AGENT_SKILLS_FEATURED_CATEGORY)] as const).map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      role="tab"
                      aria-selected={marketCategory === cat}
                      data-testid={`qp-skill-market-cat-${cat}`}
                      class={`controlled-nodes-team-chip${marketCategory === cat ? ' is-active' : ''}`}
                      onClick={() => setMarketCategory(cat)}
                    >
                      {t(`sharedContext.management.agentSkills.featured.categories.${cat}`)}
                    </button>
                  ))}
                </div>

                {(parsedMarketQuery.npxSource || onlineInstallMessage) && (
                  <div class="qp-skill-market-banner">
                    {parsedMarketQuery.npxSource && isAgentSkillSource(parsedMarketQuery.npxSource) && (() => {
                      const targetKey = getSkillInstallTargetKey(parsedMarketQuery.npxSource, parsedMarketQuery.npxSkill);
                      const repoOp = findMatchingSkillOp(activeSkillOps, parsedMarketQuery.npxSource, parsedMarketQuery.npxSkill);
                      const repoInstalled = Boolean(effectiveServerId && recentlyInstalledSet.has(targetKey));
                      const repoBusy = !repoInstalled && Boolean(repoOp);
                      return (
                        <div class="qp-skill-market-actions">
                          <button
                            type="button"
                            class={`qp-skill-npx-install-btn${repoBusy ? ' is-installing' : ''}`}
                            data-testid="qp-skill-npx-install-repo"
                            disabled={repoBusy || repoInstalled}
                            title={!effectiveServerId ? t('quick_input.skills_npx_no_server') : undefined}
                            onClick={() => installOnlineSkill(parsedMarketQuery.npxSource!, parsedMarketQuery.npxSkill)}
                          >
                            {repoInstalled
                              ? t('quick_input.skills_npx_installed')
                              : repoOp
                                ? formatInstallingLabel(repoOp)
                                : parsedMarketQuery.npxSkill
                                  ? t('quick_input.skills_npx_install_repo', { source: `${parsedMarketQuery.npxSource}@${parsedMarketQuery.npxSkill}` })
                                  : t('quick_input.skills_npx_install_repo', { source: parsedMarketQuery.npxSource })}
                          </button>
                          {repoBusy && repoOp && (
                            <button
                              type="button"
                              class="qp-skill-npx-cancel-btn"
                              data-testid="qp-skill-npx-cancel-repo"
                              disabled={Boolean(repoOp.cancelling)}
                              onClick={() => cancelOnlineSkillOp(repoOp.opId)}
                            >
                              {repoOp.cancelling ? t('quick_input.skills_npx_cancelling') : t('quick_input.skills_npx_cancel')}
                            </button>
                          )}
                        </div>
                      );
                    })()}
                    {onlineInstallMessage && (
                      <div class="qp-skill-npx-notice" data-testid="qp-skill-npx-notice">{onlineInstallMessage}</div>
                    )}
                  </div>
                )}

                <div class="qp-skill-market-body">
                  {onlineSearchState.status !== 'idle' ? (
                    <div class="qp-skill-npx-results" data-testid="qp-skill-npx-panel">
                      <div class="qp-skill-npx-header">
                        <span class="qp-skill-npx-title">{t('quick_input.skills_npx_results_title')}</span>
                        <button
                          type="button"
                          class="qp-skill-npx-close"
                          data-testid="qp-skill-npx-close"
                          aria-label={t('quick_input.skills_npx_close')}
                          title={t('quick_input.skills_npx_close')}
                          onClick={() => invalidateMarketplaceSearch()}
                        >✕</button>
                      </div>
                      {onlineSearchState.status === 'loading' && (
                        <div class="qp-skill-npx-status" data-testid="qp-skill-npx-loading">{t('quick_input.skills_npx_searching')}</div>
                      )}
                      {onlineSearchState.status === 'error' && (
                        <div class="qp-skill-npx-status is-error" data-testid="qp-skill-npx-error">{t('quick_input.skills_npx_unavailable')}</div>
                      )}
                      {onlineSearchState.status === 'ready' && onlineSearchState.results.length === 0 && (
                        <div class="qp-skill-npx-status" data-testid="qp-skill-npx-empty">{t('quick_input.skills_npx_empty')}</div>
                      )}
                      {onlineSearchState.status === 'ready' && onlineSearchState.results.length > 0 && (
                        <div class="qp-skill-npx-list">
                          {onlineSearchState.results.map((result) => {
                            const installKey = `${result.source}:${result.name}`;
                            const targetKey = getSkillInstallTargetKey(result.source, result.name);
                            const activeOp = findMatchingSkillOp(activeSkillOps, result.source, result.name);
                            const localMatch = findInstalledSkillMatch(result.name, result.source);
                            const featuredMatch = findFeaturedSkillMatch(result.name, result.source);
                            const subtitleSummary = localMatch?.description?.trim() || (featuredMatch ? t(featuredMatch.summaryKey) : '');
                            const installsText = t('quick_input.skills_npx_installs', { count: result.installs });
                            const subtitleText = subtitleSummary
                              ? `${subtitleSummary} · ${result.source} · ${installsText}`
                              : `${result.source} · ${installsText}`;
                            const isInstalled = Boolean(localMatch) || Boolean(effectiveServerId && recentlyInstalledSet.has(targetKey));
                            const isBusy = !isInstalled && Boolean(activeOp);
                            return (
                              <div key={installKey} class="qp-skill-npx-row" data-testid={`qp-skill-npx-result-${result.name}`}>
                                <div class="qp-skill-npx-meta">
                                  <span class="qp-skill-npx-name">{localMatch ? agentSkillDisplayTitle(localMatch) : result.name}</span>
                                  <span class="qp-skill-npx-source">{subtitleText}</span>
                                </div>
                                <div class="qp-skill-market-actions">
                                  {localMatch && (
                                    <button
                                      type="button"
                                      class="qp-skill-market-attach-btn"
                                      data-testid={`qp-skill-market-attach-${result.name}`}
                                      onClick={() => {
                                        onInsertSkill(localMatch);
                                        onClose();
                                      }}
                                    >
                                      {t('quick_input.skills_market_attach')}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    class={`qp-skill-npx-install-btn${isBusy ? ' is-installing' : ''}`}
                                    data-testid={`qp-skill-npx-install-${result.name}`}
                                    disabled={isInstalled || isBusy}
                                    title={!effectiveServerId && !isInstalled ? t('quick_input.skills_npx_no_server') : undefined}
                                    onClick={() => installOnlineSkill(result.source, result.name)}
                                  >
                                    {isInstalled
                                      ? t('quick_input.skills_npx_installed')
                                      : isBusy && activeOp
                                        ? formatInstallingLabel(activeOp)
                                        : t('quick_input.skills_npx_install')}
                                  </button>
                                  {isBusy && activeOp && (
                                    <button
                                      type="button"
                                      class="qp-skill-npx-cancel-btn"
                                      data-testid={`qp-skill-npx-cancel-${result.name}`}
                                      disabled={Boolean(activeOp.cancelling)}
                                      onClick={() => cancelOnlineSkillOp(activeOp.opId)}
                                    >
                                      {activeOp.cancelling ? t('quick_input.skills_npx_cancelling') : t('quick_input.skills_npx_cancel')}
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div class="qp-skill-featured-list" data-testid="qp-skill-featured-list">
                      <div class="qp-skill-featured-heading">{t('quick_input.skills_market_featured_title')}</div>
                      {filteredFeaturedCatalog.length === 0 ? (
                        <div class="qp-history-empty">{t('skill.no_results')}</div>
                      ) : (
                        filteredFeaturedCatalog.map((entry) => {
                          const installKey = `${entry.source}:${entry.name}`;
                          const targetKey = getSkillInstallTargetKey(entry.source, entry.name);
                          const activeOp = findMatchingSkillOp(activeSkillOps, entry.source, entry.name);
                          const localMatch = findInstalledSkillMatch(entry.name, entry.source);
                          const isInstalled = Boolean(localMatch) || Boolean(effectiveServerId && recentlyInstalledSet.has(targetKey));
                          const isBusy = !isInstalled && Boolean(activeOp);
                          return (
                            <div key={installKey} class="qp-skill-npx-row qp-skill-featured-row" data-testid={`qp-skill-featured-${entry.name}`}>
                              <div class="qp-skill-npx-meta">
                                <div class="qp-skill-featured-title-line">
                                  <span class="qp-skill-npx-name">{localMatch ? agentSkillDisplayTitle(localMatch) : entry.name}</span>
                                  <span class="qp-skill-scope-badge">{t(`sharedContext.management.agentSkills.featured.categories.${entry.category}`)}</span>
                                </div>
                                <span class="qp-skill-npx-source">{t(entry.summaryKey)} · {entry.source}</span>
                              </div>
                              <div class="qp-skill-market-actions">
                                {localMatch && (
                                  <button
                                    type="button"
                                    class="qp-skill-market-attach-btn"
                                    data-testid={`qp-skill-market-attach-${entry.name}`}
                                    onClick={() => {
                                      onInsertSkill(localMatch);
                                      onClose();
                                    }}
                                  >
                                    {t('quick_input.skills_market_attach')}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  class={`qp-skill-npx-install-btn${isBusy ? ' is-installing' : ''}`}
                                  data-testid={`qp-skill-npx-install-${entry.name}`}
                                  disabled={isInstalled || isBusy}
                                  title={!effectiveServerId && !isInstalled ? t('quick_input.skills_npx_no_server') : undefined}
                                  onClick={() => installOnlineSkill(entry.source, entry.name)}
                                >
                                  {isInstalled
                                    ? t('quick_input.skills_npx_installed')
                                    : isBusy && activeOp
                                      ? formatInstallingLabel(activeOp)
                                      : t('quick_input.skills_npx_install')}
                                </button>
                                {isBusy && activeOp && (
                                  <button
                                    type="button"
                                    class="qp-skill-npx-cancel-btn"
                                    data-testid={`qp-skill-npx-cancel-${entry.name}`}
                                    disabled={Boolean(activeOp.cancelling)}
                                    onClick={() => cancelOnlineSkillOp(activeOp.opId)}
                                  >
                                    {activeOp.cancelling ? t('quick_input.skills_npx_cancelling') : t('quick_input.skills_npx_cancel')}
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Controlled-node tab — display names are mutable, canonical node IDs
            are stable. Connectivity is informational: an offline node can still
            be referenced in a task and resolve once it reconnects. */}
        {activeTab === 'machines' && machines.length > 0 && (
          <div class="qp-machine-panel">
            <div class="qp-add-row qp-machine-search-row">
              <input
                ref={machineSearchInputRef}
                type="search"
                class="qp-add-input qp-machine-search-input"
                data-testid="qp-machine-search"
                value={machineSearch}
                onInput={(e) => setMachineSearch((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && machineSearch) {
                    e.preventDefault();
                    e.stopPropagation();
                    setMachineSearch('');
                  }
                }}
                placeholder={t('controlled_nodes.search_placeholder')}
                aria-label={t('controlled_nodes.search_placeholder')}
              />
              {machineSearch && (
                <button
                  type="button"
                  class="qp-add-cancel qp-search-clear"
                  data-testid="qp-machine-search-clear"
                  aria-label={t('controlled_nodes.search_clear')}
                  title={t('controlled_nodes.search_clear')}
                  onClick={() => {
                    setMachineSearch('');
                    machineSearchInputRef.current?.focus();
                  }}
                >✕</button>
              )}
              <span class="qp-alias-count" data-testid="qp-machine-count">{visibleMachineEntries.length}</span>
            </div>
            <div class="qp-alias-hint">{t('machine.usage_hint')}</div>
            {machineGroups.length > 0 && (
              <div class="controlled-nodes-group-filter qp-machine-group-filter" role="tablist" aria-label={t('controlled_nodes.group_filter_label')}>
                <MachineGroupTabs machines={machines} group={machineGroup} onSelect={setMachineGroup} testIdPrefix="qp-machine-group" />
              </div>
            )}
            <div class="qp-machine-items" role="listbox" aria-label={t('quick_input.tab_machines')}>
              {visibleMachineEntries.length === 0 && (
                <div class="qp-history-empty" data-testid="qp-machine-empty">
                  {hasMachineSearch ? t('controlled_nodes.no_matching_machines') : t('controlled_nodes.empty')}
                </div>
              )}
              {visibleMachineEntries.map(({ machine, isOtherGroup, groupLabels }) => {
                const otherGroupLabel = isOtherGroup ? formatOtherGroupBadge(groupLabels, t) : null;
                return (
                  <button
                    key={machine.serverId}
                    type="button"
                    class={`qp-machine-item${machine.online ? '' : ' is-offline'}${isOtherGroup ? ' is-other-group' : ''}`}
                    disabled={!onInsertMachine || !machine.nodeId}
                    title={machine.online
                      ? (machine.remark ? `${machine.displayName} — ${machine.remark}` : machine.displayName)
                      : t('machine.offline_hint')}
                    onClick={() => {
                      if (machine.nodeId) {
                        if (machine.capabilities !== undefined) {
                          onInsertMachine?.(machine.nodeId, machine.displayName, machine.capabilities);
                        } else {
                          onInsertMachine?.(machine.nodeId, machine.displayName);
                        }
                      }
                      onClose();
                    }}
                  >
                    <span class="qp-machine-item-main">
                      <span class="qp-machine-item-heading">
                        <strong>{machine.displayName}</strong>
                        {otherGroupLabel && (
                          <span
                            class="controlled-node-other-group-badge"
                            data-testid={`qp-machine-other-group-${machine.serverId}`}
                            title={otherGroupLabel}
                          >
                            {otherGroupLabel}
                          </span>
                        )}
                      </span>
                      {machine.remark && (
                        <span class="qp-machine-remark server-remark-subtitle" title={machine.remark}>
                          {machine.remark}
                        </span>
                      )}
                      <code>^^({machine.nodeId ?? MACHINE_IDENTITY_UNAVAILABLE})</code>
                    </span>
                    <span class={`qp-machine-status ${machine.online ? 'is-online' : 'is-offline'}`}>
                      {machine.online ? t('machine.online') : t('machine.offline')}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {activeTab === 'verification' && (
          <div class="qp-machine-items" role="listbox" aria-label={t('quick_input.tab_verification')}>
            <div class="qp-alias-hint">{t('quick_input.verification_hint')}</div>
            {verificationLoading && <div class="qp-history-empty">{t('quick_input.loading')}</div>}
            {verificationError && <div class="qp-alias-error" role="alert">{t('quick_input.verification_error')}</div>}
            {!verificationLoading && !verificationError && enabledVerificationMachines.length === 0 && (
              <div class="qp-history-empty">{t('quick_input.verification_empty')}</div>
            )}
            {!verificationLoading && enabledVerificationMachines.map((machine) => {
              const linkedMachine = machine.kind === VERIFICATION_MACHINE_KINDS.CONTROLLED_NODE
                ? machines.find((m) => m.nodeId === machine.target)
                : undefined;
              return (
              <button
                key={machine.id}
                type="button"
                class="qp-machine-item"
                title={linkedMachine?.remark ? `${machine.target} — ${linkedMachine.remark}` : machine.target}
                disabled={!onInsertVerificationMachine}
                onClick={() => {
                  if (!onInsertVerificationMachine) return;
                  onInsertVerificationMachine(machine);
                  onClose();
                }}
              >
                <span class="qp-machine-item-main">
                  <strong>{machine.alias}</strong>
                  {linkedMachine?.remark && (
                    <span class="qp-machine-remark server-remark-subtitle" title={linkedMachine.remark}>
                      {linkedMachine.remark}
                    </span>
                  )}
                  <code>{machine.target}</code>
                </span>
                <span class={`qp-machine-status is-${machine.lastVerificationStatus}`}>
                  {t(`controlled_nodes.verification.status_${machine.lastVerificationStatus}`)}
                </span>
              </button>
              );
            })}
            <button
              type="button"
              class="qp-toolbar-btn"
              aria-expanded={verificationPickerOpen}
              onClick={() => setVerificationPickerOpen((current) => !current)}
            >
              ＋ {t('quick_input.verification_add')}
            </button>
            {verificationPickerOpen && <div class="qp-verification-authorize">
              <div class="qp-verification-authorize-header">
                <strong>{t('quick_input.verification_add')}</strong>
                <select
                  aria-label={t('controlled_nodes.verification.scope')}
                  value={verificationScope}
                  onChange={(event) => setVerificationScope(
                    (event.target as HTMLSelectElement).value as VerificationMachineScope,
                  )}
                >
                  {projectKey && (
                    <option value={VERIFICATION_MACHINE_SCOPES.PROJECT}>
                      {t('controlled_nodes.verification.project_scope')}
                    </option>
                  )}
                  <option value={VERIFICATION_MACHINE_SCOPES.USER}>
                    {t('controlled_nodes.verification.user_scope')}
                  </option>
                </select>
              </div>
              <div class="qp-verification-source-tabs" role="tablist" aria-label={t('quick_input.verification_source')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={verificationSourceTab === 'alias'}
                  class={verificationSourceTab === 'alias' ? 'active' : ''}
                  onClick={() => setVerificationSourceTab('alias')}
                >
                  🔖 {t('alias.tab')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={verificationSourceTab === 'controlled_node'}
                  class={verificationSourceTab === 'controlled_node' ? 'active' : ''}
                  onClick={() => setVerificationSourceTab('controlled_node')}
                >
                  🖥 {t('quick_input.tab_machines')}
                </button>
              </div>
              <div class="qp-verification-source-list">
                {verificationSourceTab === 'alias' && allAliases.map((entry) => {
                  if (!isAliasId(entry.id)) return null;
                  const aliasId = entry.id;
                  const busyKey = `${VERIFICATION_MACHINE_KINDS.SSH}:${aliasId}`;
                  return (
                    <button
                      type="button"
                      key={`alias:${aliasId}`}
                      disabled={verificationBusyTarget !== null}
                      onClick={() => { void authorizeVerificationTarget({
                        alias: entry.name,
                        kind: VERIFICATION_MACHINE_KINDS.SSH,
                        target: aliasId,
                      }); }}
                    >
                      🔖 {t('quick_input.verification_authorize_alias', { name: entry.name })}
                      {verificationBusyTarget === busyKey ? '…' : ''}
                    </button>
                  );
                })}
                {verificationSourceTab === 'controlled_node' && machines.filter((machine) => machine.nodeId).map((machine) => {
                  const busyKey = `${VERIFICATION_MACHINE_KINDS.CONTROLLED_NODE}:${machine.nodeId}`;
                  return (
                    <button
                      type="button"
                      key={`node:${machine.nodeId}`}
                      title={machine.remark ? `${machine.displayName} — ${machine.remark}` : machine.displayName}
                      disabled={verificationBusyTarget !== null}
                      onClick={() => { void authorizeVerificationTarget({
                        alias: machine.displayName,
                        kind: VERIFICATION_MACHINE_KINDS.CONTROLLED_NODE,
                        target: machine.nodeId!,
                      }); }}
                    >
                      <span class="qp-machine-item-main">
                        <span>
                          🖥 {t('quick_input.verification_authorize_node', { name: machine.displayName })}
                          {verificationBusyTarget === busyKey ? '…' : ''}
                        </span>
                        {machine.remark && (
                          <span class="qp-machine-remark server-remark-subtitle" title={machine.remark}>
                            {machine.remark}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>}
          </div>
        )}

        {/* Files tab */}
        {activeTab === 'files' && ws && (
          <FileBrowser
            ws={ws}
            sessionName={sessionName}
            mode="file-multi"
            layout="panel"
            initialPath={sessionCwd ?? '~'}
            alreadyInserted={insertedPaths}
            onConfirm={(paths) => {
              setInsertedPaths((prev) => [...new Set([...prev, ...paths])]);
              const cwd = sessionCwd;
              const rel = cwd
                ? paths.map((p) => '@' + (p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p) + ' ')
                : paths.map((p) => '@' + p + ' ');
              onAppendPaths?.(rel);
              onClose();
            }}
          />
        )}

        {/* Alias tab — browse + create/edit/delete user aliases. Selecting one
            inserts its `;;(name)` marker (never the value). */}
        {activeTab === 'alias' && <div class={`qp-alias-panel${aliasForm ? ' is-editing' : ''}`}>
          <div class="qp-add-row qp-alias-search-row">
            <input
              class="qp-add-input"
              value={aliasSearch}
              onInput={(e) => setAliasSearch((e.target as HTMLInputElement).value)}
              placeholder={t('alias.search_placeholder')}
            />
            {aliasSearch && (
              <button
                type="button"
                class="qp-add-cancel qp-search-clear"
                title={t('alias.cancel')}
                onClick={() => setAliasSearch('')}
              >✕</button>
            )}
            <span class="qp-alias-count">{filteredAliases.length}</span>
            {allAliases.length > 0 && (
              <button
                type="button"
                class={`qp-manage-btn${aliasManaging ? ' is-active' : ''}`}
                aria-pressed={aliasManaging}
                onClick={() => setAliasManaging((m) => !m)}
              >
                {aliasManaging ? t('quick_input.manage_done', t('quick_input.done')) : t('quick_input.manage')}
              </button>
            )}
            <button class="qp-add-confirm" title={t('alias.add')} onClick={openAliasCreate}>＋</button>
          </div>

          <div class="qp-alias-hint">{t('alias.usage_hint')}</div>

          {aliasForm && (
            <div class="qp-alias-form">
              <div class="qp-alias-form-fields">
                <input
                  ref={aliasNameInputRef}
                  class="qp-add-input"
                  value={aliasForm.name}
                  onInput={(e) => setAliasForm((f) => f ? { ...f, name: (e.target as HTMLInputElement).value } : f)}
                  placeholder={t('alias.name_placeholder')}
                />
                <textarea
                  class="qp-add-input qp-alias-value"
                  value={aliasForm.value}
                  onInput={(e) => setAliasForm((f) => f ? { ...f, value: (e.target as HTMLTextAreaElement).value } : f)}
                  placeholder={t('alias.value_placeholder')}
                  rows={3}
                />
                <input
                  class="qp-add-input"
                  value={aliasForm.description}
                  onInput={(e) => setAliasForm((f) => f ? { ...f, description: (e.target as HTMLInputElement).value } : f)}
                  placeholder={t('alias.description_placeholder')}
                />
                <input
                  class="qp-add-input"
                  value={aliasForm.tags}
                  onInput={(e) => setAliasForm((f) => f ? { ...f, tags: (e.target as HTMLInputElement).value } : f)}
                  placeholder={t('alias.tags_placeholder')}
                />
                {aliasErrorText && <div class="qp-alias-error" role="alert">{aliasErrorText}</div>}
              </div>
              <div class="qp-alias-form-actions">
                <button class="qp-toolbar-btn qp-toolbar-btn-primary" disabled={aliasSaving} onClick={() => { void commitAlias(); }}>{t('alias.save')}</button>
                <button class="qp-toolbar-btn" onClick={closeAliasForm}>{t('alias.cancel')}</button>
              </div>
            </div>
          )}

          <div class="qp-list">
            {filteredAliases.length === 0 ? (
              <div class="qp-history-empty">
                {aliasSearch ? t('alias.no_results') : t('alias.empty')}
              </div>
            ) : (
              <div class={`qp-alias-items${aliasManaging ? ' is-managing' : ''}`}>
                {filteredAliases.map((a) => {
                  const metaParts = [a.value, a.description];
                  if (a.tags && a.tags.length > 0) metaParts.push(a.tags.map((t) => `#${t}`).join(' '));
                  const hoverTitle = metaParts.filter(Boolean).join(' — ') || a.name;
                  return (
                    <span key={a.name} class="qp-pill qp-pill-custom qp-alias-item" title={hoverTitle}>
                      <span class="qp-pill-text" onClick={() => { onInsertAlias?.(a.name); onClose(); }}>{a.name}</span>
                      {aliasManaging && (
                        <span class="qp-alias-item-actions">
                          {(() => {
                            const aliasDirectUrl = tryBuildAliasDirectLink(a.name);
                            if (!aliasDirectUrl) return null;
                            return (
                              <button
                                type="button"
                                class={`qp-pill-copy-link${copiedAliasLinkName === a.name ? ' is-copied' : ''}`}
                                title={copiedAliasLinkName === a.name ? t('common.copied') : t('alias.copy_link', 'Copy citation link')}
                                aria-label={copiedAliasLinkName === a.name ? t('common.copied') : t('alias.copy_link', 'Copy citation link')}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  copyToClipboard(aliasDirectUrl, () => {
                                    setCopiedAliasLinkName(a.name);
                                    setTimeout(() => {
                                      setCopiedAliasLinkName((cur) => (cur === a.name ? null : cur));
                                    }, 1500);
                                  });
                                }}
                              >{copiedAliasLinkName === a.name ? '✓' : '🔗'}</button>
                            );
                          })()}
                          <button type="button" class="qp-pill-edit" title={t('alias.edit')} onClick={() => openAliasEdit(a.name)}>✎</button>
                          <button type="button" class="qp-pill-del" title={t('alias.delete')} onClick={() => { void deleteAliasEntry(a.name); }}>✕</button>
                        </span>
                      )}
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        </div>}

        {/* Quick tab content */}
        {activeTab === 'quick' && <>
        {/* Toolbar */}
        {addTarget ? (
          <div class="qp-add-row">
            <span class="qp-add-label">{addTarget === 'command' ? t('quick_input.label_command') : t('quick_input.label_phrase')}</span>
            <input
              ref={addInputRef}
              class="qp-add-input"
              value={addValue}
              onInput={(e) => setAddValue((e.target as HTMLInputElement).value)}
              onKeyDown={handleAddKeyDown}
              placeholder={addTarget === 'command' ? '/compact' : t('quick_input.placeholder_phrase')}
            />
            <button class="qp-add-confirm" onClick={commitAdd}>＋</button>
            <button class="qp-add-cancel" onClick={() => { setAddTarget(null); setAddValue(''); }}>✕</button>
          </div>
        ) : (
          <div class="qp-toolbar">
            <button class="qp-toolbar-btn" onClick={() => setAddTarget('command')}>{t('quick_input.add_command')}</button>
            <button class="qp-toolbar-btn" onClick={() => setAddTarget('phrase')}>{t('quick_input.add_phrase')}</button>
            {activeHistory.length > 0 && (
              <button class="qp-toolbar-btn qp-toolbar-btn-danger" onClick={handleClear}>{t('quick_input.clear_history')}</button>
            )}
          </div>
        )}

        <div class="qp-list qp-quick-list">
          {!loaded && <div class="qp-empty">{t('quick_input.loading')}</div>}

          {/* Commands */}
          {loaded && renderQuickEntriesSection({
            kind: 'command',
            title: t('quick_input.commands'),
            myTitle: t('quick_input.my_commands'),
            builtinTitle: t('quick_input.builtin_commands'),
            builtinItems: defaultCmds,
            customItems: data.commands,
            managing: manageCommands,
            builtinCollapsed: builtinCommandsCollapsed,
            onRemoveItem: onRemoveCommand,
          })}

          {/* Phrases */}
          {loaded && renderQuickEntriesSection({
            kind: 'phrase',
            title: t('quick_input.phrases'),
            myTitle: t('quick_input.my_phrases'),
            builtinTitle: t('quick_input.builtin_phrases'),
            builtinItems: getLocalizedBuiltinQuickPhrases(t),
            customItems: data.phrases,
            managing: managePhrases,
            builtinCollapsed: builtinPhrasesCollapsed,
            onRemoveItem: onRemovePhrase,
          })}

          {/* History — scope toggle + search + rows with last-sent timestamp */}
          {loaded && (
            <section class="qp-section qp-section-history" data-qp-section="history">
              <div class="qp-section-header qp-history-header">
                <div class="qp-section-title-wrap">
                  <h3 class="qp-section-title">{t('quick_input.history')}</h3>
                  <span class="qp-section-count">
                    {normalizedHistoryQuery
                      ? `${filteredHistory.length}/${activeHistory.length}`
                      : historyScope === 'session'
                        ? `${activeHistory.length}/${SESSION_HISTORY_MAX}`
                        : `${activeHistory.length}`}
                  </span>
                </div>
                <div class="qp-scope-toggle">
                  <button
                    class={`qp-scope-btn${historyScope === 'session' ? ' active' : ''}`}
                    onClick={() => setHistoryScope('session')}
                  >{t('quick_input.this_session')}</button>
                  <button
                    class={`qp-scope-btn${historyScope === 'global' ? ' active' : ''}`}
                    onClick={() => setHistoryScope('global')}
                  >{t('quick_input.all')}</button>
                </div>
              </div>
              {activeHistory.length > 0 && (
                <div class="qp-history-search-row">
                  <input
                    class="qp-add-input qp-history-search-input"
                    value={historySearch}
                    onInput={(e) => setHistorySearch((e.target as HTMLInputElement).value)}
                    placeholder={t('quick_input.search_history_placeholder')}
                  />
                  {historySearch && (
                    <button
                      type="button"
                      class="qp-add-cancel qp-search-clear"
                      onClick={() => setHistorySearch('')}
                    >✕</button>
                  )}
                </div>
              )}
              {historySlice.length > 0 ? historySlice.map((text, i) => {
                const rawTs = getHistoryTimestamp(data, text, historyScope, sessionName);
                const formattedTs = formatHistoryTimestamp(rawTs);
                return (
                  <div
                    key={`${safeHistoryPage * HISTORY_PAGE_SIZE + i}:${text}`}
                    class="qp-item qp-item-history"
                    onClick={() => handleSelect(text)}
                    title={text.length > 80 ? text : undefined}
                  >
                    <span class="qp-item-text">{formatPreviewText(text, 80)}</span>
                    <span class="qp-item-meta">
                      {formattedTs && (
                        <time
                          class="qp-item-time"
                          dateTime={new Date(rawTs!).toISOString()}
                          title={formattedTs.full}
                        >
                          {formattedTs.short}
                        </time>
                      )}
                      <button
                        type="button"
                        class="qp-item-del"
                        onClick={(e) => { e.stopPropagation(); handleRemoveItem(text); }}
                      >✕</button>
                    </span>
                  </div>
                );
              }) : (
                <div class="qp-history-empty">
                  {normalizedHistoryQuery
                    ? t('quick_input.no_history_matches')
                    : historyScope === 'session'
                      ? t('quick_input.no_history_session')
                      : t('quick_input.no_history')}
                </div>
              )}
            </section>
          )}
        </div>

        {/* Pagination */}
        {loaded && totalHistoryPages > 1 && (
          <div class="qp-pagination">
            <button class="qp-page-btn" disabled={safeHistoryPage === 0} onClick={() => setHistoryPage((p) => Math.max(0, p - 1))}>{t('quick_input.newer')}</button>
            <span class="qp-page-info">{safeHistoryPage + 1} / {totalHistoryPages}</span>
            <button class="qp-page-btn" disabled={safeHistoryPage >= totalHistoryPages - 1} onClick={() => setHistoryPage((p) => Math.min(totalHistoryPages - 1, p + 1))}>{t('quick_input.older')}</button>
          </div>
        )}
        </>}
      </div>
    </>
  );

  if (typeof document === 'undefined') return panel;
  return createPortal(panel, portalContainer ?? document.body);
}
