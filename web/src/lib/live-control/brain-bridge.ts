/**
 * Standalone Live Control <-> Brain asynchronous task bridge.
 *
 * Reuses existing frontend WS session commands (`session.send`, urgent
 * `session.cancel` for transport sessions, `session.input` interrupt key for
 * process sessions, `subsession.stop` for sub-sessions) and live event streams
 * without adding any new server routes or placing business logic in `App()`.
 *
 * Isolation invariants:
 * - Tracks a strict per-live-session whitelist keyed by composite scope
 *   `(accountScope, serverId, externalRelayOrigin, accountUserId, sessionName)`.
 * - Active in-flight tasks are indexed separately from finished tasks so
 *   terminal tasks remain read-only queryable, cannot be overwritten, and never
 *   cause `stop_task` to hit subsequent work on the same session.
 * - Keeps queued terminal spoken reports across rolling reconnect handshakes
 *   until `isProviderReady() && !isSpeaking() && !isPlaybackActive()`, and
 *   dequeues strictly after confirmed write.
 * - Clears whitelist and queue immediately on disconnect, exhausted retries,
 *   or account switch.
 */
import { isTransportSessionAgentType } from '@shared/agent-types.js';
import {
  buildVoiceCallSummaryPayload,
  type LiveControlVoiceSummaryMediaMode,
  type LiveControlVoiceSummaryPayload,
} from '@shared/live-control-voice-summary.js';
import type { TimelineEvent } from '../../ws-client.js';
import { registerAggregateWsReconnectListener } from '../../aggregate-ws-pool.js';
import { liveControlFleetRegistry, type LiveControlTranscriptEntry } from './fleet-registry.js';
import {
  buildChatHistorySeedSummary,
  buildVoiceDiscussionContext,
  CHAT_HISTORY_INITIAL_MAX_CHARS,
  CHAT_HISTORY_ROLLING_MAX_CHARS,
  dedupeTimelineEvents,
  extractCleanChatTurns,
  fitHistoryTurnsToBudget,
  getScopedTimelineEventsForChat,
} from './chat-history-bridge.js';

export const BRAIN_SUMMARY_MAX_CHARS = 150;
export const BRAIN_TERMINAL_NO_REDISPATCH_SUFFIX = 'Report this once to the user; do not re-dispatch.';
export const BRAIN_RECENT_COMPLETION_COOLDOWN_MS = 15_000;
const SPOKEN_RETRY_INTERVAL_MS = 250;

/** Determine whether a session should be cancelled via transport RPC or terminal interrupt key. */
export function resolveBrainStopStrategy(target?: BrainStopTarget | null): {
  kind: 'transport' | 'process';
  interruptKey: '\x03' | '\x1b';
} {
  const agentType = (target?.agentType ?? '').trim().toLowerCase();
  const isTransport = target?.runtimeType === 'transport' || isTransportSessionAgentType(agentType);
  if (isTransport) {
    return { kind: 'transport', interruptKey: '\x1b' };
  }
  const interruptKey = (agentType === 'codex' || agentType === 'shell' || agentType === 'script')
    ? '\x03'
    : '\x1b';
  return { kind: 'process', interruptKey };
}

export interface BrainWsRoutingSnapshot {
  serverId: string;
  externalRelayOrigin: string | null;
  /** Raw WS pool account override: `null` for primary owned servers and external relays. */
  accountUserId: string | null;
  shareTarget?: unknown;
  isShare?: boolean;
}

export interface BrainTargetScope {
  accountScope: string;
  serverId: string;
  externalRelayOrigin: string | null;
  accountUserId: string | null;
  shareTargetKey?: string | null;
  routing?: BrainWsRoutingSnapshot;
}

export interface BrainSessionDescriptor {
  name: string;
  project?: string;
  state?: string;
  isSub?: boolean;
  label?: string;
  runtimeType?: 'process' | 'transport' | null;
  agentType?: string | null;
}

export interface BrainStopTarget {
  sessionName: string;
  isSub: boolean;
  project: string;
  runtimeType?: 'process' | 'transport' | null;
  agentType?: string | null;
}

export type BrainStopResult = boolean | { ok: boolean; error?: string };

export interface BrainHostAdapter {
  getCurrentScope?: () => BrainTargetScope | null;
  getCurrentServerId?: () => string | null;
  getSessions: (scope?: BrainTargetScope) => BrainSessionDescriptor[];
  getActiveSessionName: () => string | null;
  sendMessage: (sessionName: string, text: string, scope?: BrainTargetScope) => boolean;
  stopSession: (
    sessionName: string,
    isSub: boolean,
    scope?: BrainTargetScope,
    target?: BrainStopTarget,
  ) => BrainStopResult;
  isReadOnlyShare?: (scope?: BrainTargetScope) => boolean;
  canWriteVoiceSummary?: (scope?: BrainTargetScope) => boolean;
  sendVoiceSummary?: (
    sessionName: string,
    payload: LiveControlVoiceSummaryPayload,
    scope?: BrainTargetScope,
  ) => boolean;
  fetchOlderTimelineEvents?: (
    sessionName: string,
    opts?: { beforeTs?: number; limit?: number },
    scope?: BrainTargetScope,
  ) => Promise<TimelineEvent[]>;
}

export interface PinnedChatSessionState {
  sessionName: string;
  label: string;
  project?: string;
  scope: BrainTargetScope;
  canWriteVoiceSummary: boolean;
}

interface PendingVoiceSummaryEntry {
  callId: string;
  accountScope: string;
  sessionName: string;
  scope: BrainTargetScope;
  payload: LiveControlVoiceSummaryPayload;
}

const MAX_PENDING_VOICE_SUMMARIES = 16;

export interface LiveBrainBinding {
  sessionEpoch: number;
  isProviderReady?: () => boolean;
  isSpeaking: () => boolean;
  isPlaybackActive: () => boolean;
  injectSpokenEvent: (text: string) => Promise<boolean | void>;
}

export interface TrackedBrainTask {
  taskRef: string;
  sessionName: string;
  project: string;
  isSub: boolean;
  runtimeType: 'process' | 'transport' | null;
  agentType: string | null;
  scope: BrainTargetScope;
  serverId: string | null;
  instructionPreview: string;
  normalizedInstruction: string;
  status: 'dispatched' | 'running' | 'completed' | 'error' | 'stopped';
  lastSummary: string;
  dispatchedAt: number;
  updatedAt: number;
  sessionEpoch: number;
  announcedTerminalStatus: string | null;
}

export interface BrainSessionEventInput {
  type: 'running' | 'text' | 'idle' | 'error';
  sessionName: string;
  serverId?: string | null;
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  accountScope?: string | null;
  shareTargetKey?: string | null;
  project?: string;
  text?: string;
  error?: string;
}

export interface BrainEventScope {
  serverId?: string | null;
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  accountScope?: string | null;
  shareTargetKey?: string | null;
}

function normalizeShareKey(raw: string | null | undefined): string {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : 'owned';
}

function cloneRouting(routing?: BrainWsRoutingSnapshot): BrainWsRoutingSnapshot | undefined {
  if (!routing) return undefined;
  return {
    serverId: routing.serverId.trim(),
    externalRelayOrigin: routing.externalRelayOrigin?.trim() || null,
    accountUserId: routing.accountUserId === undefined ? null : (routing.accountUserId?.trim() || null),
    ...(routing.shareTarget !== undefined ? { shareTarget: routing.shareTarget } : {}),
    ...(routing.isShare !== undefined ? { isShare: routing.isShare } : {}),
  };
}

export function isSameBoundChatIdentity(
  a: { sessionName?: string | null; serverId?: string | null; externalRelayOrigin?: string | null; accountUserId?: string | null; shareTargetKey?: string | null } | null | undefined,
  b: { sessionName?: string | null; serverId?: string | null; externalRelayOrigin?: string | null; accountUserId?: string | null; shareTargetKey?: string | null } | null | undefined,
): boolean {
  if (!a || !b) return false;
  if ((a.sessionName?.trim() || '') !== (b.sessionName?.trim() || '')) return false;
  if ((a.serverId?.trim() || '') !== (b.serverId?.trim() || '')) return false;
  if ((a.externalRelayOrigin?.trim() || '') !== (b.externalRelayOrigin?.trim() || '')) return false;
  if (a.accountUserId && b.accountUserId && a.accountUserId.trim() !== b.accountUserId.trim()) return false;
  if (normalizeShareKey(a.shareTargetKey) !== normalizeShareKey(b.shareTargetKey)) return false;
  return true;
}

function normalizeScope(raw: Partial<BrainTargetScope> & { serverId: string }): BrainTargetScope {
  const routing = cloneRouting(raw.routing);
  return {
    accountScope: raw.accountScope?.trim() || 'default',
    serverId: raw.serverId.trim(),
    externalRelayOrigin: raw.externalRelayOrigin?.trim() || null,
    accountUserId: raw.accountUserId?.trim() || null,
    ...(raw.shareTargetKey !== undefined ? { shareTargetKey: normalizeShareKey(raw.shareTargetKey) } : {}),
    ...(routing ? { routing } : {}),
  };
}

function scopeSessionKey(scope: BrainTargetScope, sessionName: string): string {
  return [
    scope.accountScope,
    scope.serverId,
    scope.externalRelayOrigin ?? '',
    scope.accountUserId ?? '',
    normalizeShareKey(scope.shareTargetKey),
    sessionName,
  ].join('\0');
}

function normalizeInstruction(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

function recentTerminalKey(
  scope: BrainTargetScope,
  sessionName: string,
  normalizedInstruction: string,
): string {
  return `${scopeSessionKey(scope, sessionName)}\0${normalizedInstruction}`;
}

interface RecentTerminalRecord {
  taskRef: string;
  sessionName: string;
  status: 'completed' | 'error';
  lastSummary: string;
  finishedAt: number;
}

function isTerminalStatus(status: TrackedBrainTask['status']): boolean {
  return status === 'completed' || status === 'error' || status === 'stopped';
}

function scopesMatch(task: TrackedBrainTask, eventScope: BrainEventScope): boolean {
  if (eventScope.accountScope && task.scope.accountScope !== eventScope.accountScope.trim()) {
    return false;
  }
  if (eventScope.serverId !== undefined && eventScope.serverId !== null && eventScope.serverId.trim()) {
    if (task.scope.serverId !== eventScope.serverId.trim()) return false;
  }
  if (eventScope.externalRelayOrigin !== undefined) {
    const incomingRelay = eventScope.externalRelayOrigin?.trim() || null;
    if (task.scope.externalRelayOrigin !== incomingRelay) return false;
  }
  if (eventScope.accountUserId !== undefined) {
    const incomingAcct = eventScope.accountUserId?.trim() || null;
    if (task.scope.accountUserId !== incomingAcct) return false;
  }
  if (eventScope.shareTargetKey !== undefined) {
    if (normalizeShareKey(task.scope.shareTargetKey) !== normalizeShareKey(eventScope.shareTargetKey)) {
      return false;
    }
  }
  return true;
}

export interface BrainAvailableSessionSummary {
  name: string;
  label: string | null;
  project: string | null;
}

type ResolveTargetResult =
  | {
      ok: true;
      name: string;
      project: string;
      isSub: boolean;
      runtimeType: 'process' | 'transport' | null;
      agentType: string | null;
    }
  | {
      ok: false;
      error: string;
      activeSession?: string | null;
      availableSessions?: BrainAvailableSessionSummary[];
      ambiguous?: boolean;
    };

const MAX_AVAILABLE_SESSION_DIAGNOSTICS = 12;

const GENERIC_PLACEHOLDER_TERMS = new Set([
  'session',
  'terminal',
  'assistant',
  'default',
  'current',
  'active',
  'main',
  'brain',
  'agent',
  'chat',
  'console',
  'shell',
  'bot',
  'ai',
  'project',
]);

function normalizeAliasTokens(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[-_./:\s]+/g, ' ')
    .trim();
}

function isGenericPlaceholderQuery(rawLower: string): boolean {
  const collapsed = normalizeAliasTokens(rawLower);
  if (!collapsed) return true;
  const tokens = collapsed.split(' ');
  return tokens.length > 0 && tokens.every((tok) => GENERIC_PLACEHOLDER_TERMS.has(tok));
}

function escapeRegexLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWordBoundary(haystack: string, needle: string): boolean {
  if (needle.length < 2) return false;
  const escaped = escapeRegexLiteral(needle);
  return new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`, 'i').test(haystack);
}

function sessionMatchFields(session: BrainSessionDescriptor): string[] {
  const fields: string[] = [];
  for (const raw of [session.name, session.project, session.label]) {
    const normalized = raw?.trim().toLowerCase();
    if (normalized) fields.push(normalized);
  }
  return fields;
}

function buildNotFoundDiagnostics(
  sessions: BrainSessionDescriptor[],
  activeSessionName: string,
  ambiguous = false,
): {
  ok: false;
  error: 'target_session_not_found';
  activeSession: string | null;
  availableSessions: BrainAvailableSessionSummary[];
  ambiguous?: true;
} {
  return {
    ok: false,
    error: 'target_session_not_found',
    activeSession: activeSessionName || null,
    availableSessions: sessions.slice(0, MAX_AVAILABLE_SESSION_DIAGNOSTICS).map((s) => ({
      name: s.name,
      label: s.label ?? null,
      project: s.project ?? null,
    })),
    ...(ambiguous ? { ambiguous: true } : {}),
  };
}

function pickSingleSessionMatch(
  matches: BrainSessionDescriptor[],
  activeSessionName: string,
): { status: 'matched'; session: BrainSessionDescriptor } | { status: 'ambiguous' } | { status: 'none' } {
  if (matches.length === 0) return { status: 'none' };
  if (matches.length === 1) return { status: 'matched', session: matches[0]! };
  if (activeSessionName) {
    const activeMatch = matches.find((s) => s.name === activeSessionName);
    if (activeMatch) return { status: 'matched', session: activeMatch };
  }
  return { status: 'ambiguous' };
}

function toResolvedTarget(session: BrainSessionDescriptor, fallbackProject = ''): ResolveTargetResult {
  return {
    ok: true,
    name: session.name,
    project: session.project ?? fallbackProject,
    isSub: session.isSub ?? session.name.startsWith('deck_sub_'),
    runtimeType: session.runtimeType ?? null,
    agentType: session.agentType ?? null,
  };
}

function matchByAlias(
  candidates: BrainSessionDescriptor[],
  queryLower: string,
  activeSessionName: string,
): { status: 'matched'; session: BrainSessionDescriptor } | { status: 'ambiguous' } | { status: 'none' } {
  // 2a: Case-insensitive exact match on name, project, or label.
  const exactCi = candidates.filter((s) => sessionMatchFields(s).some((f) => f === queryLower));
  const exactPick = pickSingleSessionMatch(exactCi, activeSessionName);
  if (exactPick.status !== 'none') return exactPick;

  // 2b: Case-insensitive substring or word-boundary match (handles "Project Welcome" -> deck_welcome_brain).
  // Block generic placeholder queries ("terminal-session", "assistant", "default", "session", etc.)
  // and never reverse-match generic field values (e.g. label="Brain").
  if (queryLower.length < 2 || isGenericPlaceholderQuery(queryLower)) return { status: 'none' };
  const fuzzy = candidates.filter((s) => sessionMatchFields(s).some(
    (f) => f.includes(queryLower) || (!isGenericPlaceholderQuery(f) && containsWordBoundary(queryLower, f)),
  ));
  return pickSingleSessionMatch(fuzzy, activeSessionName);
}

/** Collapse whitespace and truncate strictly to `maxChars` Unicode code points. */
export function truncateBrainSummary(raw: string, maxChars = BRAIN_SUMMARY_MAX_CHARS): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const limit = Math.max(1, maxChars);
  const chars = Array.from(normalized);
  if (chars.length <= limit) return normalized;
  if (limit === 1) return '…';
  return `${chars.slice(0, limit - 1).join('')}…`;
}

/**
 * Format a terminal Brain spoken report within `BRAIN_SUMMARY_MAX_CHARS` while
 * preserving the trailing anti-redispatch instruction completely unclipped.
 */
export function formatTerminalSpokenReport(
  sessionName: string,
  outcome: 'done' | 'failed',
  summary: string,
): string {
  const suffix = BRAIN_TERMINAL_NO_REDISPATCH_SUFFIX;
  const cleanSession = sessionName.replace(/\s+/g, ' ').trim();
  const cleanSummary = summary.replace(/\s+/g, ' ').trim()
    || (outcome === 'failed' ? 'Task failed' : 'Task completed');
  const build = (name: string, body: string) => `Task update (${name}, ${outcome}): ${body} ${suffix}`;

  const full = build(cleanSession, cleanSummary);
  if (Array.from(full).length <= BRAIN_SUMMARY_MAX_CHARS) return full;

  // Budget the summary first so the full session name and suffix stay intact.
  const fixedForSession = Array.from(build(cleanSession, '')).length;
  const summaryBudget = BRAIN_SUMMARY_MAX_CHARS - fixedForSession;
  if (summaryBudget >= 4) {
    return build(cleanSession, truncateBrainSummary(cleanSummary, summaryBudget));
  }

  // Extreme session name: clip it so prefix, minimal summary marker, and suffix fit.
  const fallbackBody = summaryBudget >= 1 ? truncateBrainSummary(cleanSummary, summaryBudget) : '…';
  const minWithEmptySession = Array.from(build('', fallbackBody)).length;
  const sessionBudget = BRAIN_SUMMARY_MAX_CHARS - minWithEmptySession;
  if (sessionBudget >= 1) {
    return build(truncateBrainSummary(cleanSession, sessionBudget), fallbackBody);
  }
  return truncateBrainSummary(suffix, BRAIN_SUMMARY_MAX_CHARS);
}

export class LiveControlBrainBridge {
  private host: BrainHostAdapter | null = null;
  private binding: LiveBrainBinding | null = null;
  private bridgeEpoch = 0;
  private taskSeq = 0;
  private readonly tasksByRef = new Map<string, TrackedBrainTask>();
  private readonly activeRefByScopeSession = new Map<string, string>();
  private readonly recentTerminalByKey = new Map<string, RecentTerminalRecord>();
  private readonly spokenQueue: string[] = [];
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private injectInFlight = false;
  private pinnedChat: PinnedChatSessionState | null = null;
  private pinnedChatRunning = false;
  private pinnedChatLastText = '';
  private chatConnectingCallEpoch: number | null = null;
  private pendingPinnedChatReports: string[] = [];
  private pendingPinnedChatLastEvent: 'running' | 'idle' | 'error' | null = null;
  private sentVoiceSummaryCallIds = new Set<string>();
  private pendingVoiceSummaries: PendingVoiceSummaryEntry[] = [];
  private pinnedChatDispatchCount = 0;

  registerHost(adapter: BrainHostAdapter | null): void {
    this.host = adapter;
  }

  private isPinnedChatTarget(sessionName: string, scope: BrainEventScope): boolean {
    if (!this.pinnedChat || sessionName !== this.pinnedChat.sessionName) return false;
    return scopesMatch({ scope: this.pinnedChat.scope } as TrackedBrainTask, scope);
  }

  private clearSessionState(opts?: { preservePinnedChatState?: boolean }): void {
    this.clearDrainTimer();
    this.spokenQueue.length = 0;
    this.tasksByRef.clear();
    this.activeRefByScopeSession.clear();
    this.recentTerminalByKey.clear();
    this.injectInFlight = false;
    if (!opts?.preservePinnedChatState) {
      this.pinnedChatRunning = false;
      this.pinnedChatLastText = '';
      this.chatConnectingCallEpoch = null;
      this.pendingPinnedChatReports = [];
      this.pendingPinnedChatLastEvent = null;
    }
    this.bridgeEpoch += 1;
  }

  /** Keep passive pinned-chat terminal listening active while the provider handshake is in flight. */
  beginChatConnectWatch(callEpoch: number): void {
    this.chatConnectingCallEpoch = this.pinnedChat ? callEpoch : null;
    this.pendingPinnedChatReports = [];
    this.pendingPinnedChatLastEvent = null;
  }

  cancelChatConnectWatch(callEpoch?: number): void {
    if (callEpoch !== undefined && this.chatConnectingCallEpoch !== callEpoch) return;
    this.chatConnectingCallEpoch = null;
    this.pendingPinnedChatReports = [];
    this.pendingPinnedChatLastEvent = null;
  }

  pinChatSession(sessionName: string, label?: string, explicitScope?: BrainTargetScope | null): PinnedChatSessionState | null {
    const cleanName = sessionName.trim();
    if (!cleanName) return null;
    const scope = explicitScope ? normalizeScope(explicitScope) : this.readCurrentScope();
    if (!scope) return null;
    const hostSession = this.host?.getSessions(scope).find((s) => s.name === cleanName);
    const resolvedLabel = label?.trim() || hostSession?.label?.trim() || cleanName;
    const busy = hostSession?.state === 'running' || hostSession?.state === 'streaming';
    const canWrite = this.host?.canWriteVoiceSummary
      ? Boolean(this.host.canWriteVoiceSummary(scope))
      : !this.host?.isReadOnlyShare?.(scope);
    this.pinnedChat = {
      sessionName: cleanName,
      label: resolvedLabel,
      project: hostSession?.project,
      scope: {
        ...scope,
        ...(scope.routing ? { routing: cloneRouting(scope.routing) } : {}),
      },
      canWriteVoiceSummary: canWrite,
    };
    this.pinnedChatRunning = busy;
    this.pinnedChatLastText = '';
    this.pendingPinnedChatReports = [];
    this.pendingPinnedChatLastEvent = null;
    this.pinnedChatDispatchCount = 0;
    liveControlFleetRegistry.patchState({
      boundChatSession: {
        sessionName: cleanName,
        label: resolvedLabel,
        project: hostSession?.project,
        serverId: scope.serverId,
        externalRelayOrigin: scope.externalRelayOrigin,
        accountUserId: scope.accountUserId,
        shareTargetKey: scope.shareTargetKey,
      },
      chatBoundSessionBusy: busy,
    });
    return this.pinnedChat;
  }

  getPinnedChatSession(): PinnedChatSessionState | null {
    return this.pinnedChat;
  }

  getPinnedChatDispatchCount(): number {
    return this.pinnedChatDispatchCount;
  }

  clearPinnedChatSession(): void {
    this.pinnedChat = null;
    this.pinnedChatRunning = false;
    this.pinnedChatLastText = '';
    this.chatConnectingCallEpoch = null;
    this.pendingPinnedChatReports = [];
    this.pendingPinnedChatLastEvent = null;
    this.pinnedChatDispatchCount = 0;
    liveControlFleetRegistry.patchState({
      boundChatSession: null,
      chatBoundSessionBusy: false,
    });
  }

  clearPendingVoiceSummariesForAccountReset(): void {
    this.pendingVoiceSummaries = [];
    this.sentVoiceSummaryCallIds.clear();
    this.chatConnectingCallEpoch = null;
    this.pendingPinnedChatReports = [];
    this.pendingPinnedChatLastEvent = null;
  }

  getPendingVoiceSummaryCount(): number {
    return this.pendingVoiceSummaries.length;
  }

  getCurrentScope(): BrainTargetScope | null {
    return this.readCurrentScope();
  }

  isCurrentScopeReadOnlyShare(scope?: BrainTargetScope | null): boolean {
    if (!this.host?.isReadOnlyShare) return false;
    return Boolean(this.host.isReadOnlyShare(scope ?? this.readCurrentScope() ?? undefined));
  }

  canWriteVoiceSummaryForScope(scope?: BrainTargetScope | null): boolean {
    if (this.host?.canWriteVoiceSummary) {
      return Boolean(this.host.canWriteVoiceSummary(scope ?? this.readCurrentScope() ?? undefined));
    }
    return !this.isCurrentScopeReadOnlyShare(scope);
  }

  buildInitialChatHistorySeed(sessionName?: string, label?: string): string {
    const pinned = this.pinnedChat;
    const targetName = sessionName?.trim() || pinned?.sessionName || '';
    const scope = pinned?.scope ?? this.readCurrentScope();
    if (!targetName || !scope) return '';
    const events = getScopedTimelineEventsForChat(scope, targetName);
    return buildChatHistorySeedSummary(events, label?.trim() || pinned?.label || targetName);
  }

  async getSessionHistory(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const pinned = this.pinnedChat;
    const scope = pinned?.scope ?? this.readCurrentScope();
    const sessionName = pinned?.sessionName || this.host?.getActiveSessionName()?.trim() || '';
    if (!scope || !sessionName) {
      return { ok: false, error: 'bound_session_unavailable' };
    }
    const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 8;
    const limit = Math.max(1, Math.min(20, rawLimit));
    const beforeTs = typeof args.before_ts === 'number' && Number.isFinite(args.before_ts)
      ? args.before_ts
      : undefined;

    let events = getScopedTimelineEventsForChat(scope, sessionName);
    let turns = extractCleanChatTurns(dedupeTimelineEvents(events), { limit, beforeTs });
    if (turns.length < limit && this.host?.fetchOlderTimelineEvents) {
      try {
        const older = await this.host.fetchOlderTimelineEvents(sessionName, { beforeTs, limit: limit * 3 }, scope);
        if (Array.isArray(older) && older.length > 0) {
          events = dedupeTimelineEvents([...older, ...events]);
          turns = extractCleanChatTurns(events, { limit, beforeTs });
        }
      } catch {
        // Return whatever clean turns are already cached.
      }
    }
    const fitted = fitHistoryTurnsToBudget(turns, CHAT_HISTORY_INITIAL_MAX_CHARS);
    return {
      ok: true,
      sessionName,
      turns: fitted,
      count: fitted.length,
    };
  }

  flushPendingVoiceSummaries(): number {
    if (!this.host?.sendVoiceSummary || this.pendingVoiceSummaries.length === 0) return 0;
    const currentAccount = this.readCurrentScope()?.accountScope ?? liveControlFleetRegistry.getAccountScope();
    let flushed = 0;
    const remaining: PendingVoiceSummaryEntry[] = [];
    for (const item of this.pendingVoiceSummaries) {
      if (item.accountScope !== currentAccount) continue;
      if (this.sentVoiceSummaryCallIds.has(item.callId)) continue;
      const sent = this.host.sendVoiceSummary(item.sessionName, item.payload, item.scope);
      if (sent) {
        this.rememberSentCallId(item.callId);
        flushed += 1;
      } else {
        remaining.push(item);
      }
    }
    this.pendingVoiceSummaries = remaining;
    return flushed;
  }

  private rememberSentCallId(callId: string): void {
    this.sentVoiceSummaryCallIds.add(callId);
    while (this.sentVoiceSummaryCallIds.size > 128) {
      const oldest = this.sentVoiceSummaryCallIds.values().next().value;
      if (oldest === undefined) break;
      this.sentVoiceSummaryCallIds.delete(oldest);
    }
  }

  sendVoiceSummaryOnHangup(meta: {
    callId: string | null;
    startedAt: number;
    endedAt?: number;
    dispatchCount: number;
    usedMediaModes: readonly LiveControlVoiceSummaryMediaMode[];
    provider?: string | null;
    model?: string | null;
    transcript: readonly LiveControlTranscriptEntry[];
  }): boolean {
    if (!this.pinnedChat || !this.host?.sendVoiceSummary) return false;
    if (!meta.callId || this.sentVoiceSummaryCallIds.has(meta.callId)) return false;
    if (!this.pinnedChat.canWriteVoiceSummary) return false;
    const payload = buildVoiceCallSummaryPayload({
      callId: meta.callId,
      startedAt: meta.startedAt,
      endedAt: meta.endedAt,
      dispatchCount: meta.dispatchCount,
      usedMediaModes: meta.usedMediaModes,
      provider: meta.provider,
      model: meta.model,
      turns: meta.transcript,
    });
    if (!payload) return false;
    const sent = this.host.sendVoiceSummary(this.pinnedChat.sessionName, payload, this.pinnedChat.scope);
    if (sent) {
      this.rememberSentCallId(meta.callId);
      return true;
    }
    // Retain bounded account-scoped pending summary for retry once the bound WS reconnects.
    if (!this.pendingVoiceSummaries.some((p) => p.callId === meta.callId)) {
      this.pendingVoiceSummaries.push({
        callId: meta.callId,
        accountScope: this.pinnedChat.scope.accountScope,
        sessionName: this.pinnedChat.sessionName,
        scope: {
          ...this.pinnedChat.scope,
          ...(this.pinnedChat.scope.routing ? { routing: cloneRouting(this.pinnedChat.scope.routing) } : {}),
        },
        payload,
      });
      while (this.pendingVoiceSummaries.length > MAX_PENDING_VOICE_SUMMARIES) {
        this.pendingVoiceSummaries.shift();
      }
    }
    return false;
  }

  /** Clear all tracked tasks, spoken queues, and completion cooldowns while keeping host/binding. */
  reset(): void {
    this.clearSessionState();
  }

  bindLiveSession(binding: LiveBrainBinding, opts?: { preservePinnedChatState?: boolean }): void {
    const preservedReports = opts?.preservePinnedChatState ? [...this.pendingPinnedChatReports] : [];
    const preservedLastEvent = opts?.preservePinnedChatState ? this.pendingPinnedChatLastEvent : null;
    const wasRunningBeforeBind = opts?.preservePinnedChatState ? this.pinnedChatRunning : false;
    const lastTextBeforeBind = opts?.preservePinnedChatState ? this.pinnedChatLastText : '';
    this.clearSessionState({ preservePinnedChatState: opts?.preservePinnedChatState });
    this.chatConnectingCallEpoch = null;
    this.pendingPinnedChatReports = [];
    this.pendingPinnedChatLastEvent = null;
    this.binding = binding;
    if (opts?.preservePinnedChatState && this.pinnedChat) {
      if (preservedLastEvent === 'running') {
        this.pinnedChatRunning = true;
      } else if (preservedLastEvent === 'idle' || preservedLastEvent === 'error') {
        this.pinnedChatRunning = false;
      } else {
        const curScope = this.readCurrentScope();
        const sameScope = Boolean(curScope && this.isPinnedChatTarget(this.pinnedChat.sessionName, curScope));
        const hostSession = sameScope
          ? this.host?.getSessions(this.pinnedChat.scope).find((s) => s.name === this.pinnedChat!.sessionName)
          : undefined;
        if (hostSession?.state === 'running' || hostSession?.state === 'streaming') {
          this.pinnedChatRunning = true;
        } else if (hostSession && (hostSession.state === 'idle' || hostSession.state === 'error' || hostSession.state === 'stopped')) {
          this.pinnedChatRunning = false;
          if (wasRunningBeforeBind) {
            const outcome = hostSession.state === 'error' ? 'failed' : 'done';
            const fallback = outcome === 'failed' ? 'Task failed' : 'Task completed';
            const summary = truncateBrainSummary(lastTextBeforeBind || fallback, BRAIN_SUMMARY_MAX_CHARS);
            this.pinnedChatLastText = '';
            this.enqueueSpokenReport(formatTerminalSpokenReport(this.pinnedChat.sessionName, outcome, summary));
          }
        } else {
          this.pinnedChatRunning = wasRunningBeforeBind;
        }
      }
      liveControlFleetRegistry.patchState({ chatBoundSessionBusy: this.pinnedChatRunning });
      for (const report of preservedReports) {
        this.enqueueSpokenReport(report);
      }
    }
    this.flushPendingVoiceSummaries();
  }

  unbindLiveSession(opts?: { preservePinnedChatState?: boolean }): void {
    this.clearSessionState({ preservePinnedChatState: opts?.preservePinnedChatState });
    this.binding = null;
  }

  hasTrackedSessions(): boolean {
    if (this.binding !== null && (this.activeRefByScopeSession.size > 0 || this.pinnedChat !== null)) {
      return true;
    }
    return this.chatConnectingCallEpoch !== null && this.pinnedChat !== null;
  }

  listTrackedTasks(): TrackedBrainTask[] {
    return [...this.tasksByRef.values()];
  }

  private clearDrainTimer(): void {
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
  }

  private readCurrentScope(): BrainTargetScope | null {
    if (!this.host) return null;
    const explicit = this.host.getCurrentScope?.();
    if (explicit && explicit.serverId.trim()) {
      return normalizeScope(explicit);
    }
    const serverId = this.host.getCurrentServerId?.()?.trim() || '';
    if (!serverId) return null;
    return normalizeScope({ serverId });
  }

  private resolveExplicitSession(
    sessions: BrainSessionDescriptor[],
    activeSessionName: string,
    explicitSession: string,
    explicitProjectLower: string,
  ): ResolveTargetResult {
    // 1. Exact canonical session name match.
    const exact = sessions.find((s) => s.name === explicitSession);
    if (exact) {
      if (
        explicitProjectLower
        && exact.project
        && exact.project.trim().toLowerCase() !== explicitProjectLower
      ) {
        return { ok: false, error: 'target_project_mismatch' };
      }
      return toResolvedTarget(exact, explicitProjectLower ? explicitProjectLower : '');
    }

    const queryLower = explicitSession.trim().toLowerCase().replace(/\s+/g, ' ');
    const candidates = explicitProjectLower
      ? sessions.filter((s) => (s.project ?? '').trim().toLowerCase() === explicitProjectLower)
      : sessions;

    if (candidates.length > 0) {
      const picked = matchByAlias(candidates, queryLower, activeSessionName);
      if (picked.status === 'matched') {
        return toResolvedTarget(picked.session, explicitProjectLower ? explicitProjectLower : '');
      }
      if (picked.status === 'ambiguous') {
        return buildNotFoundDiagnostics(sessions, activeSessionName, true);
      }
    }

    // If a project filter prevented matching a session that exists elsewhere, report project mismatch.
    if (explicitProjectLower) {
      const unfiltered = matchByAlias(sessions, queryLower, activeSessionName);
      if (unfiltered.status !== 'none') {
        return { ok: false, error: 'target_project_mismatch' };
      }
    }

    // Never fall back to accepting an unknown raw string into the whitelist.
    return buildNotFoundDiagnostics(sessions, activeSessionName);
  }

  private resolveTargetSession(
    scope: BrainTargetScope,
    args: Record<string, unknown>,
  ): ResolveTargetResult {
    if (!this.host) return { ok: false, error: 'brain_host_unavailable' };
    const sessions = this.host.getSessions(scope);
    const active = this.host.getActiveSessionName()?.trim() ?? '';
    const explicitSession = typeof args.session_name === 'string' ? args.session_name.trim() : '';
    const explicitProject = typeof args.project === 'string' ? args.project.trim() : '';
    const explicitProjectLower = explicitProject.toLowerCase();

    if (explicitSession) {
      const resolved = this.resolveExplicitSession(sessions, active, explicitSession, explicitProjectLower);
      if (resolved.ok && !resolved.project && explicitProject) {
        return { ...resolved, project: explicitProject };
      }
      return resolved;
    }

    if (explicitProjectLower) {
      const exactProjectMatches = sessions.filter(
        (s) => (s.project ?? '').trim().toLowerCase() === explicitProjectLower,
      );
      const exactPick = pickSingleSessionMatch(exactProjectMatches, active);
      if (exactPick.status === 'matched') {
        return toResolvedTarget(exactPick.session, explicitProject);
      }
      if (exactPick.status === 'ambiguous') {
        return buildNotFoundDiagnostics(sessions, active, true);
      }
      if (explicitProjectLower.length < 2 || isGenericPlaceholderQuery(explicitProjectLower)) {
        return buildNotFoundDiagnostics(sessions, active);
      }
      const fallbackMatches = sessions.filter(
        (s) => s.name.toLowerCase().includes(explicitProjectLower)
          || (s.label ?? '').toLowerCase().includes(explicitProjectLower),
      );
      const fallbackPick = pickSingleSessionMatch(fallbackMatches, active);
      if (fallbackPick.status === 'matched') {
        return toResolvedTarget(fallbackPick.session, explicitProject);
      }
      return buildNotFoundDiagnostics(sessions, active, fallbackPick.status === 'ambiguous');
    }

    const defaultSession = this.pinnedChat?.sessionName || active;
    if (!defaultSession) return buildNotFoundDiagnostics(sessions, '');
    const matched = sessions.find((s) => s.name === defaultSession);
    return {
      ok: true,
      name: defaultSession,
      project: matched?.project ?? this.pinnedChat?.project ?? '',
      isSub: matched?.isSub ?? defaultSession.startsWith('deck_sub_'),
      runtimeType: matched?.runtimeType ?? null,
      agentType: matched?.agentType ?? null,
    };
  }

  dispatchToBrain(args: Record<string, unknown>): Record<string, unknown> {
    if (!this.binding) {
      return { ok: false, error: 'live_session_inactive' };
    }
    if (!this.host) {
      return { ok: false, error: 'brain_host_unavailable' };
    }
    const instruction = typeof args.instruction === 'string' ? args.instruction.trim() : '';
    if (!instruction) {
      return { ok: false, error: 'invalid_instruction' };
    }
    const explicitSessionArg = typeof args.session_name === 'string' ? args.session_name.trim() : '';
    const explicitProjectArg = typeof args.project === 'string' ? args.project.trim() : '';
    const usePinnedScope = Boolean(this.pinnedChat && !explicitSessionArg && !explicitProjectArg);
    const currentScope = usePinnedScope ? this.pinnedChat!.scope : this.readCurrentScope();
    if (!currentScope) {
      return { ok: false, error: 'bound_ws_unavailable' };
    }
    const requestedServer = typeof args.server_id === 'string' ? args.server_id.trim() : '';
    if (requestedServer && requestedServer !== currentScope.serverId) {
      return { ok: false, error: 'server_scope_mismatch' };
    }

    const target = this.resolveTargetSession(currentScope, args);
    if (!target.ok) {
      return {
        ok: false,
        error: target.error,
        ...(target.activeSession !== undefined ? { activeSession: target.activeSession } : {}),
        ...(target.availableSessions ? { availableSessions: target.availableSessions } : {}),
        ...(target.ambiguous ? { ambiguous: true } : {}),
      };
    }

    const key = scopeSessionKey(currentScope, target.name);
    const existingActiveRef = this.activeRefByScopeSession.get(key);
    if (existingActiveRef) {
      const existing = this.tasksByRef.get(existingActiveRef);
      if (existing && !isTerminalStatus(existing.status)) {
        return {
          ok: false,
          error: 'session_task_in_flight',
          activeTaskRef: existing.taskRef,
          sessionName: existing.sessionName,
        };
      }
      this.activeRefByScopeSession.delete(key);
    }

    const normalizedInstruction = normalizeInstruction(instruction);
    const now = Date.now();
    this.pruneExpiredRecentTerminal(now);
    const cooldownKey = recentTerminalKey(currentScope, target.name, normalizedInstruction);
    const recent = this.recentTerminalByKey.get(cooldownKey);
    if (recent && now - recent.finishedAt < BRAIN_RECENT_COMPLETION_COOLDOWN_MS) {
      return {
        ok: false,
        error: 'recently_completed_duplicate',
        taskRef: recent.taskRef,
        sessionName: recent.sessionName,
        status: recent.status,
        lastSummary: recent.lastSummary,
        retryAfterMs: Math.max(1, BRAIN_RECENT_COMPLETION_COOLDOWN_MS - (now - recent.finishedAt)),
      };
    }

    let outboundInstruction = instruction;
    if (this.isPinnedChatTarget(target.name, currentScope)) {
      const voiceCtx = buildVoiceDiscussionContext(
        liveControlFleetRegistry.getState().transcript,
        instruction,
      );
      if (voiceCtx) {
        outboundInstruction = `${instruction}\n\n[Voice call context]\n${voiceCtx}`;
      }
    }

    const sent = this.host.sendMessage(target.name, outboundInstruction, currentScope);
    if (!sent) {
      return { ok: false, error: 'brain_send_failed' };
    }

    this.taskSeq += 1;
    const taskRef = `bt_${this.taskSeq}`;
    const task: TrackedBrainTask = {
      taskRef,
      sessionName: target.name,
      project: target.project,
      isSub: target.isSub,
      runtimeType: target.runtimeType,
      agentType: target.agentType,
      scope: {
        ...currentScope,
        ...(currentScope.routing ? { routing: cloneRouting(currentScope.routing) } : {}),
      },
      serverId: currentScope.serverId,
      instructionPreview: truncateBrainSummary(instruction, 80),
      normalizedInstruction,
      status: 'dispatched',
      lastSummary: '',
      dispatchedAt: now,
      updatedAt: now,
      sessionEpoch: this.binding.sessionEpoch,
      announcedTerminalStatus: null,
    };
    this.tasksByRef.set(taskRef, task);
    this.activeRefByScopeSession.set(key, taskRef);
    if (this.isPinnedChatTarget(target.name, currentScope)) {
      this.pinnedChatDispatchCount += 1;
      this.pinnedChatRunning = true;
      liveControlFleetRegistry.patchState({ chatBoundSessionBusy: true });
    }
    return {
      ok: true,
      taskRef,
      sessionName: target.name,
      serverId: currentScope.serverId,
      project: target.project,
      status: task.status,
    };
  }

  private findTaskByCanonicalSession(
    currentScope: BrainTargetScope,
    sessionName: string,
    mode: 'query' | 'stop',
  ): TrackedBrainTask | null {
    const key = scopeSessionKey(currentScope, sessionName);
    const activeRef = this.activeRefByScopeSession.get(key);
    if (activeRef) return this.tasksByRef.get(activeRef) ?? null;
    if (mode === 'query') {
      const all = [...this.tasksByRef.values()];
      for (let i = all.length - 1; i >= 0; i -= 1) {
        const item = all[i]!;
        if (item.sessionName === sessionName && scopesMatch(item, currentScope)) {
          return item;
        }
      }
    }
    return null;
  }

  private lookupTask(args: Record<string, unknown>, mode: 'query' | 'stop'): TrackedBrainTask | null {
    const currentScope = this.readCurrentScope();
    const taskRef = typeof args.task_ref === 'string' ? args.task_ref.trim() : '';
    if (taskRef) {
      const task = this.tasksByRef.get(taskRef) ?? null;
      if (!task) return null;
      if (currentScope && task.scope.accountScope !== currentScope.accountScope) return null;
      return task;
    }

    const sessionName = typeof args.session_name === 'string' ? args.session_name.trim() : '';
    if (sessionName) {
      if (!currentScope) return null;
      const direct = this.findTaskByCanonicalSession(currentScope, sessionName, mode);
      if (direct) return direct;

      // Fall back to canonical alias resolution strictly inside currentScope.
      const hostSessions = this.host?.getSessions(currentScope) ?? [];
      const seenNames = new Set(hostSessions.map((s) => s.name));
      const candidates = [...hostSessions];
      for (const item of this.tasksByRef.values()) {
        if (!scopesMatch(item, currentScope)) continue;
        if (mode === 'stop' && isTerminalStatus(item.status)) continue;
        if (seenNames.has(item.sessionName)) continue;
        seenNames.add(item.sessionName);
        candidates.push({
          name: item.sessionName,
          project: item.project,
          isSub: item.isSub,
          runtimeType: item.runtimeType,
          agentType: item.agentType,
        });
      }
      const active = this.host?.getActiveSessionName()?.trim() ?? '';
      const resolved = this.resolveExplicitSession(candidates, active, sessionName, '');
      if (!resolved.ok) return null;
      return this.findTaskByCanonicalSession(currentScope, resolved.name, mode);
    }

    const all = [...this.tasksByRef.values()];
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const item = all[i]!;
      if (currentScope && item.scope.accountScope !== currentScope.accountScope) continue;
      if (mode === 'stop' && isTerminalStatus(item.status)) continue;
      return item;
    }
    return null;
  }

  queryTaskStatus(args: Record<string, unknown>): Record<string, unknown> {
    if (!this.binding) {
      return { ok: false, error: 'live_session_inactive' };
    }
    const task = this.lookupTask(args, 'query');
    if (!task) {
      return { ok: false, error: 'task_not_tracked' };
    }
    return {
      ok: true,
      taskRef: task.taskRef,
      sessionName: task.sessionName,
      serverId: task.scope.serverId,
      project: task.project,
      status: task.status,
      summary: task.lastSummary,
      updatedAt: task.updatedAt,
    };
  }

  stopTask(args: Record<string, unknown>): Record<string, unknown> {
    if (!this.binding) {
      return { ok: false, error: 'live_session_inactive' };
    }
    if (!this.host) {
      return { ok: false, error: 'brain_host_unavailable' };
    }
    const task = this.lookupTask(args, 'stop');
    if (!task) {
      return { ok: false, error: 'task_not_tracked' };
    }
    if (isTerminalStatus(task.status)) {
      return { ok: false, error: 'task_already_finished', taskRef: task.taskRef, status: task.status };
    }
    const key = scopeSessionKey(task.scope, task.sessionName);
    if (this.activeRefByScopeSession.get(key) !== task.taskRef) {
      return { ok: false, error: 'task_already_finished', taskRef: task.taskRef, status: task.status };
    }

    const res = this.host.stopSession(task.sessionName, task.isSub, task.scope, {
      sessionName: task.sessionName,
      isSub: task.isSub,
      project: task.project,
      runtimeType: task.runtimeType,
      agentType: task.agentType,
    });
    const ok = typeof res === 'boolean' ? res : res.ok === true;
    if (!ok) {
      return {
        ok: false,
        error: typeof res === 'object' && res.error ? res.error : 'brain_stop_failed',
      };
    }

    task.status = 'stopped';
    task.updatedAt = Date.now();
    task.announcedTerminalStatus = 'stopped';
    this.activeRefByScopeSession.delete(key);
    if (this.isPinnedChatTarget(task.sessionName, task.scope)) {
      this.pinnedChatRunning = false;
      liveControlFleetRegistry.patchState({ chatBoundSessionBusy: false });
    }
    return {
      ok: true,
      taskRef: task.taskRef,
      sessionName: task.sessionName,
      serverId: task.scope.serverId,
      status: task.status,
    };
  }

  private findActiveTaskForEvent(sessionName: string, scope: BrainEventScope): { key: string; task: TrackedBrainTask } | null {
    if (!this.binding || !sessionName) return null;
    for (const [key, ref] of this.activeRefByScopeSession.entries()) {
      const task = this.tasksByRef.get(ref);
      if (!task || task.sessionName !== sessionName) continue;
      if (task.sessionEpoch !== this.binding.sessionEpoch) continue;
      if (!scopesMatch(task, scope)) continue;
      return { key, task };
    }
    return null;
  }

  ingestTimelineEvent(
    event: { type?: string; sessionId?: string; payload?: Record<string, unknown> },
    serverIdOrScope?: string | null | BrainEventScope,
  ): void {
    const sessionName = typeof event?.sessionId === 'string' ? event.sessionId : '';
    if (!sessionName || (this.activeRefByScopeSession.size === 0 && !this.pinnedChat)) return;
    const scope: BrainEventScope = typeof serverIdOrScope === 'object' && serverIdOrScope !== null
      ? serverIdOrScope
      : { serverId: serverIdOrScope ?? null };
    const type = typeof event.type === 'string' ? event.type : '';
    const payload = event.payload;
    if (type === 'session.state') {
      const state = typeof payload?.state === 'string' ? payload.state : '';
      if (state === 'running') {
        this.ingestSessionEvent({ type: 'running', sessionName, ...scope });
      } else if (state === 'idle') {
        this.ingestSessionEvent({
          type: 'idle',
          sessionName,
          ...scope,
          text: typeof payload?.text === 'string' ? payload.text : undefined,
        });
      } else if (state === 'error') {
        this.ingestSessionEvent({
          type: 'error',
          sessionName,
          ...scope,
          error: typeof payload?.error === 'string' ? payload.error : (typeof payload?.message === 'string' ? payload.message : undefined),
        });
      }
      return;
    }
    if (type === 'assistant.text') {
      const text = typeof payload?.text === 'string' ? payload.text : '';
      if (text) this.ingestSessionEvent({ type: 'text', sessionName, ...scope, text });
      return;
    }
    if (type === 'error' || type === 'session.error' || type === 'agent.error') {
      const error = typeof payload?.error === 'string'
        ? payload.error
        : (typeof payload?.message === 'string' ? payload.message : (typeof payload?.text === 'string' ? payload.text : 'Task failed'));
      this.ingestSessionEvent({ type: 'error', sessionName, ...scope, error });
    }
  }

  ingestSessionEvent(event: BrainSessionEventInput): void {
    this.flushPendingVoiceSummaries();
    const matched = this.findActiveTaskForEvent(event.sessionName, {
      serverId: event.serverId,
      externalRelayOrigin: event.externalRelayOrigin,
      accountUserId: event.accountUserId,
      accountScope: event.accountScope,
      shareTargetKey: event.shareTargetKey,
    });
    if (!matched) {
      // Passive auto-watch for the pinned chat session (handles tasks started before the call,
      // finishing during connect handshake, or typed manually).
      const pinned = this.pinnedChat;
      const canPassiveWatch = this.binding !== null || this.chatConnectingCallEpoch !== null;
      if (pinned && canPassiveWatch && this.isPinnedChatTarget(event.sessionName, event)) {
        if (event.type === 'running') {
          this.pinnedChatRunning = true;
          if (!this.binding && this.chatConnectingCallEpoch !== null) {
            this.pendingPinnedChatLastEvent = 'running';
          }
          liveControlFleetRegistry.patchState({ chatBoundSessionBusy: true });
        } else if (event.type === 'text' && typeof event.text === 'string' && event.text.trim()) {
          this.pinnedChatLastText = truncateBrainSummary(event.text, BRAIN_SUMMARY_MAX_CHARS);
        } else if (event.type === 'idle' || event.type === 'error') {
          const wasRunning = this.pinnedChatRunning;
          this.pinnedChatRunning = false;
          if (!this.binding && this.chatConnectingCallEpoch !== null) {
            this.pendingPinnedChatLastEvent = event.type;
          }
          liveControlFleetRegistry.patchState({ chatBoundSessionBusy: false });
          if (wasRunning) {
            const summary = truncateBrainSummary(
              (event.type === 'error' ? event.error : undefined) || event.text || this.pinnedChatLastText || (event.type === 'error' ? 'Task failed' : 'Task completed'),
              BRAIN_SUMMARY_MAX_CHARS,
            );
            this.pinnedChatLastText = '';
            const report = formatTerminalSpokenReport(pinned.sessionName, event.type === 'error' ? 'failed' : 'done', summary);
            if (this.binding) {
              this.enqueueSpokenReport(report);
            } else {
              this.pendingPinnedChatReports.push(report);
              while (this.pendingPinnedChatReports.length > 4) this.pendingPinnedChatReports.shift();
            }
          }
        }
      }
      return;
    }
    const { key, task } = matched;
    if (
      event.project
      && task.project
      && event.project.trim().toLowerCase() !== task.project.trim().toLowerCase()
    ) {
      return;
    }

    const now = Date.now();
    if (event.type === 'running') {
      task.status = 'running';
      task.updatedAt = now;
      return;
    }

    if (event.type === 'text') {
      if (typeof event.text === 'string' && event.text.trim()) {
        task.lastSummary = truncateBrainSummary(event.text, BRAIN_SUMMARY_MAX_CHARS);
        task.updatedAt = now;
      }
      return;
    }

    if (event.type === 'error') {
      const summary = truncateBrainSummary(event.error || event.text || task.lastSummary || 'Task failed', BRAIN_SUMMARY_MAX_CHARS);
      task.status = 'error';
      task.lastSummary = summary;
      task.updatedAt = now;
      this.activeRefByScopeSession.delete(key);
      if (this.isPinnedChatTarget(task.sessionName, task.scope)) {
        this.pinnedChatRunning = false;
        liveControlFleetRegistry.patchState({ chatBoundSessionBusy: false });
      }
      this.recordRecentTerminal(task, 'error', now);
      if (task.announcedTerminalStatus !== 'error') {
        task.announcedTerminalStatus = 'error';
        this.enqueueSpokenReport(formatTerminalSpokenReport(task.sessionName, 'failed', summary));
      }
      return;
    }

    if (event.type === 'idle') {
      if (isTerminalStatus(task.status)) return;
      const summary = truncateBrainSummary(event.text || task.lastSummary || 'Task completed', BRAIN_SUMMARY_MAX_CHARS);
      task.status = 'completed';
      task.lastSummary = summary;
      task.updatedAt = now;
      this.activeRefByScopeSession.delete(key);
      if (this.isPinnedChatTarget(task.sessionName, task.scope)) {
        this.pinnedChatRunning = false;
        liveControlFleetRegistry.patchState({ chatBoundSessionBusy: false });
      }
      this.recordRecentTerminal(task, 'completed', now);
      if (task.announcedTerminalStatus !== 'completed') {
        task.announcedTerminalStatus = 'completed';
        this.enqueueSpokenReport(formatTerminalSpokenReport(task.sessionName, 'done', summary));
      }
    }
  }

  private pruneExpiredRecentTerminal(now: number): void {
    for (const [entryKey, entry] of this.recentTerminalByKey.entries()) {
      if (now - entry.finishedAt >= BRAIN_RECENT_COMPLETION_COOLDOWN_MS) {
        this.recentTerminalByKey.delete(entryKey);
      }
    }
  }

  private recordRecentTerminal(task: TrackedBrainTask, status: 'completed' | 'error', finishedAt: number): void {
    this.pruneExpiredRecentTerminal(finishedAt);
    const entryKey = recentTerminalKey(task.scope, task.sessionName, task.normalizedInstruction);
    this.recentTerminalByKey.set(entryKey, {
      taskRef: task.taskRef,
      sessionName: task.sessionName,
      status,
      lastSummary: task.lastSummary,
      finishedAt,
    });
  }

  private enqueueSpokenReport(text: string): void {
    if (!this.binding) return;
    const clipped = truncateBrainSummary(text, BRAIN_SUMMARY_MAX_CHARS);
    if (!clipped) return;
    this.spokenQueue.push(clipped);
    this.scheduleSpokenDrain();
  }

  /** Trigger drain immediately when assistant speech finishes or is interrupted. */
  notifyAudioIdle(): void {
    if (this.spokenQueue.length > 0 && !this.injectInFlight) {
      this.clearDrainTimer();
      this.scheduleSpokenDrain();
    }
  }

  /** Trigger drain immediately when a provider finishes connecting or rolling reconnect. */
  notifyProviderReady(): void {
    this.flushPendingVoiceSummaries();
    if (this.spokenQueue.length > 0 && !this.injectInFlight) {
      this.clearDrainTimer();
      this.scheduleSpokenDrain();
    }
  }

  private scheduleSpokenDrain(): void {
    if (!this.binding || this.spokenQueue.length === 0 || this.injectInFlight) return;
    if (this.drainTimer !== null) return;
    const expectedEpoch = this.bridgeEpoch;
    const attempt = () => {
      this.drainTimer = null;
      if (!this.binding || this.bridgeEpoch !== expectedEpoch || this.spokenQueue.length === 0 || this.injectInFlight) {
        return;
      }
      const ready = this.binding.isProviderReady ? this.binding.isProviderReady() : true;
      if (!ready || this.binding.isSpeaking() || this.binding.isPlaybackActive()) {
        this.drainTimer = setTimeout(attempt, SPOKEN_RETRY_INTERVAL_MS);
        return;
      }
      const nextText = this.spokenQueue[0];
      if (!nextText) return;
      this.injectInFlight = true;
      void this.binding.injectSpokenEvent(nextText)
        .then((sent) => {
          if (this.bridgeEpoch !== expectedEpoch) return;
          if (sent !== false && this.spokenQueue[0] === nextText) {
            this.spokenQueue.shift();
          }
        })
        .catch(() => {
          // Keep item queued for retry on next ready/idle tick.
        })
        .finally(() => {
          if (this.bridgeEpoch !== expectedEpoch) return;
          this.injectInFlight = false;
          if (this.spokenQueue.length > 0) {
            this.drainTimer = setTimeout(attempt, SPOKEN_RETRY_INTERVAL_MS);
          }
        });
    };
    this.drainTimer = setTimeout(attempt, 0);
  }

  buildReconnectContextSummary(
    viewMode: string,
    focusedTargetName: string | null,
    transcript: readonly LiveControlTranscriptEntry[],
  ): string {
    const parts: string[] = [
      `Session context after rolling reconnect: view=${viewMode}${focusedTargetName ? `, target=${focusedTargetName}` : ''}.`,
    ];
    if (this.pinnedChat && viewMode === 'chat') {
      const seed = buildChatHistorySeedSummary(
        getScopedTimelineEventsForChat(this.pinnedChat.scope, this.pinnedChat.sessionName),
        this.pinnedChat.label,
        { maxTurns: 6, maxChars: CHAT_HISTORY_ROLLING_MAX_CHARS },
      );
      if (seed) parts.push(seed);
    }
    const recent = transcript.slice(-4).map((t) => `${t.role}: ${truncateBrainSummary(t.text, 100)}`);
    if (recent.length > 0) {
      parts.push(`Recent turns: ${recent.join(' | ')}`);
    }
    const activeTasks = [...this.tasksByRef.values()].slice(-3);
    if (activeTasks.length > 0) {
      parts.push(`Tracked tasks: ${activeTasks.map((t) => `${t.taskRef}(${t.sessionName}:${t.status})`).join(', ')}`);
    }
    return parts.join(' ');
  }
}

export const liveControlBrainBridge = new LiveControlBrainBridge();

registerAggregateWsReconnectListener(() => {
  liveControlBrainBridge.flushPendingVoiceSummaries();
});
