/**
 * Scoped Mini-Apps polling & action hook for `LocalWebPreviewPanel`.
 * Never writes into `App()` root state; polls only currently visible managed /
 * port-range bookmarks plus the open drawer's host, and fences stale responses
 * per server so late list replies can never overwrite lifecycle mutations.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { LocalPreviewBookmark } from '@shared/local-preview-bookmarks.js';
import {
  MINI_APPS_PORT_RANGE,
  type MiniAppLogsResponse,
  type MiniAppRecord,
  type MiniAppRuntimeStatus,
  type MiniAppSchemaResponse,
} from '@shared/mini-apps.js';
import { getExpectedUserId, subscribeAuthIdentityChange } from '../api.js';
import {
  downloadMiniAppBackup,
  fetchMiniAppLogs,
  fetchMiniAppSchemaApi,
  getMiniApp,
  listMiniApps,
  mapMiniAppErrorCode,
  miniAppPortKey,
  miniAppRecordKey,
  restartMiniApp,
  startMiniApp,
  stopMiniApp,
  uninstallMiniApp,
  type MiniAppUiErrorCode,
} from '../api/mini-apps.js';
import { canUseNativeFileShare, shareBlobOrDownload } from '../browser-download.js';
import type { PreviewServerOption } from '../components/LocalPreviewBookmarksView.js';

const POLL_INTERVAL_MS = 5_000;

export type MiniAppServerPollStatus = 'idle' | 'loading' | 'ok' | 'offline' | 'unsupported' | 'error';

export type MiniAppBackupExportResult =
  | { status: 'downloaded'; filename: string; sizeBytes: number }
  | { status: 'shared'; filename: string; sizeBytes: number }
  | { status: 'cancelled'; filename: string; sizeBytes: number }
  | { status: 'stale'; filename: string; sizeBytes: number }
  | { status: 'ready'; filename: string; sizeBytes: number; blob: Blob };

export interface UseMiniAppsOptions {
  /** Only currently visible bookmarks (filtered and empty when preview chrome hides cards). */
  bookmarks: LocalPreviewBookmark[];
  /** Optional serverId of the currently open management drawer. */
  activeDrawerServerId?: string | null;
  servers: PreviewServerOption[];
  enabled: boolean;
  onAfterUninstall?: () => void;
}

export interface UseMiniAppsResult {
  appsByKey: Record<string, MiniAppRecord>;
  appsByPortKey: Record<string, MiniAppRecord>;
  healthConfirmedByKey: Record<string, boolean>;
  serverStatusById: Record<string, MiniAppServerPollStatus>;
  busyByKey: Record<string, string | null>;
  errorByKey: Record<string, MiniAppUiErrorCode | null>;
  refresh: (serverId?: string) => Promise<void>;
  loadDetail: (serverId: string, appId: string) => Promise<MiniAppRecord | null>;
  start: (serverId: string, appId: string) => Promise<MiniAppRuntimeStatus | null>;
  stop: (serverId: string, appId: string) => Promise<MiniAppRuntimeStatus | null>;
  restart: (serverId: string, appId: string) => Promise<MiniAppRuntimeStatus | null>;
  uninstall: (serverId: string, appId: string, keepBookmark: boolean) => Promise<boolean>;
  loadLogs: (serverId: string, appId: string, lines?: number) => Promise<MiniAppLogsResponse>;
  loadSchema: (serverId: string, appId: string) => Promise<MiniAppSchemaResponse>;
  exportBackup: (serverId: string, appId: string) => Promise<MiniAppBackupExportResult>;
  clearError: (serverId: string, appId: string) => void;
}

function isRecordEqual(a: MiniAppRecord | undefined, b: MiniAppRecord): boolean {
  if (!a) return false;
  return (
    a.manifest.id === b.manifest.id
    && a.manifest.name === b.manifest.name
    && a.manifest.version === b.manifest.version
    && a.manifest.description === b.manifest.description
    && a.manifest.port === b.manifest.port
    && a.manifest.updatedAt === b.manifest.updatedAt
    && a.runtime.state === b.runtime.state
    && a.runtime.pid === b.runtime.pid
    && a.runtime.port === b.runtime.port
    && a.runtime.startedAt === b.runtime.startedAt
    && a.runtime.lastHealthyAt === b.runtime.lastHealthyAt
    && a.runtime.lastExitCode === b.runtime.lastExitCode
    && a.runtime.lastError === b.runtime.lastError
    && a.runtime.storage === b.runtime.storage
    && a.runtime.restartCountInWindow === b.runtime.restartCountInWindow
    && a.runtime.nextRetryAt === b.runtime.nextRetryAt
    && a.runtime.crashLogTail.length === b.runtime.crashLogTail.length
    && a.runtime.crashLogTail[a.runtime.crashLogTail.length - 1]
      === b.runtime.crashLogTail[b.runtime.crashLogTail.length - 1]
  );
}

function readAccountId(): string {
  try {
    const id = getExpectedUserId?.();
    return typeof id === 'string' ? id.trim() : '';
  } catch {
    return '';
  }
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { name?: unknown; message?: unknown };
  if (rec.name === 'AbortError') return true;
  return typeof rec.message === 'string' && /abort|cancel/i.test(rec.message);
}

function needsFreshGestureWebShare(): boolean {
  if (canUseNativeFileShare()) return false;
  return typeof navigator !== 'undefined' && typeof navigator.share === 'function';
}

export function useMiniApps({
  bookmarks,
  activeDrawerServerId = null,
  servers,
  enabled,
  onAfterUninstall,
}: UseMiniAppsOptions): UseMiniAppsResult {
  const [appsByKey, setAppsByKey] = useState<Record<string, MiniAppRecord>>({});
  const [appsByPortKey, setAppsByPortKey] = useState<Record<string, MiniAppRecord>>({});
  const [healthConfirmedByKey, setHealthConfirmedByKey] = useState<Record<string, boolean>>({});
  const [serverStatusById, setServerStatusById] = useState<Record<string, MiniAppServerPollStatus>>({});
  const [busyByKey, setBusyByKey] = useState<Record<string, string | null>>({});
  const [errorByKey, setErrorByKey] = useState<Record<string, MiniAppUiErrorCode | null>>({});

  const mountedRef = useRef(true);
  const accountIdRef = useRef(readAccountId());
  const inFlightRef = useRef<Set<string>>(new Set());
  const listAbortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const detailAbortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const backupAbortControllersRef = useRef<Set<AbortController>>(new Set());
  const listSeqRef = useRef<Map<string, number>>(new Map());
  const invalidationSeqRef = useRef<Map<string, number>>(new Map());
  const appDetailSeqRef = useRef<Map<string, number>>(new Map());
  const readClockRef = useRef<Map<string, number>>(new Map());
  const lastAcceptedListOrderRef = useRef<Map<string, number>>(new Map());
  const lastAcceptedAppOrderRef = useRef<Map<string, number>>(new Map());
  const lastReachabilityOrderRef = useRef<Map<string, number>>(new Map());
  const lastGlobalFailureOrderRef = useRef<Map<string, number>>(new Map());
  const prevTargetServerIdsRef = useRef<string[]>([]);
  const accountEpochRef = useRef(0);
  const unsupportedServersRef = useRef<Set<string>>(new Set());
  const onAfterUninstallRef = useRef(onAfterUninstall);
  onAfterUninstallRef.current = onAfterUninstall;

  const nextReadOrder = useCallback((serverId: string): number => {
    const next = (readClockRef.current.get(serverId) ?? 0) + 1;
    readClockRef.current.set(serverId, next);
    return next;
  }, []);

  const clearHealthConfirmedForServer = useCallback((serverId: string) => {
    const prefix = `${serverId}\0`;
    setHealthConfirmedByKey((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(prefix)) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const bumpListSeq = useCallback((serverId: string): number => {
    const next = (listSeqRef.current.get(serverId) ?? 0) + 1;
    listSeqRef.current.set(serverId, next);
    const prevCtrl = listAbortControllersRef.current.get(serverId);
    if (prevCtrl) {
      prevCtrl.abort();
      listAbortControllersRef.current.delete(serverId);
    }
    inFlightRef.current.delete(serverId);
    return next;
  }, []);

  const bumpAppDetailSeq = useCallback((serverId: string, appId: string): number => {
    const key = miniAppRecordKey(serverId, appId);
    const next = (appDetailSeqRef.current.get(key) ?? 0) + 1;
    appDetailSeqRef.current.set(key, next);
    const prevCtrl = detailAbortControllersRef.current.get(key);
    if (prevCtrl) {
      prevCtrl.abort();
      detailAbortControllersRef.current.delete(key);
    }
    return next;
  }, []);

  const invalidateServer = useCallback((serverId: string, clearFresh = true) => {
    const nextInv = (invalidationSeqRef.current.get(serverId) ?? 0) + 1;
    invalidationSeqRef.current.set(serverId, nextInv);
    bumpListSeq(serverId);
    const prefix = `${serverId}\0`;
    for (const [k, ctrl] of [...detailAbortControllersRef.current.entries()]) {
      if (k.startsWith(prefix)) {
        ctrl.abort();
        detailAbortControllersRef.current.delete(k);
        appDetailSeqRef.current.set(k, (appDetailSeqRef.current.get(k) ?? 0) + 1);
      }
    }
    if (clearFresh) {
      clearHealthConfirmedForServer(serverId);
    }
  }, [bumpListSeq, clearHealthConfirmedForServer]);

  const abortAllRequests = useCallback(() => {
    for (const ctrl of listAbortControllersRef.current.values()) ctrl.abort();
    listAbortControllersRef.current.clear();
    for (const ctrl of detailAbortControllersRef.current.values()) ctrl.abort();
    detailAbortControllersRef.current.clear();
    for (const ctrl of backupAbortControllersRef.current) ctrl.abort();
    backupAbortControllersRef.current.clear();
    inFlightRef.current.clear();
  }, []);

  const serverOnlineById = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const s of servers) {
      map.set(s.id, s.online !== false);
    }
    return map;
  }, [servers]);
  const serverOnlineByIdRef = useRef(serverOnlineById);
  serverOnlineByIdRef.current = serverOnlineById;

  // Collect all servers referenced by visible managed/port-range bookmarks or the open drawer.
  const referencedServerIds = useMemo(() => {
    const ids = new Set<string>();
    for (const bm of bookmarks) {
      if (!bm.serverId) continue;
      const inRange = bm.port >= MINI_APPS_PORT_RANGE.MIN && bm.port <= MINI_APPS_PORT_RANGE.MAX;
      if (bm.managedAppId || inRange) {
        ids.add(bm.serverId);
      }
    }
    if (activeDrawerServerId) {
      ids.add(activeDrawerServerId);
    }
    return [...ids].sort();
  }, [bookmarks, activeDrawerServerId]);

  const targetServerIds = useMemo(
    () => referencedServerIds.filter((id) => serverOnlineById.get(id) !== false),
    [referencedServerIds, serverOnlineById],
  );

  const referencedServerIdsKey = referencedServerIds.join('\0');
  const targetServerIdsKey = targetServerIds.join('\0');

  const applyReachabilityFailure = useCallback((
    serverId: string,
    order: number,
    nextStatus: 'offline' | 'unsupported' | 'error',
  ): boolean => {
    const lastReach = lastReachabilityOrderRef.current.get(serverId) ?? 0;
    if (order < lastReach) return false;
    lastReachabilityOrderRef.current.set(serverId, order);
    lastGlobalFailureOrderRef.current.set(
      serverId,
      Math.max(lastGlobalFailureOrderRef.current.get(serverId) ?? 0, order),
    );
    if (nextStatus === 'unsupported') {
      unsupportedServersRef.current.add(serverId);
    } else if (nextStatus === 'offline' || nextStatus === 'error') {
      // Keep unsupported sticky only when the latest verdict itself is unsupported.
      unsupportedServersRef.current.delete(serverId);
    }
    clearHealthConfirmedForServer(serverId);
    setServerStatusById((prev) => (prev[serverId] === nextStatus ? prev : { ...prev, [serverId]: nextStatus }));
    return true;
  }, [clearHealthConfirmedForServer]);

  // Immediately mark offline servers & cancel any in-flight list/detail requests when connectivity changes.
  useEffect(() => {
    const offlineIds = referencedServerIds.filter((id) => serverOnlineById.get(id) === false);
    if (offlineIds.length === 0) return;
    for (const id of offlineIds) {
      invalidateServer(id, true);
      const order = nextReadOrder(id);
      lastReachabilityOrderRef.current.set(id, order);
      lastGlobalFailureOrderRef.current.set(id, order);
    }
    setServerStatusById((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of offlineIds) {
        if (next[id] !== 'offline') {
          next[id] = 'offline';
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [referencedServerIdsKey, targetServerIdsKey, invalidateServer, nextReadOrder]);

  // Abort, invalidate, and downgrade stale 'ok' servers when they leave the active polling set.
  useEffect(() => {
    const currentSet = new Set(targetServerIds);
    const removed = prevTargetServerIdsRef.current.filter((id) => !currentSet.has(id));
    prevTargetServerIdsRef.current = targetServerIds;
    if (removed.length === 0) return;
    for (const id of removed) {
      invalidateServer(id, true);
    }
    setServerStatusById((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of removed) {
        if (next[id] === 'ok' || next[id] === 'loading') {
          next[id] = 'idle';
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetServerIdsKey, invalidateServer]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortAllRequests();
    };
  }, [abortAllRequests]);

  useEffect(() => {
    const unsubscribe = subscribeAuthIdentityChange(() => {
      const nextAccount = readAccountId();
      if (nextAccount !== accountIdRef.current) {
        accountIdRef.current = nextAccount;
        accountEpochRef.current += 1;
        abortAllRequests();
        listSeqRef.current.clear();
        invalidationSeqRef.current.clear();
        appDetailSeqRef.current.clear();
        readClockRef.current.clear();
        lastAcceptedListOrderRef.current.clear();
        lastAcceptedAppOrderRef.current.clear();
        lastReachabilityOrderRef.current.clear();
        lastGlobalFailureOrderRef.current.clear();
        unsupportedServersRef.current.clear();
        setAppsByKey({});
        setAppsByPortKey({});
        setHealthConfirmedByKey({});
        setServerStatusById({});
        setBusyByKey({});
        setErrorByKey({});
      }
    });
    return unsubscribe;
  }, [abortAllRequests]);

  const applyServerList = useCallback((serverId: string, records: MiniAppRecord[], readOrder: number) => {
    const lastListOrder = lastAcceptedListOrderRef.current.get(serverId) ?? 0;
    const lastGlobalFail = lastGlobalFailureOrderRef.current.get(serverId) ?? 0;
    if (readOrder < lastListOrder || readOrder < lastGlobalFail) return false;
    lastAcceptedListOrderRef.current.set(serverId, readOrder);
    lastReachabilityOrderRef.current.set(
      serverId,
      Math.max(lastReachabilityOrderRef.current.get(serverId) ?? 0, readOrder),
    );

    const prefix = `${serverId}\0`;
    const recordById = new Map<string, MiniAppRecord>();
    const acceptedAppIds = new Set<string>();
    const protectedAppIds = new Set<string>();

    for (const rec of records) {
      const appId = rec.manifest.id;
      const key = miniAppRecordKey(serverId, appId);
      recordById.set(appId, rec);
      const lastAppOrder = lastAcceptedAppOrderRef.current.get(key) ?? 0;
      if (readOrder >= lastAppOrder) {
        acceptedAppIds.add(appId);
        lastAcceptedAppOrderRef.current.set(key, readOrder);
      } else {
        protectedAppIds.add(appId);
      }
    }
    // Also protect any app currently cached/removed with a newer per-app order than this list read.
    for (const [k, appOrder] of lastAcceptedAppOrderRef.current.entries()) {
      if (!k.startsWith(prefix)) continue;
      const appId = k.slice(prefix.length);
      if (!recordById.has(appId) && readOrder < appOrder) {
        protectedAppIds.add(appId);
      }
    }

    const mergedById = new Map<string, MiniAppRecord>();
    const keptExistingIds = new Set<string>();

    setAppsByKey((prev) => {
      let changed = false;
      const next: Record<string, MiniAppRecord> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (!k.startsWith(prefix)) {
          next[k] = v;
          continue;
        }
        const appId = v.manifest.id;
        // Preserve entries whose state was updated by a newer detail/mutation than this list read.
        if (protectedAppIds.has(appId)) {
          next[k] = v;
          mergedById.set(appId, v);
          keptExistingIds.add(appId);
        } else if (!recordById.has(appId)) {
          changed = true;
        }
      }
      for (const rec of records) {
        const appId = rec.manifest.id;
        if (protectedAppIds.has(appId)) {
          if (!prev[miniAppRecordKey(serverId, appId)]) {
            // Protected because a newer uninstall removed this app; do not resurrect it from an older list.
            continue;
          }
          continue;
        }
        const key = miniAppRecordKey(serverId, appId);
        const existing = prev[key];
        const sameManifest = Boolean(existing && existing.manifest.updatedAt === rec.manifest.updatedAt);
        // Preserve full description independently of crash logs for the same manifest revision.
        const keepDescription = Boolean(
          sameManifest
          && existing!.manifest.description.length > rec.manifest.description.length,
        );
        const keepCrashTail = Boolean(
          existing
          && rec.runtime.crashLogTail.length === 0
          && existing.runtime.crashLogTail.length > 0
          && rec.runtime.state === existing.runtime.state
          && rec.runtime.lastExitCode === existing.runtime.lastExitCode
          && rec.runtime.startedAt === existing.runtime.startedAt,
        );
        const keepStorage = Boolean(
          existing
          && rec.runtime.storage == null
          && existing.runtime.storage != null
          && rec.runtime.state === existing.runtime.state
          && rec.runtime.startedAt === existing.runtime.startedAt,
        );
        const merged: MiniAppRecord = (keepDescription || keepCrashTail || keepStorage)
          ? {
              manifest: keepDescription
                ? { ...rec.manifest, description: existing!.manifest.description }
                : rec.manifest,
              runtime: (keepCrashTail || keepStorage)
                ? {
                    ...rec.runtime,
                    ...(keepCrashTail ? { crashLogTail: existing!.runtime.crashLogTail } : {}),
                    ...(keepStorage ? { storage: existing!.runtime.storage } : {}),
                  }
                : rec.runtime,
            }
          : rec;
        mergedById.set(appId, merged);
        if (isRecordEqual(existing, merged)) {
          next[key] = existing!;
        } else {
          next[key] = merged;
          changed = true;
        }
      }
      if (!changed) {
        const prevKeys = Object.keys(prev).filter((k) => k.startsWith(prefix)).length;
        const nextKeys = Object.keys(next).filter((k) => k.startsWith(prefix)).length;
        if (prevKeys !== nextKeys) changed = true;
      }
      return changed ? next : prev;
    });

    setAppsByPortKey((prev) => {
      const next: Record<string, MiniAppRecord> = {};
      const portPrefix = `${serverId}\0:`;
      const protectedPortKeys = new Set<string>();
      for (const [k, v] of Object.entries(prev)) {
        if (!k.startsWith(portPrefix)) {
          next[k] = v;
          continue;
        }
        // Keep port index entries belonging to apps protected by a newer detail/mutation.
        if (protectedAppIds.has(v.manifest.id)) {
          next[k] = v;
          protectedPortKeys.add(k);
        }
      }
      for (const appId of acceptedAppIds) {
        const merged = mergedById.get(appId) ?? recordById.get(appId);
        if (!merged) continue;
        const port = merged.runtime.port ?? merged.manifest.port;
        if (typeof port !== 'number') continue;
        const pKey = miniAppPortKey(serverId, port);
        if (protectedPortKeys.has(pKey)) continue;
        const existing = prev[pKey];
        next[pKey] = isRecordEqual(existing, merged) ? existing! : merged;
      }
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(next);
      if (prevKeys.length !== nextKeys.length) return next;
      for (const k of nextKeys) {
        if (prev[k] !== next[k]) return next;
      }
      return prev;
    });

    setHealthConfirmedByKey((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (!k.startsWith(prefix)) {
          next[k] = v;
          continue;
        }
        const appId = k.slice(prefix.length);
        if (acceptedAppIds.has(appId) || (protectedAppIds.has(appId) && v) || keptExistingIds.has(appId)) {
          next[k] = v;
        } else {
          changed = true;
        }
      }
      for (const appId of acceptedAppIds) {
        const key = miniAppRecordKey(serverId, appId);
        next[key] = true;
        if (!prev[key]) changed = true;
      }
      return changed ? next : prev;
    });

    return true;
  }, []);

  const mergeSingleRecord = useCallback((serverId: string, record: MiniAppRecord) => {
    const key = miniAppRecordKey(serverId, record.manifest.id);
    const portPrefix = `${serverId}\0:`;
    setAppsByKey((prev) => {
      const existing = prev[key];
      return isRecordEqual(existing, record) ? prev : { ...prev, [key]: record };
    });
    const port = record.runtime.port ?? record.manifest.port;
    setAppsByPortKey((prev) => {
      let changed = false;
      const next: Record<string, MiniAppRecord> = {};
      const targetPortKey = typeof port === 'number' ? miniAppPortKey(serverId, port) : null;
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(portPrefix) && v.manifest.id === record.manifest.id && k !== targetPortKey) {
          changed = true;
          continue;
        }
        next[k] = v;
      }
      if (targetPortKey) {
        const existing = prev[targetPortKey];
        if (!isRecordEqual(existing, record)) {
          next[targetPortKey] = record;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setHealthConfirmedByKey((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  }, []);

  const fetchOneServer = useCallback(async (serverId: string, force = false) => {
    if (!serverId) return;
    if (serverOnlineByIdRef.current.get(serverId) === false) {
      invalidateServer(serverId, true);
      setServerStatusById((prev) => (prev[serverId] === 'offline' ? prev : { ...prev, [serverId]: 'offline' }));
      return;
    }
    if (!force && unsupportedServersRef.current.has(serverId)) return;
    if (!force && inFlightRef.current.has(serverId)) return;

    const seq = bumpListSeq(serverId);
    const readOrder = nextReadOrder(serverId);
    const epoch = accountEpochRef.current;
    const ctrl = new AbortController();
    inFlightRef.current.add(serverId);
    listAbortControllersRef.current.set(serverId, ctrl);
    let enteredLoading = false;
    setServerStatusById((prev) => {
      if (!prev[serverId] || prev[serverId] === 'idle' || prev[serverId] === 'offline') {
        enteredLoading = true;
        return { ...prev, [serverId]: 'loading' };
      }
      return prev;
    });
    if (enteredLoading) {
      clearHealthConfirmedForServer(serverId);
    }

    try {
      const records = await listMiniApps(serverId, ctrl.signal);
      if (
        !mountedRef.current
        || epoch !== accountEpochRef.current
        || listSeqRef.current.get(serverId) !== seq
      ) {
        return;
      }
      const applied = applyServerList(serverId, records, readOrder);
      if (!applied) return;
      unsupportedServersRef.current.delete(serverId);
      setServerStatusById((prev) => (prev[serverId] === 'ok' ? prev : { ...prev, [serverId]: 'ok' }));
    } catch (err) {
      if (
        !mountedRef.current
        || epoch !== accountEpochRef.current
        || listSeqRef.current.get(serverId) !== seq
        || ctrl.signal.aborted
        || readOrder < (lastAcceptedListOrderRef.current.get(serverId) ?? 0)
      ) {
        return;
      }
      const code = mapMiniAppErrorCode(err);
      const nextStatus: MiniAppServerPollStatus = code === 'unsupported'
        ? 'unsupported'
        : code === 'daemon_offline'
          ? 'offline'
          : 'error';
      if (!applyReachabilityFailure(serverId, readOrder, nextStatus)) return;
      lastAcceptedListOrderRef.current.set(
        serverId,
        Math.max(lastAcceptedListOrderRef.current.get(serverId) ?? 0, readOrder),
      );
    } finally {
      if (listSeqRef.current.get(serverId) === seq) {
        inFlightRef.current.delete(serverId);
        if (listAbortControllersRef.current.get(serverId) === ctrl) {
          listAbortControllersRef.current.delete(serverId);
        }
      }
    }
  }, [applyReachabilityFailure, applyServerList, bumpListSeq, clearHealthConfirmedForServer, invalidateServer, nextReadOrder]);

  const refresh = useCallback(async (serverId?: string) => {
    if (serverId) {
      await fetchOneServer(serverId, true);
      return;
    }
    await Promise.all(targetServerIds.map((id) => fetchOneServer(id, true)));
  }, [fetchOneServer, targetServerIds]);

  const loadDetail = useCallback(async (serverId: string, appId: string): Promise<MiniAppRecord | null> => {
    if (!serverId || !appId || serverOnlineByIdRef.current.get(serverId) === false) return null;
    const key = miniAppRecordKey(serverId, appId);
    const epoch = accountEpochRef.current;
    const invSeq = invalidationSeqRef.current.get(serverId) ?? 0;
    const appSeq = bumpAppDetailSeq(serverId, appId);
    const readOrder = nextReadOrder(serverId);
    const ctrl = new AbortController();
    detailAbortControllersRef.current.set(key, ctrl);

    const isStillValid = () => (
      mountedRef.current
      && epoch === accountEpochRef.current
      && (invalidationSeqRef.current.get(serverId) ?? 0) === invSeq
      && appDetailSeqRef.current.get(key) === appSeq
      && !ctrl.signal.aborted
    );

    const isOrderFresh = () => {
      const minOrder = Math.max(
        lastAcceptedListOrderRef.current.get(serverId) ?? 0,
        lastAcceptedAppOrderRef.current.get(key) ?? 0,
        lastGlobalFailureOrderRef.current.get(serverId) ?? 0,
      );
      return readOrder >= minOrder;
    };

    try {
      const record = await getMiniApp(serverId, appId, ctrl.signal);
      if (!isStillValid()) return null;
      if (!isOrderFresh()) {
        // Reject stale health/runtime/existence/port/reachability writes; only supplement longer description if not globally failed.
        if (readOrder >= (lastGlobalFailureOrderRef.current.get(serverId) ?? 0)) {
          setAppsByKey((prev) => {
            const existing = prev[key];
            if (
              !existing
              || existing.manifest.updatedAt !== record.manifest.updatedAt
              || record.manifest.description.length <= existing.manifest.description.length
            ) {
              return prev;
            }
            return {
              ...prev,
              [key]: {
                manifest: { ...existing.manifest, description: record.manifest.description },
                runtime: existing.runtime,
              },
            };
          });
        }
        return null;
      }
      lastAcceptedAppOrderRef.current.set(key, readOrder);
      lastReachabilityOrderRef.current.set(
        serverId,
        Math.max(lastReachabilityOrderRef.current.get(serverId) ?? 0, readOrder),
      );
      unsupportedServersRef.current.delete(serverId);
      // Single-app recovery moves a failed server to 'loading' so only this app is confirmed while peers remain unknown.
      setServerStatusById((prev) => (
        prev[serverId] === 'offline' || prev[serverId] === 'unsupported' || prev[serverId] === 'error'
          ? { ...prev, [serverId]: 'loading' }
          : prev
      ));
      mergeSingleRecord(serverId, record);
      return record;
    } catch (err) {
      if (!isStillValid() || readOrder < (lastReachabilityOrderRef.current.get(serverId) ?? 0)) return null;
      const code = mapMiniAppErrorCode(err);
      if (code === 'daemon_offline' || code === 'unsupported') {
        applyReachabilityFailure(serverId, readOrder, code === 'daemon_offline' ? 'offline' : 'unsupported');
      }
      return null;
    } finally {
      if (detailAbortControllersRef.current.get(key) === ctrl) {
        detailAbortControllersRef.current.delete(key);
      }
    }
  }, [applyReachabilityFailure, bumpAppDetailSeq, mergeSingleRecord, nextReadOrder]);

  useEffect(() => {
    if (!enabled || targetServerIds.length === 0) return;

    const pollIfVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      for (const id of targetServerIds) {
        void fetchOneServer(id);
      }
    };

    pollIfVisible();
    const timer = setInterval(pollIfVisible, POLL_INTERVAL_MS);

    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        pollIfVisible();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }

    return () => {
      clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, targetServerIdsKey, fetchOneServer]);

  const updateSingleRuntime = useCallback((serverId: string, runtime: MiniAppRuntimeStatus) => {
    const key = miniAppRecordKey(serverId, runtime.id);
    const portPrefix = `${serverId}\0:`;
    let updatedRecord: MiniAppRecord | null = null;
    setAppsByKey((prev) => {
      const existing = prev[key];
      if (!existing) return prev;
      const updated: MiniAppRecord = { ...existing, runtime };
      updatedRecord = updated;
      return isRecordEqual(existing, updated) ? prev : { ...prev, [key]: updated };
    });
    setAppsByPortKey((prev) => {
      let changed = false;
      const next: Record<string, MiniAppRecord> = {};
      const targetPortKey = runtime.port !== null ? miniAppPortKey(serverId, runtime.port) : null;
      let existingForApp: MiniAppRecord | null = null;
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(portPrefix) && v.manifest.id === runtime.id) {
          existingForApp = v;
          if (k !== targetPortKey) {
            changed = true;
            continue;
          }
        }
        next[k] = v;
      }
      if (targetPortKey) {
        const base = updatedRecord ?? existingForApp;
        if (base) {
          const updated: MiniAppRecord = { ...base, runtime };
          if (!isRecordEqual(prev[targetPortKey], updated)) {
            next[targetPortKey] = updated;
            changed = true;
          }
        }
      }
      return changed ? next : prev;
    });
    setHealthConfirmedByKey((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  }, []);

  const clearError = useCallback((serverId: string, appId: string) => {
    const key = miniAppRecordKey(serverId, appId);
    setErrorByKey((prev) => (prev[key] ? { ...prev, [key]: null } : prev));
  }, []);

  const runLifecycleAction = useCallback(async (
    serverId: string,
    appId: string,
    actionName: string,
    fn: () => Promise<MiniAppRuntimeStatus>,
  ): Promise<MiniAppRuntimeStatus | null> => {
    const key = miniAppRecordKey(serverId, appId);
    const epoch = accountEpochRef.current;
    // Invalidate any in-flight list polls on this server and detail requests for this app.
    bumpListSeq(serverId);
    bumpAppDetailSeq(serverId, appId);
    const actionInvSeq = invalidationSeqRef.current.get(serverId) ?? 0;
    const actionStartOrder = nextReadOrder(serverId);
    setBusyByKey((prev) => ({ ...prev, [key]: actionName }));
    setErrorByKey((prev) => ({ ...prev, [key]: null }));
    try {
      const runtime = await fn();
      if (!mountedRef.current || epoch !== accountEpochRef.current) return null;
      const isStaleCycle = (invalidationSeqRef.current.get(serverId) ?? 0) !== actionInvSeq;
      const isStaleFailure = actionStartOrder < (lastGlobalFailureOrderRef.current.get(serverId) ?? 0);
      if (isStaleCycle || isStaleFailure) {
        // Keep the action return value, but never cancel newer reads or restore green/clear unsupported over a newer failure or cycle change.
        return runtime;
      }
      bumpListSeq(serverId);
      bumpAppDetailSeq(serverId, appId);
      const settledOrder = nextReadOrder(serverId);
      lastAcceptedAppOrderRef.current.set(key, settledOrder);
      lastReachabilityOrderRef.current.set(
        serverId,
        Math.max(lastReachabilityOrderRef.current.get(serverId) ?? 0, settledOrder),
      );
      unsupportedServersRef.current.delete(serverId);
      setServerStatusById((prev) => (
        prev[serverId] === 'offline' || prev[serverId] === 'unsupported' || prev[serverId] === 'error'
          ? { ...prev, [serverId]: 'loading' }
          : prev
      ));
      updateSingleRuntime(serverId, runtime);
      return runtime;
    } catch (err) {
      if (!mountedRef.current || epoch !== accountEpochRef.current) return null;
      const code = mapMiniAppErrorCode(err);
      setErrorByKey((prev) => ({ ...prev, [key]: code }));
      if (
        (code === 'daemon_offline' || code === 'unsupported')
        && (invalidationSeqRef.current.get(serverId) ?? 0) === actionInvSeq
      ) {
        applyReachabilityFailure(serverId, actionStartOrder, code === 'daemon_offline' ? 'offline' : 'unsupported');
      }
      return null;
    } finally {
      if (mountedRef.current && epoch === accountEpochRef.current) {
        setBusyByKey((prev) => ({ ...prev, [key]: null }));
      }
    }
  }, [applyReachabilityFailure, bumpAppDetailSeq, bumpListSeq, nextReadOrder, updateSingleRuntime]);

  const start = useCallback((serverId: string, appId: string) => (
    runLifecycleAction(serverId, appId, 'start', () => startMiniApp(serverId, appId))
  ), [runLifecycleAction]);

  const stop = useCallback((serverId: string, appId: string) => (
    runLifecycleAction(serverId, appId, 'stop', () => stopMiniApp(serverId, appId))
  ), [runLifecycleAction]);

  const restart = useCallback((serverId: string, appId: string) => (
    runLifecycleAction(serverId, appId, 'restart', () => restartMiniApp(serverId, appId))
  ), [runLifecycleAction]);

  const uninstall = useCallback(async (
    serverId: string,
    appId: string,
    keepBookmark: boolean,
  ): Promise<boolean> => {
    const key = miniAppRecordKey(serverId, appId);
    const epoch = accountEpochRef.current;
    bumpListSeq(serverId);
    bumpAppDetailSeq(serverId, appId);
    const actionInvSeq = invalidationSeqRef.current.get(serverId) ?? 0;
    const actionStartOrder = nextReadOrder(serverId);
    setBusyByKey((prev) => ({ ...prev, [key]: 'uninstall' }));
    setErrorByKey((prev) => ({ ...prev, [key]: null }));
    try {
      await uninstallMiniApp(serverId, appId, keepBookmark);
      if (!mountedRef.current || epoch !== accountEpochRef.current) return false;
      const isStaleCycle = (invalidationSeqRef.current.get(serverId) ?? 0) !== actionInvSeq;
      const isStaleFailure = actionStartOrder < (lastGlobalFailureOrderRef.current.get(serverId) ?? 0);
      if (!isStaleCycle && !isStaleFailure) {
        bumpListSeq(serverId);
        bumpAppDetailSeq(serverId, appId);
      }
      lastAcceptedAppOrderRef.current.set(key, nextReadOrder(serverId));
      setAppsByKey((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      setAppsByPortKey((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const [k, v] of Object.entries(prev)) {
          if (k.startsWith(`${serverId}\0:`) && v.manifest.id === appId) {
            delete next[k];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setHealthConfirmedByKey((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      onAfterUninstallRef.current?.();
      return true;
    } catch (err) {
      if (!mountedRef.current || epoch !== accountEpochRef.current) return false;
      setErrorByKey((prev) => ({ ...prev, [key]: mapMiniAppErrorCode(err) }));
      return false;
    } finally {
      if (mountedRef.current && epoch === accountEpochRef.current) {
        setBusyByKey((prev) => ({ ...prev, [key]: null }));
      }
    }
  }, [bumpAppDetailSeq, bumpListSeq, nextReadOrder]);

  const loadLogs = useCallback((serverId: string, appId: string, lines?: number) => (
    fetchMiniAppLogs(serverId, appId, lines)
  ), []);

  const loadSchema = useCallback((serverId: string, appId: string) => (
    fetchMiniAppSchemaApi(serverId, appId)
  ), []);

  const exportBackup = useCallback(async (
    serverId: string,
    appId: string,
  ): Promise<MiniAppBackupExportResult> => {
    const key = miniAppRecordKey(serverId, appId);
    const epoch = accountEpochRef.current;
    const startedAccount = readAccountId();
    const ctrl = new AbortController();
    backupAbortControllersRef.current.add(ctrl);
    setBusyByKey((prev) => ({ ...prev, [key]: 'backup' }));
    setErrorByKey((prev) => ({ ...prev, [key]: null }));

    const isStillValid = () => (
      mountedRef.current
      && epoch === accountEpochRef.current
      && !ctrl.signal.aborted
      && readAccountId() === startedAccount
    );

    try {
      const result = await downloadMiniAppBackup(serverId, appId, ctrl.signal);
      if (!isStillValid()) {
        return { status: 'stale', filename: '', sizeBytes: 0 };
      }
      if (needsFreshGestureWebShare()) {
        return {
          status: 'ready',
          filename: result.filename,
          sizeBytes: result.sizeBytes,
          blob: result.blob,
        };
      }
      try {
        const delivery = await shareBlobOrDownload(result.blob, result.filename);
        if (!isStillValid()) {
          return { status: 'stale', filename: '', sizeBytes: 0 };
        }
        return {
          status: delivery,
          filename: result.filename,
          sizeBytes: result.sizeBytes,
        };
      } catch (shareErr) {
        if (!isStillValid()) {
          return { status: 'stale', filename: '', sizeBytes: 0 };
        }
        if (isAbortLikeError(shareErr)) {
          return {
            status: 'cancelled',
            filename: result.filename,
            sizeBytes: result.sizeBytes,
          };
        }
        throw shareErr;
      }
    } catch (err) {
      if (!isStillValid()) {
        return { status: 'stale', filename: '', sizeBytes: 0 };
      }
      setErrorByKey((prev) => ({ ...prev, [key]: mapMiniAppErrorCode(err) }));
      throw err;
    } finally {
      backupAbortControllersRef.current.delete(ctrl);
      if (mountedRef.current && epoch === accountEpochRef.current) {
        setBusyByKey((prev) => ({ ...prev, [key]: null }));
      }
    }
  }, []);

  return {
    appsByKey,
    appsByPortKey,
    healthConfirmedByKey,
    serverStatusById,
    busyByKey,
    errorByKey,
    refresh,
    loadDetail,
    start,
    stop,
    restart,
    uninstall,
    loadLogs,
    loadSchema,
    exportBackup,
    clearError,
  };
}
