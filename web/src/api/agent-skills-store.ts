import { useEffect, useState } from 'preact/hooks';
import {
  AGENT_SKILLS_ACTION,
  AGENT_SKILLS_ERROR,
  AGENT_SKILL_OP_PHASE,
  type AgentSkillActiveOp,
  type AgentSkillOpPhase,
  type AgentSkillsAction,
} from '@shared/agent-skills.js';
import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from '../stores/auth-scope.js';

export interface AgentSkillsRunResponseLike {
  ok: boolean;
  error?: string;
  output?: string;
  opId?: string;
}

export interface TrackedAgentSkillOp {
  opId: string;
  serverId: string;
  action: AgentSkillsAction;
  source?: string;
  names?: string[];
  targetKey: string;
  startedAt: number;
  phase?: AgentSkillOpPhase;
  downloadedBytes?: number;
  totalBytes?: number;
  progressPct?: number;
  cancelling?: boolean;
  localInFlight: boolean;
}

const serverOps = new Map<string, Map<string, TrackedAgentSkillOp>>();
const serverListeners = new Map<string, Set<(ops: TrackedAgentSkillOp[]) => void>>();
const serverRecentlyInstalled = new Map<string, Set<string>>();
const serverRecentlyInstalledListeners = new Map<string, Set<(keys: ReadonlySet<string>) => void>>();
const serverRefreshListeners = new Map<string, Set<() => void>>();
const EMPTY_OPS: TrackedAgentSkillOp[] = [];
const EMPTY_INSTALLED: ReadonlySet<string> = new Set();
let opSeq = 0;
let authCleanupRegistered = false;

export function clearAllAgentSkillsStores(): void {
  const opServers = Array.from(serverListeners.keys());
  const installedServers = Array.from(serverRecentlyInstalledListeners.keys());
  serverOps.clear();
  serverRecentlyInstalled.clear();
  for (const srv of opServers) {
    const listeners = serverListeners.get(srv);
    if (listeners) for (const listener of listeners) listener(EMPTY_OPS);
  }
  for (const srv of installedServers) {
    const listeners = serverRecentlyInstalledListeners.get(srv);
    if (listeners) for (const listener of listeners) listener(EMPTY_INSTALLED);
  }
}

function ensureAuthCleanup(): void {
  if (authCleanupRegistered) return;
  authCleanupRegistered = true;
  registerAuthScopedCleanup(clearAllAgentSkillsStores);
}

function scopedServerKey(serverId: string): string {
  ensureAuthCleanup();
  return `${getCurrentAuthScopeKey()}\0${serverId}`;
}

function nextOpId(): string {
  opSeq += 1;
  const uuid = typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : null;
  if (uuid) return `op_${uuid}`;
  return `op_${Date.now().toString(36)}_${opSeq}`;
}

export function getSkillInstallTargetKey(source: string, name?: string): string {
  const cleanSource = source.trim();
  const cleanName = name?.trim();
  return `${cleanSource}:${cleanName || '*'}`;
}

export function formatSkillElapsed(startedAt: number, now: number = Date.now()): string {
  const totalSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

export function isMatchingSkillOp(
  op: Pick<TrackedAgentSkillOp, 'source' | 'names' | 'targetKey'>,
  source: string,
  name?: string,
): boolean {
  const cleanSource = source.trim();
  const cleanName = name?.trim();
  if (!cleanSource) return false;
  if (cleanName) {
    if (op.targetKey === getSkillInstallTargetKey(cleanSource, cleanName)) return true;
    return op.source === cleanSource && (Boolean(op.names?.includes(cleanName)) || !op.names || op.names.length === 0);
  }
  if (op.targetKey === getSkillInstallTargetKey(cleanSource)) return true;
  return op.source === cleanSource && (!op.names || op.names.length === 0);
}

export function findMatchingSkillOp(
  ops: readonly TrackedAgentSkillOp[],
  source: string,
  name?: string,
): TrackedAgentSkillOp | undefined {
  return ops.find((op) => isMatchingSkillOp(op, source, name));
}

function getOpsSnapshot(serverId: string): TrackedAgentSkillOp[] {
  const map = serverOps.get(scopedServerKey(serverId));
  if (!map || map.size === 0) return EMPTY_OPS;
  return Array.from(map.values()).sort((a, b) => a.startedAt - b.startedAt);
}

function emitServerOps(serverId: string): void {
  const listeners = serverListeners.get(scopedServerKey(serverId));
  if (!listeners || listeners.size === 0) return;
  const snapshot = getOpsSnapshot(serverId);
  for (const listener of listeners) {
    listener(snapshot);
  }
}

export function getServerAgentSkillOps(serverId: string): TrackedAgentSkillOp[] {
  if (!serverId) return EMPTY_OPS;
  return getOpsSnapshot(serverId);
}

export function subscribeServerAgentSkillOps(
  serverId: string,
  listener: (ops: TrackedAgentSkillOp[]) => void,
): () => void {
  if (!serverId) {
    listener(EMPTY_OPS);
    return () => {};
  }
  const key = scopedServerKey(serverId);
  let listeners = serverListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    serverListeners.set(key, listeners);
  }
  listeners.add(listener);
  listener(getOpsSnapshot(serverId));
  return () => {
    const current = serverListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) serverListeners.delete(key);
  };
}

export function useServerAgentSkillOps(serverId: string): TrackedAgentSkillOp[] {
  const [ops, setOps] = useState<TrackedAgentSkillOp[]>(() => getServerAgentSkillOps(serverId));

  useEffect(() => {
    setOps(getServerAgentSkillOps(serverId));
    return subscribeServerAgentSkillOps(serverId, setOps);
  }, [serverId]);

  return ops;
}

function getInstalledSnapshot(serverId: string): ReadonlySet<string> {
  const set = serverRecentlyInstalled.get(scopedServerKey(serverId));
  return set && set.size > 0 ? new Set(set) : EMPTY_INSTALLED;
}

function emitInstalled(serverId: string): void {
  const listeners = serverRecentlyInstalledListeners.get(scopedServerKey(serverId));
  if (!listeners || listeners.size === 0) return;
  const snapshot = getInstalledSnapshot(serverId);
  for (const listener of listeners) {
    listener(snapshot);
  }
}

export function markServerSkillInstalled(serverId: string, targetKey: string): void {
  if (!serverId || !targetKey) return;
  const key = scopedServerKey(serverId);
  let set = serverRecentlyInstalled.get(key);
  if (!set) {
    set = new Set();
    serverRecentlyInstalled.set(key, set);
  }
  if (!set.has(targetKey)) {
    set.add(targetKey);
    emitInstalled(serverId);
  }
}

export function clearServerSkillsRecentlyInstalled(serverId: string): void {
  if (!serverId) return;
  if (serverRecentlyInstalled.delete(scopedServerKey(serverId))) {
    emitInstalled(serverId);
  }
}

export function useServerRecentlyInstalledSkills(serverId: string): ReadonlySet<string> {
  const [keys, setKeys] = useState<ReadonlySet<string>>(() => (serverId ? getInstalledSnapshot(serverId) : EMPTY_INSTALLED));

  useEffect(() => {
    if (!serverId) {
      setKeys(EMPTY_INSTALLED);
      return;
    }
    const key = scopedServerKey(serverId);
    let listeners = serverRecentlyInstalledListeners.get(key);
    if (!listeners) {
      listeners = new Set();
      serverRecentlyInstalledListeners.set(key, listeners);
    }
    listeners.add(setKeys);
    setKeys(getInstalledSnapshot(serverId));
    return () => {
      const current = serverRecentlyInstalledListeners.get(key);
      if (!current) return;
      current.delete(setKeys);
      if (current.size === 0) serverRecentlyInstalledListeners.delete(key);
    };
  }, [serverId]);

  return keys;
}

export function subscribeServerSkillRefresh(serverId: string, listener: () => void): () => void {
  if (!serverId) return () => {};
  const key = scopedServerKey(serverId);
  let listeners = serverRefreshListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    serverRefreshListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = serverRefreshListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) serverRefreshListeners.delete(key);
  };
}

function notifyServerSkillRefresh(serverId: string): void {
  const listeners = serverRefreshListeners.get(scopedServerKey(serverId));
  if (!listeners || listeners.size === 0) return;
  for (const listener of listeners) {
    listener();
  }
}

export function startTrackedAgentSkillInstall<T extends AgentSkillsRunResponseLike>(options: {
  serverId: string;
  source: string;
  name?: string;
  opId?: string;
  runFn: (
    serverId: string,
    request: { action: AgentSkillsAction; source?: string; names?: string[]; opId?: string },
  ) => Promise<T>;
  onFinish?: (result: T) => void;
}): Promise<T | null> {
  const cleanServerId = options.serverId.trim();
  const cleanSource = options.source.trim();
  const cleanName = options.name?.trim();
  if (!cleanServerId || !cleanSource) return Promise.resolve(null);

  const targetKey = getSkillInstallTargetKey(cleanSource, cleanName);
  const storeKey = scopedServerKey(cleanServerId);
  let ops = serverOps.get(storeKey);
  if (!ops) {
    ops = new Map();
    serverOps.set(storeKey, ops);
  }

  for (const existing of ops.values()) {
    if (existing.targetKey === targetKey && !existing.cancelling) {
      return Promise.resolve(null);
    }
  }

  const opId = options.opId?.trim() || nextOpId();
  const op: TrackedAgentSkillOp = {
    opId,
    serverId: cleanServerId,
    action: AGENT_SKILLS_ACTION.ADD,
    source: cleanSource,
    ...(cleanName ? { names: [cleanName] } : {}),
    targetKey,
    startedAt: Date.now(),
    phase: AGENT_SKILL_OP_PHASE.QUEUED,
    localInFlight: true,
  };
  ops.set(opId, op);
  emitServerOps(cleanServerId);

  return options
    .runFn(cleanServerId, {
      action: AGENT_SKILLS_ACTION.ADD,
      source: cleanSource,
      ...(cleanName ? { names: [cleanName] } : {}),
      opId,
    })
    .catch(
      () =>
        ({
          ok: false,
          error: AGENT_SKILLS_ERROR.DAEMON_OFFLINE,
          opId,
        }) as T,
    )
    .then((result) => {
      const current = serverOps.get(storeKey);
      if (current?.delete(opId)) {
        if (current.size === 0) serverOps.delete(storeKey);
        emitServerOps(cleanServerId);
      }
      if (result.ok) {
        markServerSkillInstalled(cleanServerId, targetKey);
        notifyServerSkillRefresh(cleanServerId);
      }
      options.onFinish?.(result);
      return result;
    });
}

export function syncServerAgentSkillOps(
  serverId: string,
  activeOps: readonly AgentSkillActiveOp[] | undefined,
): { remoteFinished: boolean } {
  if (!serverId || !Array.isArray(activeOps)) return { remoteFinished: false };

  const storeKey = scopedServerKey(serverId);
  const existing = serverOps.get(storeKey);
  const next = new Map<string, TrackedAgentSkillOp>();
  const now = Date.now();
  let remoteFinished = false;
  let changed = false;

  const byId = new Map<string, AgentSkillActiveOp>();
  for (const item of activeOps) {
    byId.set(item.opId, item);
  }

  if (existing) {
    for (const [opId, prev] of existing.entries()) {
      const remote = byId.get(opId);
      if (remote) {
        next.set(opId, {
          ...prev,
          action: remote.action,
          ...(remote.source ? { source: remote.source } : {}),
          ...(remote.names ? { names: remote.names } : {}),
          phase: remote.phase,
          downloadedBytes: remote.downloadedBytes,
          totalBytes: remote.totalBytes,
          progressPct: remote.progressPct,
          startedAt: prev.localInFlight ? prev.startedAt : Math.min(now, remote.startedAt),
        });
        if (
          prev.phase !== remote.phase
          || prev.progressPct !== remote.progressPct
          || prev.downloadedBytes !== remote.downloadedBytes
          || prev.totalBytes !== remote.totalBytes
        ) {
          changed = true;
        }
      } else if (prev.localInFlight) {
        next.set(opId, prev);
      } else {
        remoteFinished = true;
        changed = true;
      }
    }
  }

  for (const remote of activeOps) {
    if (next.has(remote.opId)) continue;
    const targetKey = getSkillInstallTargetKey(
      remote.source ?? '',
      remote.names?.length === 1 ? remote.names[0] : undefined,
    );
    next.set(remote.opId, {
      opId: remote.opId,
      serverId,
      action: remote.action,
      ...(remote.source ? { source: remote.source } : {}),
      ...(remote.names ? { names: remote.names } : {}),
      targetKey,
      startedAt: Math.min(now, remote.startedAt),
      phase: remote.phase,
      downloadedBytes: remote.downloadedBytes,
      totalBytes: remote.totalBytes,
      progressPct: remote.progressPct,
      localInFlight: false,
    });
    changed = true;
  }

  if (next.size === 0) {
    if (serverOps.delete(storeKey)) changed = true;
  } else {
    serverOps.set(storeKey, next);
  }

  if (changed) emitServerOps(serverId);
  return { remoteFinished };
}

export async function cancelTrackedAgentSkillOp(
  serverId: string,
  opId: string,
  cancelFn: (serverId: string, opId: string) => Promise<AgentSkillsRunResponseLike>,
): Promise<AgentSkillsRunResponseLike> {
  const storeKey = scopedServerKey(serverId);
  const ops = serverOps.get(storeKey);
  const existing = ops?.get(opId);
  if (existing && !existing.cancelling) {
    ops!.set(opId, { ...existing, cancelling: true });
    emitServerOps(serverId);
  }

  const res = await cancelFn(serverId, opId).catch(
    (): AgentSkillsRunResponseLike => ({ ok: false, error: AGENT_SKILLS_ERROR.DAEMON_OFFLINE, opId }),
  );
  const current = serverOps.get(storeKey);
  const latest = current?.get(opId);
  if (!latest) return res;

  if (res.ok) {
    current!.delete(opId);
    if (current!.size === 0) serverOps.delete(storeKey);
    emitServerOps(serverId);
  } else if (latest.cancelling) {
    current!.set(opId, { ...latest, cancelling: false });
    emitServerOps(serverId);
  }
  return res;
}

export function resetAgentSkillsStoreForTests(): void {
  serverOps.clear();
  serverListeners.clear();
  serverRecentlyInstalled.clear();
  serverRecentlyInstalledListeners.clear();
  serverRefreshListeners.clear();
  opSeq = 0;
}
