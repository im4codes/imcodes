/**
 * Fine-grained external store for Advisory Council configuration and live review pills.
 * Keeps council updates strictly outside App() root state with ZERO localStorage writes
 * and ZERO polling timers.
 */
import { useEffect, useState } from 'preact/hooks';
import {
  normalizeAdvisoryCouncilConfig,
  type AdvisoryCouncilConfig,
} from '@shared/advisory-council.js';
import {
  normalizeDriftAlertPayload,
  type AdvisoryDriftAlertPayload,
} from '@shared/advisory-council-drift.js';
import {
  normalizeQuickCollabVoteRecord,
  shouldAcceptQuickCollabVoteSnapshot,
  type QuickCollabVoteRecord,
} from '@shared/quick-collab-votes.js';
import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from './auth-scope.js';

export interface AdvisoryCouncilStoreScope {
  relayOrigin?: string | null;
  accountUserId?: string | null;
  serverId?: string | null;
}

const configByKey = new Map<string, AdvisoryCouncilConfig>();
const configListeners = new Map<string, Set<() => void>>();
const resetListeners = new Set<() => void>();

export function registerAdvisoryCouncilResetListener(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

const voteByKey = new Map<string, QuickCollabVoteRecord>();
const voteListeners = new Map<string, Set<() => void>>();

const driftAlertByKey = new Map<string, AdvisoryDriftAlertPayload>();
const driftAlertListeners = new Map<string, Set<() => void>>();

let cleanupRegistered = false;

function ensureCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    resetAdvisoryCouncilStore();
  });
}

function configKey(sessionName: string, scope?: AdvisoryCouncilStoreScope): string {
  const authKey = getCurrentAuthScopeKey(scope?.relayOrigin, scope?.accountUserId);
  const srv = scope?.serverId?.trim() ?? '';
  return `${authKey}\0${srv}\0${sessionName.trim()}`;
}

function voteKey(voteId: string, scope?: AdvisoryCouncilStoreScope): string {
  const authKey = getCurrentAuthScopeKey(scope?.relayOrigin, scope?.accountUserId);
  const srv = scope?.serverId?.trim() ?? '';
  return `${authKey}\0${srv}\0${voteId.trim()}`;
}

function driftAlertKey(alertId: string, scope?: AdvisoryCouncilStoreScope): string {
  const authKey = getCurrentAuthScopeKey(scope?.relayOrigin, scope?.accountUserId);
  const srv = scope?.serverId?.trim() ?? '';
  return `${authKey}\0${srv}\0${alertId.trim()}`;
}

function notify(map: Map<string, Set<() => void>>, key: string): void {
  const subs = map.get(key);
  if (!subs || subs.size === 0) return;
  for (const listener of [...subs]) listener();
}

export function resetAdvisoryCouncilStore(): void {
  const cfgKeys = [...configListeners.keys()];
  const vKeys = [...voteListeners.keys()];
  const dKeys = [...driftAlertListeners.keys()];
  configByKey.clear();
  voteByKey.clear();
  driftAlertByKey.clear();
  for (const listener of [...resetListeners]) listener();
  for (const key of cfgKeys) notify(configListeners, key);
  for (const key of vKeys) notify(voteListeners, key);
  for (const key of dKeys) notify(driftAlertListeners, key);
  notifyAllDriftListeners();
}

export function setAdvisoryCouncilConfig(
  sessionName: string,
  config: AdvisoryCouncilConfig | null | undefined,
  scope?: AdvisoryCouncilStoreScope,
): void {
  ensureCleanup();
  const cleanSession = sessionName.trim();
  if (!cleanSession) return;
  const key = configKey(cleanSession, scope);
  if (!config) {
    if (!configByKey.has(key)) return;
    configByKey.delete(key);
    notify(configListeners, key);
    return;
  }
  const normalized = normalizeAdvisoryCouncilConfig(config);
  if (!normalized) return;
  const prev = configByKey.get(key);
  if (prev && normalized.updatedAt < prev.updatedAt) return;
  configByKey.set(key, normalized);
  notify(configListeners, key);
}

export function getAdvisoryCouncilConfig(
  sessionName: string | null | undefined,
  scope?: AdvisoryCouncilStoreScope,
): AdvisoryCouncilConfig | null {
  ensureCleanup();
  if (!sessionName?.trim()) return null;
  return configByKey.get(configKey(sessionName, scope)) ?? null;
}

export function useAdvisoryCouncilConfig(
  sessionName: string | null | undefined,
  scope?: AdvisoryCouncilStoreScope,
): AdvisoryCouncilConfig | null {
  const relayOrigin = scope?.relayOrigin ?? null;
  const accountUserId = scope?.accountUserId;
  const serverId = scope?.serverId ?? null;
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!sessionName?.trim()) return undefined;
    ensureCleanup();
    const key = configKey(sessionName, { relayOrigin, accountUserId, serverId });
    let subs = configListeners.get(key);
    if (!subs) {
      subs = new Set();
      configListeners.set(key, subs);
    }
    const listener = () => {
      setTick((prev) => prev + 1);
    };
    subs.add(listener);
    return () => {
      subs?.delete(listener);
      if (subs && subs.size === 0) configListeners.delete(key);
    };
  }, [accountUserId, relayOrigin, serverId, sessionName]);

  // Read synchronously for the active scope so account/server switches never flash a stale snapshot.
  return getAdvisoryCouncilConfig(sessionName, { relayOrigin, accountUserId, serverId });
}

export function setAdvisoryCouncilVoteUpdate(
  vote: QuickCollabVoteRecord | null | undefined,
  scope?: AdvisoryCouncilStoreScope,
): void {
  ensureCleanup();
  if (!vote || typeof vote.id !== 'string' || !vote.id.trim()) return;
  const normalized = normalizeQuickCollabVoteRecord(vote);
  const resolvedScope: AdvisoryCouncilStoreScope = {
    ...scope,
    serverId: scope?.serverId ?? normalized.hostServerId,
  };
  const key = voteKey(normalized.id, resolvedScope);
  const existing = voteByKey.get(key);
  if (!shouldAcceptQuickCollabVoteSnapshot(existing, normalized)) return;
  voteByKey.set(key, normalized);
  notify(voteListeners, key);
}

export function getAdvisoryCouncilVoteUpdate(
  voteId: string | null | undefined,
  scope?: AdvisoryCouncilStoreScope,
): QuickCollabVoteRecord | null {
  ensureCleanup();
  if (!voteId?.trim()) return null;
  return voteByKey.get(voteKey(voteId, scope)) ?? null;
}

export function useAdvisoryCouncilVoteUpdate(
  voteId: string | undefined,
  scope?: AdvisoryCouncilStoreScope,
): QuickCollabVoteRecord | null {
  const relayOrigin = scope?.relayOrigin ?? null;
  const accountUserId = scope?.accountUserId;
  const serverId = scope?.serverId ?? null;
  const [liveVote, setLiveVote] = useState<QuickCollabVoteRecord | null>(() => (
    getAdvisoryCouncilVoteUpdate(voteId, { relayOrigin, accountUserId, serverId })
  ));

  useEffect(() => {
    const resolvedScope = { relayOrigin, accountUserId, serverId };
    setLiveVote(getAdvisoryCouncilVoteUpdate(voteId, resolvedScope));
    if (!voteId?.trim()) return undefined;
    ensureCleanup();
    const key = voteKey(voteId, resolvedScope);
    let subs = voteListeners.get(key);
    if (!subs) {
      subs = new Set();
      voteListeners.set(key, subs);
    }
    const listener = () => {
      setLiveVote(voteByKey.get(key) ?? null);
    };
    subs.add(listener);
    return () => {
      subs?.delete(listener);
      if (subs && subs.size === 0) voteListeners.delete(key);
    };
  }, [accountUserId, relayOrigin, serverId, voteId]);

  return liveVote;
}

export function __resetAdvisoryCouncilStoreForTests(): void {
  resetAdvisoryCouncilStore();
}

export function setAdvisoryCouncilDriftAlertUpdate(
  alert: AdvisoryDriftAlertPayload | null | undefined,
  scope?: AdvisoryCouncilStoreScope,
): void {
  ensureCleanup();
  const normalized = normalizeDriftAlertPayload(alert);
  if (!normalized) return;
  const key = driftAlertKey(normalized.alertId, scope);
  const prev = driftAlertByKey.get(key);
  if (prev?.acknowledged && !normalized.acknowledged) return;
  driftAlertByKey.set(key, normalized);
  notify(driftAlertListeners, key);
  notifyAllDriftListeners();
}

export function getAdvisoryCouncilDriftAlertUpdate(
  alertId: string | null | undefined,
  scope?: AdvisoryCouncilStoreScope,
): AdvisoryDriftAlertPayload | null {
  ensureCleanup();
  if (!alertId?.trim()) return null;
  return driftAlertByKey.get(driftAlertKey(alertId, scope)) ?? null;
}

export function listAdvisoryCouncilDriftAlerts(
  scope?: AdvisoryCouncilStoreScope,
): AdvisoryDriftAlertPayload[] {
  ensureCleanup();
  const authKey = getCurrentAuthScopeKey(scope?.relayOrigin, scope?.accountUserId);
  const prefix = `${authKey}\0`;
  const serverFilter = scope?.serverId?.trim() ?? '';
  const out: AdvisoryDriftAlertPayload[] = [];
  for (const [key, alert] of driftAlertByKey.entries()) {
    if (!key.startsWith(prefix)) continue;
    if (serverFilter) {
      const rest = key.slice(prefix.length);
      if (!rest.startsWith(`${serverFilter}\0`)) continue;
    }
    if (!alert.acknowledged && alert.acknowledgedAt == null) {
      out.push(alert);
    }
  }
  out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  return out;
}

const driftAllListeners = new Set<() => void>();

function notifyAllDriftListeners(): void {
  for (const listener of [...driftAllListeners]) listener();
}

export function useAdvisoryCouncilDriftAlerts(
  scope?: AdvisoryCouncilStoreScope,
): AdvisoryDriftAlertPayload[] {
  const relayOrigin = scope?.relayOrigin ?? null;
  const accountUserId = scope?.accountUserId;
  const serverId = scope?.serverId ?? null;
  const [alerts, setAlerts] = useState<AdvisoryDriftAlertPayload[]>(() =>
    listAdvisoryCouncilDriftAlerts({ relayOrigin, accountUserId, serverId }),
  );
  useEffect(() => {
    ensureCleanup();
    const sync = () => {
      setAlerts(listAdvisoryCouncilDriftAlerts({ relayOrigin, accountUserId, serverId }));
    };
    sync();
    driftAllListeners.add(sync);
    return () => {
      driftAllListeners.delete(sync);
    };
  }, [accountUserId, relayOrigin, serverId]);
  return alerts;
}

export function useAdvisoryCouncilDriftAlertUpdate(
  alertId: string | undefined,
  scope?: AdvisoryCouncilStoreScope,
): AdvisoryDriftAlertPayload | null {
  const relayOrigin = scope?.relayOrigin ?? null;
  const accountUserId = scope?.accountUserId;
  const serverId = scope?.serverId ?? null;
  const [liveAlert, setLiveAlert] = useState<AdvisoryDriftAlertPayload | null>(() => (
    getAdvisoryCouncilDriftAlertUpdate(alertId, { relayOrigin, accountUserId, serverId })
  ));

  useEffect(() => {
    const resolvedScope = { relayOrigin, accountUserId, serverId };
    setLiveAlert(getAdvisoryCouncilDriftAlertUpdate(alertId, resolvedScope));
    if (!alertId?.trim()) return undefined;
    ensureCleanup();
    const key = driftAlertKey(alertId, resolvedScope);
    let subs = driftAlertListeners.get(key);
    if (!subs) {
      subs = new Set();
      driftAlertListeners.set(key, subs);
    }
    const listener = () => {
      setLiveAlert(driftAlertByKey.get(key) ?? null);
    };
    subs.add(listener);
    return () => {
      subs?.delete(listener);
      if (subs && subs.size === 0) driftAlertListeners.delete(key);
    };
  }, [accountUserId, alertId, relayOrigin, serverId]);

  return liveAlert;
}
