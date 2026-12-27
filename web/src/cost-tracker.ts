/**
 * Lightweight cost ledger for tracking Claude Code API spend.
 * Stores deltas in localStorage, aggregated by week and month.
 * Only Claude Code emits costUsd; Codex and Gemini are token-only.
 */
import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from './stores/auth-scope.js';
import { COST_LEDGER_STORAGE_KEY, COST_SESSION_HWM_PREFIX } from './stores/auth-storage-keys.js';

export interface CostTrackerScope {
  serverId?: string | null;
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
}

const LEDGER_KEY = COST_LEDGER_STORAGE_KEY;
const SESSION_HWM_PREFIX = COST_SESSION_HWM_PREFIX;
let authCleanupRegistered = false;

function ensureAuthCleanup(): void {
  if (authCleanupRegistered) return;
  authCleanupRegistered = true;
  registerAuthScopedCleanup(clearCostTracker, { scope: 'storage' });
}
ensureAuthCleanup();

function ledgerKeyForScope(scope?: CostTrackerScope): string {
  const authKey = getCurrentAuthScopeKey(scope?.externalRelayOrigin, scope?.accountUserId);
  return `${LEDGER_KEY}:${encodeURIComponent(authKey)}`;
}

function sessionHwmKey(id: string, scope?: CostTrackerScope): string {
  const authKey = getCurrentAuthScopeKey(scope?.externalRelayOrigin, scope?.accountUserId);
  const server = scope?.serverId?.trim() ?? '';
  return `${SESSION_HWM_PREFIX}${encodeURIComponent(authKey)}:${encodeURIComponent(server)}:${encodeURIComponent(id)}`;
}

export function clearCostTracker(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && (k === LEDGER_KEY || k.startsWith(`${LEDGER_KEY}:`) || k.startsWith(SESSION_HWM_PREFIX))) {
        keys.push(k);
      }
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch { /* ignore */ }
}

interface LedgerEntry {
  date: string;   // YYYY-MM-DD
  week: string;   // YYYY-WW
  month: string;  // YYYY-MM
  delta: number;
  serverId?: string;
}

function normalizeServerId(serverId?: string | null): string {
  return typeof serverId === 'string' ? serverId.trim() : '';
}

function matchesLedgerServer(entry: LedgerEntry, scope?: CostTrackerScope): boolean {
  const targetServerId = normalizeServerId(scope?.serverId);
  if (!targetServerId) return true;
  return entry.serverId === targetServerId;
}

function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

function isoWeek(d: Date): string {
  const t = new Date(d);
  t.setHours(0, 0, 0, 0);
  t.setDate(t.getDate() + 3 - ((t.getDay() + 6) % 7));
  const jan4 = new Date(t.getFullYear(), 0, 4);
  const wn = 1 + Math.round(((t.getTime() - jan4.getTime()) / 86_400_000 - 3 + ((jan4.getDay() + 6) % 7)) / 7);
  return `${t.getFullYear()}-W${String(wn).padStart(2, '0')}`;
}

function monthStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function loadLedger(scope?: CostTrackerScope): LedgerEntry[] {
  try {
    const v = localStorage.getItem(ledgerKeyForScope(scope));
    if (v) return JSON.parse(v) as LedgerEntry[];
  } catch { /* ignore */ }
  return [];
}

function saveLedger(entries: LedgerEntry[], scope?: CostTrackerScope): void {
  // Keep at most 400 entries (~13 months of daily activity)
  const trimmed = entries.length > 400 ? entries.slice(-400) : entries;
  try { localStorage.setItem(ledgerKeyForScope(scope), JSON.stringify(trimmed)); } catch { /* ignore */ }
}

/**
 * Record a new total_cost_usd observation for a session.
 * Computes delta vs previous high-water mark and appends to ledger.
 */
export function recordCost(sessionId: string, totalCostUsd: number, scope?: CostTrackerScope): void {
  ensureAuthCleanup();
  const hwmKey = sessionHwmKey(sessionId, scope);
  let prev = 0;
  try {
    const v = localStorage.getItem(hwmKey);
    if (v) prev = Number(v);
  } catch { /* ignore */ }

  // Equal cumulative observations (e.g. switching A -> B -> A, remount, or a
  // different eventId carrying the same cumulative total) produce zero delta.
  if (Math.abs(totalCostUsd - prev) <= 0.000001) return;
  // totalCostUsd is cumulative within a CC session run.
  // If it's higher → delta = increase. If lower → new session started, delta = full amount.
  const delta = totalCostUsd > prev ? totalCostUsd - prev : totalCostUsd;
  if (delta <= 0.000001) return;

  try { localStorage.setItem(hwmKey, String(Math.max(totalCostUsd, prev))); } catch { /* ignore */ }

  const now = new Date();
  const normalizedServerId = normalizeServerId(scope?.serverId);
  const entries = loadLedger(scope);
  entries.push({
    date: todayStr(),
    week: isoWeek(now),
    month: monthStr(now),
    delta,
    ...(normalizedServerId ? { serverId: normalizedServerId } : {}),
  });
  saveLedger(entries, scope);
}

/** Latest known total cost for a session (current run high-water mark). */
export function getSessionCost(sessionId: string, scope?: CostTrackerScope): number {
  ensureAuthCleanup();
  try {
    const v = localStorage.getItem(sessionHwmKey(sessionId, scope));
    if (v) return Number(v);
  } catch { /* ignore */ }
  return 0;
}

export function getWeeklyCost(scope?: CostTrackerScope): number {
  ensureAuthCleanup();
  const wk = isoWeek(new Date());
  return loadLedger(scope)
    .filter((e) => e.week === wk && matchesLedgerServer(e, scope))
    .reduce((s, e) => s + e.delta, 0);
}

export function getMonthlyCost(scope?: CostTrackerScope): number {
  ensureAuthCleanup();
  const mk = monthStr(new Date());
  return loadLedger(scope)
    .filter((e) => e.month === mk && matchesLedgerServer(e, scope))
    .reduce((s, e) => s + e.delta, 0);
}

export function formatCost(usd: number): string {
  if (usd < 0.001) return '$0';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}
