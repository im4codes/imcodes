/**
 * Advisory Council Phase 2: Event-driven background drift watchdog.
 *
 * Strictly event-driven (compaction, task-pair milestone, >=3 consecutive failures) with
 * ZERO fixed polling loops, ZERO JSONL reads (SQLite summaries/timeline only), and
 * all 5 anti-loop / anti-quota hard guards enforced deterministically before dispatch.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { isSubSessionRecord } from '../../shared/agent-types.js';
import {
  ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT,
  ADVISORY_COUNCIL_L1_SOURCE,
  ADVISORY_DRIFT_DEFAULTS,
  ADVISORY_DRIFT_TRIGGERS,
  ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE,
  buildBoundedDriftDigest,
  buildDriftBrainInterruptMessage,
  buildDriftWatchdogPrompt,
  createEmptyDriftWatchdogState,
  isAdvisoryCouncilL1Source,
  isAdvisoryDriftClass,
  normalizeDriftAlertPayload,
  parseDriftWatchdogVerdict,
  resolveDriftWatchdogEffectiveState,
  advisoryDriftAlertTimelineEventId,
  type AdvisoryDriftAlertPayload,
  type AdvisoryDriftTrigger,
  type AdvisoryDriftTurnEntry,
  type AdvisoryDriftWatchdogState,
  type EffectiveDriftWatchdogState,
} from '../../shared/advisory-council-drift.js';
import {
  ADVISORY_COUNCIL_WIRE_MSG,
  getAdvisoryCouncilConfigFromSession,
  isAdvisoryAdvisorSubSession,
} from '../../shared/advisory-council.js';
import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import { SESSION_IDENTITY_SCOPES, sessionIdentitySessionKey } from '../../shared/session-identity.js';
import { getSession, listSessions, type SessionRecord } from '../store/session-store.js';
import { isRealImcodesPath, isUnderTestRunner } from '../util/test-home-guard.js';
import { suppressSqliteExperimentalWarning } from '../util/suppress-sqlite-warning.js';
import logger from '../util/logger.js';
import { getActiveServerLink } from './active-server-link.js';
import {
  cancelSilentDriftAdvisorCapture,
  registerSilentDriftAdvisorCapture,
} from './advisory-council-drift-capture.js';
import { imcodesHomeDir } from './hook-port.js';
import { createSendDispatchId, type SendMessageId } from '../../shared/send-message-id.js';
import { getLocalSessionIdentityProfile } from './session-identity-local-store.js';
import { readSessionSummaries, readSessionTextMessages } from './session-history.js';
import { timelineEmitter } from './timeline-emitter.js';
import type { ContextNamespace } from '../../shared/context-types.js';

const DEFAULT_ADVISOR_DISPATCH_TIMEOUT_MS = 60_000;
const MAX_TRACKED_DEDUPE_KEYS = 32;

const require = createRequire(import.meta.url);
suppressSqliteExperimentalWarning();
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

export type OrgUnitBindingPredicate = (sessionName: string, session?: SessionRecord | null) => boolean;

let orgUnitBindingPredicate: OrgUnitBindingPredicate | null = null;

/**
 * Optional hook allowing org-unit stores to declare whether a main session belongs
 * to an org unit. Defaults safely to checking `transportConfig.orgUnitId` (if present),
 * otherwise `false`, avoiding direct dependency on unmerged org-unit DB tables.
 */
export function setAdvisoryCouncilOrgBindingPredicate(fn: OrgUnitBindingPredicate | null): void {
  orgUnitBindingPredicate = fn;
}

export function isSessionOrgBound(sessionName: string, session?: SessionRecord | null): boolean {
  if (orgUnitBindingPredicate) {
    try {
      return Boolean(orgUnitBindingPredicate(sessionName, session));
    } catch {
      return false;
    }
  }
  const tc = session?.transportConfig;
  if (tc && typeof tc === 'object' && !Array.isArray(tc)) {
    const raw = (tc as Record<string, unknown>).orgUnitId;
    return typeof raw === 'string' && raw.trim().length > 0;
  }
  return false;
}

export interface DriftWatchdogStateStore {
  get(sessionName: string): AdvisoryDriftWatchdogState | null;
  set(sessionName: string, state: AdvisoryDriftWatchdogState): void;
  delete?(sessionName: string): void;
}

function normalizeKeyList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim() && !out.includes(item.trim())) {
      out.push(item.trim());
    }
  }
  return out.slice(-MAX_TRACKED_DEDUPE_KEYS);
}

function appendBoundedKey(existing: readonly string[] | undefined, key: string): string[] {
  const clean = key.trim();
  const base = Array.isArray(existing) ? existing.filter((k) => k !== clean) : [];
  if (!clean) return base.slice(-MAX_TRACKED_DEDUPE_KEYS);
  return [...base, clean].slice(-MAX_TRACKED_DEDUPE_KEYS);
}

function normalizeState(raw: unknown): AdvisoryDriftWatchdogState {
  const base = createEmptyDriftWatchdogState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  const lastAuditedEventSeq = num(obj.lastAuditedEventSeq);
  const currentEventSeq = Math.max(num(obj.currentEventSeq), lastAuditedEventSeq);
  const pendingAlertId = typeof obj.pendingAlertId === 'string' && obj.pendingAlertId.trim()
    ? obj.pendingAlertId.trim()
    : null;
  const pendingAlertClass = isAdvisoryDriftClass(obj.pendingAlertClass) ? obj.pendingAlertClass : null;
  const pendingAlertPayload = normalizeDriftAlertPayload(obj.pendingAlertPayload);
  return {
    lastAuditedEventSeq,
    currentEventSeq,
    lastAuditedAt: num(obj.lastAuditedAt),
    nonL1TurnsSinceLastAudit: num(obj.nonL1TurnsSinceLastAudit),
    consecutiveRetryCount: num(obj.consecutiveRetryCount),
    lastHumanMessageAt: num(obj.lastHumanMessageAt),
    pendingAlertId,
    pendingAlertClass,
    unresolvedRepeatCount: num(obj.unresolvedRepeatCount),
    pendingAlertPayload,
    recentFailureKeys: normalizeKeyList(obj.recentFailureKeys),
    seenEventKeys: normalizeKeyList(obj.seenEventKeys),
  };
}

let sqliteDb: DatabaseSyncInstance | null = null;
let sqliteDbPath: string | null = null;
const memoryFallbackStates = new Map<string, AdvisoryDriftWatchdogState>();

function getDefaultStateDb(): DatabaseSyncInstance | null {
  const home = imcodesHomeDir();
  if (isUnderTestRunner() && isRealImcodesPath(home)) {
    return null;
  }
  const dbPath = join(home, 'advisory-council-drift.sqlite');
  if (sqliteDb && sqliteDbPath === dbPath) return sqliteDb;
  try {
    mkdirSync(home, { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 3000;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS advisory_council_drift_state (
        session_name TEXT PRIMARY KEY,
        state_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    sqliteDb = db;
    sqliteDbPath = dbPath;
    return db;
  } catch (err) {
    logger.warn({ err, dbPath }, 'advisory-drift: failed to open local SQLite state store; using in-memory fallback');
    return null;
  }
}

const defaultStateStore: DriftWatchdogStateStore = {
  get(sessionName: string): AdvisoryDriftWatchdogState | null {
    const db = getDefaultStateDb();
    if (!db) {
      const mem = memoryFallbackStates.get(sessionName);
      return mem ? { ...mem } : null;
    }
    try {
      const row = db.prepare(
        'SELECT state_json FROM advisory_council_drift_state WHERE session_name = ?',
      ).get(sessionName) as { state_json?: string } | undefined;
      if (!row?.state_json) return null;
      return normalizeState(JSON.parse(row.state_json));
    } catch {
      return null;
    }
  },
  set(sessionName: string, state: AdvisoryDriftWatchdogState): void {
    const normalized = normalizeState(state);
    const db = getDefaultStateDb();
    if (!db) {
      memoryFallbackStates.set(sessionName, normalized);
      return;
    }
    try {
      db.prepare(`
        INSERT INTO advisory_council_drift_state (session_name, state_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(session_name) DO UPDATE SET
          state_json = excluded.state_json,
          updated_at = excluded.updated_at
      `).run(sessionName, JSON.stringify(normalized), Date.now());
    } catch (err) {
      logger.warn({ err, sessionName }, 'advisory-drift: failed to persist watchdog state');
      memoryFallbackStates.set(sessionName, normalized);
    }
  },
  delete(sessionName: string): void {
    const db = getDefaultStateDb();
    if (!db) {
      memoryFallbackStates.delete(sessionName);
      return;
    }
    try {
      db.prepare('DELETE FROM advisory_council_drift_state WHERE session_name = ?').run(sessionName);
    } catch {
      // ignore cleanup error
    }
    memoryFallbackStates.delete(sessionName);
  },
};

export interface DriftDigestContext {
  summary: string;
  activeRules: string;
  recentTurns: AdvisoryDriftTurnEntry[];
}

export interface DriftEvaluationResult {
  triggered: boolean;
  reason?:
    | 'not_main_session'
    | 'disabled'
    | 'no_advisor'
    | 'human_active'
    | 'pending_alert_exists'
    | 'cursor_not_advanced'
    | 'cooldown_active'
    | 'min_turns_not_met'
    | 'in_flight'
    | 'self_triggered'
    | 'dispatch_failed';
  verdict?: 'silent_ok' | 'alert';
  alert?: AdvisoryDriftAlertPayload;
  advisorSessionName?: string;
  digestBytes?: number;
}

export interface AdvisoryCouncilDriftWatchdogDeps {
  getSession?: (name: string) => SessionRecord | null | undefined;
  listSessions?: () => SessionRecord[];
  stateStore?: DriftWatchdogStateStore;
  isOrgBound?: OrgUnitBindingPredicate;
  getLatestEventSeq?: (sessionName: string) => Promise<number>;
  readDigestContext?: (sessionName: string, brain: SessionRecord) => Promise<DriftDigestContext>;
  dispatchToAdvisor?: (
    advisor: SessionRecord,
    prompt: string,
    meta: { source: typeof ADVISORY_COUNCIL_L1_SOURCE; sessionName: string; trigger: AdvisoryDriftTrigger },
  ) => Promise<string | null | undefined>;
  notifyBrain?: (
    brainSessionName: string,
    message: string,
    alert: AdvisoryDriftAlertPayload,
    meta: { source: typeof ADVISORY_COUNCIL_L1_SOURCE },
  ) => Promise<void> | void;
  advisorTimeoutMs?: number;
  emitTimeline?: (
    sessionName: string,
    eventType: typeof ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT,
    payload: { alert: AdvisoryDriftAlertPayload; displayOnly: true; memoryExcluded: true },
    opts: { source: string; confidence: 'high'; eventId: string },
  ) => void;
  broadcastAlert?: (alert: AdvisoryDriftAlertPayload) => void;
  now?: () => number;
  generateAlertId?: () => string;
}

function inferFamily(agentType: string | undefined): string {
  const t = (agentType ?? '').toLowerCase();
  if (t.includes('claude')) return 'anthropic';
  if (t.includes('codex')) return 'openai';
  if (t.includes('agy') || t.includes('gemini')) return 'google';
  if (t.includes('deepseek')) return 'deepseek';
  if (t.includes('qwen')) return 'qwen';
  if (t.includes('kimi')) return 'moonshot';
  if (t.includes('grok')) return 'xai';
  if (t.includes('copilot')) return 'github';
  if (t.includes('cursor')) return 'cursor';
  return t;
}

function modelLightnessScore(model: string | undefined): number {
  const m = (model ?? '').toLowerCase();
  if (!m) return 50;
  if (m.includes('lite') || m.includes('mini') || m.includes('haiku') || m.includes('flash') || m.includes('luna') || m.includes('terra') || m.includes('low')) {
    return 0;
  }
  if (m.includes('sonnet') || m.includes('medium') || m.includes('sol')) {
    return 20;
  }
  return 40;
}

/**
 * Pick 1 live idle advisor for background drift checks:
 * prefers heterogeneous vendor family distinct from Brain, then lightweight model tier.
 * Never picks the Brain itself.
 */
export function selectLightweightDriftAdvisor(
  brain: SessionRecord,
  sessions: readonly SessionRecord[],
): SessionRecord | null {
  const brainFamily = inferFamily(brain.agentType);
  const candidates = sessions.filter(
    (s) => s.name !== brain.name
      && s.parentSession === brain.name
      && s.state === 'idle'
      && isAdvisoryAdvisorSubSession(s),
  );
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const aDiffFamily = inferFamily(a.agentType) !== brainFamily ? 0 : 1;
    const bDiffFamily = inferFamily(b.agentType) !== brainFamily ? 0 : 1;
    if (aDiffFamily !== bDiffFamily) return aDiffFamily - bDiffFamily;
    return modelLightnessScore(a.requestedModel) - modelLightnessScore(b.requestedModel);
  });
  return candidates[0] ?? null;
}

async function defaultDispatchToAdvisor(
  advisor: SessionRecord,
  prompt: string,
  meta: { source: typeof ADVISORY_COUNCIL_L1_SOURCE; sessionName: string; trigger: AdvisoryDriftTrigger },
  timeoutMs = DEFAULT_ADVISOR_DISPATCH_TIMEOUT_MS,
): Promise<string> {
  const { dispatchSessionMessage } = await import('./session-dispatch.js');
  const messageId = `${ADVISORY_COUNCIL_L1_SOURCE}_${randomUUID()}` as SendMessageId;

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unregister: (() => void) | null = null;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      unregister?.();
      unregister = null;
      fn();
    };

    unregister = registerSilentDriftAdvisorCapture(advisor.name, messageId, {
      onFinal: (text) => finish(() => resolve(text)),
      onError: (err) => finish(() => reject(err)),
    });

    timer = setTimeout(() => {
      finish(() => reject(new Error(`advisor drift check timed out after ${timeoutMs}ms`)));
    }, Math.max(100, timeoutMs));
    timer.unref?.();

    void dispatchSessionMessage(advisor, prompt, {
      dispatchId: createSendDispatchId(),
      messageId,
      durableQueue: false,
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      suppressTimeline: true,
      messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      originSource: meta.source,
    }).then((result) => {
      if (result === 'aborted' || result === 'capacity_exhausted') {
        cancelSilentDriftAdvisorCapture(advisor.name, messageId);
        finish(() => reject(new Error(`advisor dispatch returned ${result}`)));
      }
    }).catch((err) => {
      cancelSilentDriftAdvisorCapture(advisor.name, messageId);
      finish(() => reject(err instanceof Error ? err : new Error(String(err))));
    });
  });
}

async function defaultNotifyBrain(
  brainSessionName: string,
  message: string,
  alert: AdvisoryDriftAlertPayload,
  meta: { source: typeof ADVISORY_COUNCIL_L1_SOURCE },
  lookupSession: (name: string) => SessionRecord | null | undefined = getSession,
): Promise<void> {
  const brain = lookupSession(brainSessionName);
  if (!brain || brain.state === 'stopped') return;
  const { dispatchSessionMessage } = await import('./session-dispatch.js');
  await dispatchSessionMessage(brain, message, {
    dispatchId: createSendDispatchId(),
    messageId: `${ADVISORY_COUNCIL_L1_SOURCE}_alert_${alert.alertId}` as SendMessageId,
    durableQueue: true,
    deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    suppressTimeline: true,
    messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
    originSource: meta.source,
  });
}

async function defaultReadDigestContext(
  sessionName: string,
  brain: SessionRecord,
): Promise<DriftDigestContext> {
  let summary = '';
  let recentTurns: AdvisoryDriftTurnEntry[] = [];
  let activeRules = '';

  try {
    const turns = await readSessionTextMessages(
      sessionName,
      ADVISORY_DRIFT_DEFAULTS.maxRecentTurns,
      undefined,
      true,
      { excludeDaemonNotices: true },
    );
    recentTurns = turns.map((t) => ({ role: t.role, text: t.text, ts: t.ts }));
  } catch {
    recentTurns = [];
  }

  try {
    const ns: ContextNamespace = {
      scope: 'project_shared',
      projectId: brain.projectName || brain.name,
    };
    const summaries = await readSessionSummaries(sessionName, ns, 2, true);
    summary = summaries.map((s) => s.summary).filter(Boolean).join('\n');
  } catch {
    summary = '';
  }

  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    const creds = await loadCredentials().catch(() => null);
    const serverId = creds?.serverId ?? '';
    const sessionProfile = await getLocalSessionIdentityProfile(
      SESSION_IDENTITY_SCOPES.SESSION,
      sessionIdentitySessionKey(serverId, sessionName),
    ).catch(() => null);
    if (sessionProfile?.content?.trim()) {
      activeRules = sessionProfile.content.trim();
    }
  } catch {
    activeRules = '';
  }

  if (!activeRules && brain.description?.trim()) {
    activeRules = brain.description.trim();
  }

  return { summary, activeRules, recentTurns };
}

function defaultBroadcastAlert(alert: AdvisoryDriftAlertPayload): void {
  const link = getActiveServerLink();
  if (!link) return;
  if (link.isConnected && !link.isConnected()) return;
  const frame = {
    type: ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ALERT_UPDATED,
    sessionName: alert.sessionName,
    alert,
  };
  try {
    if (link.trySend) link.trySend(frame);
    else link.send(frame);
  } catch (err) {
    logger.warn({ err, alertId: alert.alertId }, 'advisory-drift: failed to broadcast drift alert update');
  }
}

function defaultEmitTimeline(
  sessionName: string,
  eventType: typeof ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT,
  payload: { alert: AdvisoryDriftAlertPayload; displayOnly: true; memoryExcluded: true },
  opts: { source: string; confidence: 'high'; eventId: string },
): void {
  timelineEmitter.emit(
    sessionName,
    eventType,
    { ...payload, originSource: opts.source },
    {
      source: 'daemon',
      confidence: opts.confidence,
      eventId: opts.eventId,
    },
  );
}

export class AdvisoryCouncilDriftWatchdog {
  private readonly deps: AdvisoryCouncilDriftWatchdogDeps;
  private readonly inFlight = new Set<string>();

  constructor(deps: AdvisoryCouncilDriftWatchdogDeps = {}) {
    this.deps = deps;
  }

  private store(): DriftWatchdogStateStore {
    return this.deps.stateStore ?? defaultStateStore;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private getState(sessionName: string): AdvisoryDriftWatchdogState {
    return this.store().get(sessionName) ?? createEmptyDriftWatchdogState();
  }

  private saveState(sessionName: string, state: AdvisoryDriftWatchdogState): void {
    this.store().set(sessionName, state);
  }

  getStateSnapshot(sessionName: string): AdvisoryDriftWatchdogState {
    return { ...this.getState(sessionName) };
  }

  resolveEffectiveState(sessionName: string): EffectiveDriftWatchdogState {
    const lookup = this.deps.getSession ?? getSession;
    const listAll = this.deps.listSessions ?? (() => listSessions());
    const brain = lookup(sessionName);
    if (!brain || brain.state === 'stopped' || isSubSessionRecord(brain) || brain.role !== 'brain') {
      return { enabled: false, source: 'personal_default_off' };
    }
    const config = getAdvisoryCouncilConfigFromSession(brain);
    const liveAdvisors = listAll().filter(
      (s) => s.parentSession === brain.name && s.state !== 'stopped' && isAdvisoryAdvisorSubSession(s),
    );
    const orgPred = this.deps.isOrgBound ?? isSessionOrgBound;
    return resolveDriftWatchdogEffectiveState({
      mode: config?.driftWatchdogMode ?? ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE,
      isOrgBound: orgPred(brain.name, brain),
      advisorCount: liveAdvisors.length,
    });
  }

  recordHumanMessage(
    sessionName: string,
    opts?: { source?: string; now?: number },
  ): void {
    if (!sessionName || isAdvisoryCouncilL1Source(opts?.source)) return;
    const lookup = this.deps.getSession ?? getSession;
    const brain = lookup(sessionName);
    if (!brain || isSubSessionRecord(brain) || brain.role !== 'brain') return;
    const now = opts?.now ?? this.now();
    const state = this.getState(sessionName);
    const nextEventSeq = Math.max(state.currentEventSeq ?? 0, state.lastAuditedEventSeq) + 1;
    this.saveState(sessionName, {
      ...state,
      currentEventSeq: nextEventSeq,
      lastHumanMessageAt: now,
      nonL1TurnsSinceLastAudit: state.nonL1TurnsSinceLastAudit + 1,
      consecutiveRetryCount: 0,
    });
  }

  recordSubstantiveTurn(
    sessionName: string,
    opts?: { source?: string },
  ): void {
    if (!sessionName || isAdvisoryCouncilL1Source(opts?.source)) return;
    const lookup = this.deps.getSession ?? getSession;
    const brain = lookup(sessionName);
    if (!brain || isSubSessionRecord(brain) || brain.role !== 'brain') return;
    const state = this.getState(sessionName);
    const nextEventSeq = Math.max(state.currentEventSeq ?? 0, state.lastAuditedEventSeq) + 1;
    this.saveState(sessionName, {
      ...state,
      currentEventSeq: nextEventSeq,
      nonL1TurnsSinceLastAudit: state.nonL1TurnsSinceLastAudit + 1,
      consecutiveRetryCount: 0,
    });
  }

  /** Reset consecutive failure streak on a valid non-L1 tool success without counting a substantive turn. */
  resetConsecutiveFailures(
    sessionName: string,
    opts?: { source?: string },
  ): void {
    if (!sessionName || isAdvisoryCouncilL1Source(opts?.source)) return;
    const lookup = this.deps.getSession ?? getSession;
    const brain = lookup(sessionName);
    if (!brain || isSubSessionRecord(brain) || brain.role !== 'brain') return;
    const state = this.getState(sessionName);
    if (state.consecutiveRetryCount === 0) return;
    this.saveState(sessionName, {
      ...state,
      consecutiveRetryCount: 0,
    });
  }

  async onCompaction(
    sessionName: string,
    opts?: { source?: string; eventSeq?: number; eventKey?: string; now?: number },
  ): Promise<DriftEvaluationResult> {
    if (isAdvisoryCouncilL1Source(opts?.source)) {
      return { triggered: false, reason: 'self_triggered' };
    }
    const cleanSession = sessionName.trim();
    if (cleanSession) {
      const state = this.getState(cleanSession);
      if (opts?.eventKey && state.seenEventKeys?.includes(opts.eventKey.trim())) {
        return { triggered: false, reason: 'cursor_not_advanced' };
      }
      if (opts?.eventSeq === undefined || opts?.eventKey) {
        const nextEventSeq = opts?.eventSeq === undefined
          ? Math.max(state.currentEventSeq ?? 0, state.lastAuditedEventSeq) + 1
          : Math.max(state.currentEventSeq ?? 0, state.lastAuditedEventSeq);
        this.saveState(cleanSession, {
          ...state,
          currentEventSeq: nextEventSeq,
          ...(opts?.eventKey ? { seenEventKeys: appendBoundedKey(state.seenEventKeys, opts.eventKey) } : {}),
        });
      }
    }
    return this.evaluateTrigger(sessionName, ADVISORY_DRIFT_TRIGGERS.COMPACTION, opts);
  }

  async onMilestone(
    sessionName: string,
    opts?: { eventSeq?: number; eventKey?: string; now?: number },
  ): Promise<DriftEvaluationResult> {
    const cleanSession = sessionName.trim();
    if (cleanSession) {
      const state = this.getState(cleanSession);
      if (opts?.eventKey && state.seenEventKeys?.includes(opts.eventKey.trim())) {
        return { triggered: false, reason: 'cursor_not_advanced' };
      }
      if (opts?.eventSeq === undefined || opts?.eventKey) {
        const nextEventSeq = opts?.eventSeq === undefined
          ? Math.max(state.currentEventSeq ?? 0, state.lastAuditedEventSeq) + 1
          : Math.max(state.currentEventSeq ?? 0, state.lastAuditedEventSeq);
        this.saveState(cleanSession, {
          ...state,
          currentEventSeq: nextEventSeq,
          ...(opts?.eventKey ? { seenEventKeys: appendBoundedKey(state.seenEventKeys, opts.eventKey) } : {}),
        });
      }
    }
    return this.evaluateTrigger(sessionName, ADVISORY_DRIFT_TRIGGERS.MILESTONE, opts);
  }

  async onTurnFailure(
    sessionName: string,
    opts?: { source?: string; eventSeq?: number; failureKey?: string; now?: number },
  ): Promise<DriftEvaluationResult | null> {
    if (!sessionName || isAdvisoryCouncilL1Source(opts?.source)) return null;
    const lookup = this.deps.getSession ?? getSession;
    const brain = lookup(sessionName);
    if (!brain || isSubSessionRecord(brain) || brain.role !== 'brain') return null;

    const state = this.getState(sessionName);
    const cleanFailureKey = opts?.failureKey?.trim();
    if (cleanFailureKey && state.recentFailureKeys?.includes(cleanFailureKey)) {
      return null;
    }
    const nextRetries = state.consecutiveRetryCount + 1;
    const nextEventSeq = Math.max(state.currentEventSeq ?? 0, state.lastAuditedEventSeq) + 1;
    this.saveState(sessionName, {
      ...state,
      currentEventSeq: nextEventSeq,
      consecutiveRetryCount: nextRetries,
      ...(cleanFailureKey ? { recentFailureKeys: appendBoundedKey(state.recentFailureKeys, cleanFailureKey) } : {}),
    });
    if (nextRetries < ADVISORY_DRIFT_DEFAULTS.retryThreshold) {
      return null;
    }
    return this.evaluateTrigger(sessionName, ADVISORY_DRIFT_TRIGGERS.RETRY_LOOP, opts);
  }

  async evaluateTrigger(
    sessionName: string,
    trigger: AdvisoryDriftTrigger,
    opts?: { source?: string; eventSeq?: number; now?: number },
  ): Promise<DriftEvaluationResult> {
    if (isAdvisoryCouncilL1Source(opts?.source)) {
      return { triggered: false, reason: 'self_triggered' };
    }
    const cleanSession = sessionName.trim();
    if (!cleanSession) return { triggered: false, reason: 'not_main_session' };

    const lookup = this.deps.getSession ?? getSession;
    const listAll = this.deps.listSessions ?? (() => listSessions());
    const brain = lookup(cleanSession);
    if (!brain || brain.state === 'stopped' || isSubSessionRecord(brain) || brain.role !== 'brain') {
      return { triggered: false, reason: 'not_main_session' };
    }

    // Guard 1: Effective state enabled + >=1 idle advisor available.
    const config = getAdvisoryCouncilConfigFromSession(brain);
    const allSessions = listAll();
    const liveAdvisors = allSessions.filter(
      (s) => s.parentSession === brain.name && s.state !== 'stopped' && isAdvisoryAdvisorSubSession(s),
    );
    const orgPred = this.deps.isOrgBound ?? isSessionOrgBound;
    const effective = resolveDriftWatchdogEffectiveState({
      mode: config?.driftWatchdogMode ?? ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE,
      isOrgBound: orgPred(brain.name, brain),
      advisorCount: liveAdvisors.length,
    });
    if (!effective.enabled) {
      return { triggered: false, reason: 'disabled' };
    }
    const advisor = selectLightweightDriftAdvisor(brain, allSessions);
    if (!advisor) {
      return { triggered: false, reason: 'no_advisor' };
    }

    const now = opts?.now ?? this.now();
    const state = this.getState(cleanSession);

    // Guard 2: 15-minute live human activity suppression.
    if (
      state.lastHumanMessageAt > 0
      && now - state.lastHumanMessageAt < ADVISORY_DRIFT_DEFAULTS.humanActiveSuppressMs
    ) {
      return { triggered: false, reason: 'human_active' };
    }

    // Guard 3: Max 1 unacknowledged pending alert per main session.
    if (state.pendingAlertId !== null) {
      return { triggered: false, reason: 'pending_alert_exists' };
    }

    // Guard 4: Monotonic event cursor + cooldown (30m AND 6 non-L1 turns; retry_loop >=3 bypasses 6-turn minimum).
    const latestEventSeq = opts?.eventSeq !== undefined
      ? opts.eventSeq
      : this.deps.getLatestEventSeq
        ? await this.deps.getLatestEventSeq(cleanSession)
        : (state.currentEventSeq ?? 0);
    if (latestEventSeq <= state.lastAuditedEventSeq) {
      return { triggered: false, reason: 'cursor_not_advanced' };
    }
    if (
      state.lastAuditedAt > 0
      && now - state.lastAuditedAt < ADVISORY_DRIFT_DEFAULTS.cooldownMs
    ) {
      return { triggered: false, reason: 'cooldown_active' };
    }
    if (
      trigger !== ADVISORY_DRIFT_TRIGGERS.RETRY_LOOP
      && state.nonL1TurnsSinceLastAudit < ADVISORY_DRIFT_DEFAULTS.minTurns
    ) {
      return { triggered: false, reason: 'min_turns_not_met' };
    }

    // Guard 5: Single-flight lock per main session.
    if (this.inFlight.has(cleanSession)) {
      return { triggered: false, reason: 'in_flight' };
    }
    this.inFlight.add(cleanSession);

    try {
      const readCtx = this.deps.readDigestContext ?? defaultReadDigestContext;
      const digestCtx = await readCtx(cleanSession, brain);
      const digest = buildBoundedDriftDigest({
        sessionName: cleanSession,
        trigger,
        summary: digestCtx.summary,
        activeRules: digestCtx.activeRules,
        recentTurns: digestCtx.recentTurns,
        maxBytes: ADVISORY_DRIFT_DEFAULTS.maxInputBytes,
        maxRecentTurns: ADVISORY_DRIFT_DEFAULTS.maxRecentTurns,
      });
      const digestBytes = Buffer.byteLength(digest, 'utf8');
      const prompt = buildDriftWatchdogPrompt(digest);

      const dispatch = this.deps.dispatchToAdvisor
        ?? ((adv: SessionRecord, p: string, meta: { source: typeof ADVISORY_COUNCIL_L1_SOURCE; sessionName: string; trigger: AdvisoryDriftTrigger }) =>
          defaultDispatchToAdvisor(adv, p, meta, this.deps.advisorTimeoutMs));

      const rawReply = await dispatch(advisor, prompt, {
        source: ADVISORY_COUNCIL_L1_SOURCE,
        sessionName: cleanSession,
        trigger,
      });

      const verdict = parseDriftWatchdogVerdict(rawReply);
      const refreshed = this.getState(cleanSession);
      const nextCursor = Math.max(refreshed.lastAuditedEventSeq, latestEventSeq);
      const nextBase: AdvisoryDriftWatchdogState = {
        ...refreshed,
        lastAuditedEventSeq: nextCursor,
        currentEventSeq: Math.max(refreshed.currentEventSeq ?? 0, nextCursor),
        lastAuditedAt: now,
        nonL1TurnsSinceLastAudit: 0,
        consecutiveRetryCount: 0,
      };

      if (verdict.kind === 'silent_ok') {
        this.saveState(cleanSession, nextBase);
        return {
          triggered: true,
          verdict: 'silent_ok',
          advisorSessionName: advisor.name,
          digestBytes,
        };
      }

      const genId = this.deps.generateAlertId ?? (() => `adrift_${randomUUID().replace(/-/g, '').slice(0, 16)}`);
      const alertId = genId();
      const alert: AdvisoryDriftAlertPayload = {
        alertId,
        sessionName: cleanSession,
        driftClass: verdict.driftClass,
        summary: verdict.summary,
        trigger,
        advisorSessionName: advisor.name,
        advisorLabel: advisor.label ?? advisor.name,
        repeatCount: 1,
        eventSeq: latestEventSeq,
        acknowledged: false,
        acknowledgedAt: null,
        createdAt: now,
      };

      this.saveState(cleanSession, {
        ...nextBase,
        pendingAlertId: alertId,
        pendingAlertClass: verdict.driftClass,
        unresolvedRepeatCount: 1,
        pendingAlertPayload: alert,
      });

      const emitFn = this.deps.emitTimeline ?? defaultEmitTimeline;
      emitFn(
        cleanSession,
        ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT,
        { alert, displayOnly: true, memoryExcluded: true },
        {
          source: ADVISORY_COUNCIL_L1_SOURCE,
          confidence: 'high',
          eventId: advisoryDriftAlertTimelineEventId(alertId),
        },
      );

      const broadcastFn = this.deps.broadcastAlert ?? defaultBroadcastAlert;
      broadcastFn(alert);

      const notify = this.deps.notifyBrain
        ?? ((name: string, msg: string, al: AdvisoryDriftAlertPayload, meta: { source: typeof ADVISORY_COUNCIL_L1_SOURCE }) =>
          defaultNotifyBrain(name, msg, al, meta, lookup));
      await notify(
        cleanSession,
        buildDriftBrainInterruptMessage(alert),
        alert,
        { source: ADVISORY_COUNCIL_L1_SOURCE },
      );

      return {
        triggered: true,
        verdict: 'alert',
        alert,
        advisorSessionName: advisor.name,
        digestBytes,
      };
    } catch (err) {
      logger.warn({ err, sessionName: cleanSession, trigger }, 'advisory-drift: advisor check failed');
      const refreshed = this.getState(cleanSession);
      // Record cooldown timestamp on failure so a broken advisor cannot retry-storm.
      this.saveState(cleanSession, {
        ...refreshed,
        lastAuditedAt: now,
      });
      return { triggered: false, reason: 'dispatch_failed' };
    } finally {
      this.inFlight.delete(cleanSession);
    }
  }

  acknowledgeAlert(
    sessionName: string,
    alertId: string,
    nowOverride?: number,
  ): { ok: true; alert: AdvisoryDriftAlertPayload } | { ok: false; message: string } {
    const cleanSession = sessionName.trim();
    const cleanAlertId = alertId.trim();
    if (!cleanSession || !cleanAlertId) {
      return { ok: false, message: 'sessionName and alertId are required' };
    }
    const state = this.getState(cleanSession);
    const now = nowOverride ?? this.now();
    const existingPayload = state.pendingAlertPayload;

    if (state.pendingAlertId === cleanAlertId) {
      const ackedAlert: AdvisoryDriftAlertPayload = existingPayload && existingPayload.alertId === cleanAlertId
        ? { ...existingPayload, acknowledged: true, acknowledgedAt: now }
        : {
            alertId: cleanAlertId,
            sessionName: cleanSession,
            driftClass: state.pendingAlertClass ?? 'goal_drift',
            summary: 'Alert acknowledged.',
            trigger: ADVISORY_DRIFT_TRIGGERS.MILESTONE,
            acknowledged: true,
            acknowledgedAt: now,
            createdAt: now,
          };
      this.saveState(cleanSession, {
        ...state,
        pendingAlertId: null,
        pendingAlertClass: null,
        unresolvedRepeatCount: 0,
        pendingAlertPayload: ackedAlert,
      });
      const emitFn = this.deps.emitTimeline ?? defaultEmitTimeline;
      emitFn(
        cleanSession,
        ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT,
        { alert: ackedAlert, displayOnly: true, memoryExcluded: true },
        {
          source: ADVISORY_COUNCIL_L1_SOURCE,
          confidence: 'high',
          eventId: advisoryDriftAlertTimelineEventId(cleanAlertId),
        },
      );
      const broadcastFn = this.deps.broadcastAlert ?? defaultBroadcastAlert;
      broadcastFn(ackedAlert);
      return { ok: true, alert: ackedAlert };
    }

    if (existingPayload && existingPayload.alertId === cleanAlertId && existingPayload.acknowledged) {
      return { ok: true, alert: existingPayload };
    }

    return { ok: false, message: `Drift alert not found or already cleared: ${cleanAlertId}` };
  }
}

export const defaultAdvisoryCouncilDriftWatchdog = new AdvisoryCouncilDriftWatchdog();

export function __resetAdvisoryCouncilDriftWatchdogForTests(): void {
  orgUnitBindingPredicate = null;
  memoryFallbackStates.clear();
  if (sqliteDb) {
    try {
      sqliteDb.close();
    } catch {
      // ignore close error
    }
    sqliteDb = null;
    sqliteDbPath = null;
  }
}
