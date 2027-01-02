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
  const [serverStatusById, setServerStatusById] = useState<Record<string, MiniAppServerPollStatus>>({});
  const [busyByKey, setBusyByKey] = useState<Record<string, string | null>>({});
  const [errorByKey, setErrorByKey] = useState<Record<string, MiniAppUiErrorCode | null>>({});
  const [accountId, setAccountId] = useState(() => readAccountId());

  const mountedRef = useRef(true);
  const inFlightRef = useRef<Set<string>>(new Set());
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const serverSeqRef = useRef<Map<string, number>>(new Map());
  const accountEpochRef = useRef(0);
  const unsupportedServersRef = useRef<Set<string>>(new Set());
  const onAfterUninstallRef = useRef(onAfterUninstall);
  onAfterUninstallRef.current = onAfterUninstall;

  const bumpServerSeq = useCallback((serverId: string): number => {
    const next = (serverSeqRef.current.get(serverId) ?? 0) + 1;
    serverSeqRef.current.set(serverId, next);
    const prevCtrl = abortControllersRef.current.get(serverId);
    if (prevCtrl) {
      prevCtrl.abort();
      abortControllersRef.current.delete(serverId);
    }
    inFlightRef.current.delete(serverId);
    return next;
  }, []);

  const serverOnlineById = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const s of servers) {
      map.set(s.id, s.online !== false);
    }
    return map;
  }, [servers]);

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

  // Immediately mark offline servers & cancel any in-flight list requests when connectivity changes.
  useEffect(() => {
    const offlineIds = referencedServerIds.filter((id) => serverOnlineById.get(id) === false);
    if (offlineIds.length === 0) return;
    for (const id of offlineIds) {
      bumpServerSeq(id);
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
  }, [referencedServerIdsKey, targetServerIdsKey, bumpServerSeq]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const ctrl of abortControllersRef.current.values()) {
        ctrl.abort();
      }
      abortControllersRef.current.clear();
      inFlightRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeAuthIdentityChange(() => {
      const nextAccount = readAccountId();
      if (nextAccount !== accountId) {
        accountEpochRef.current += 1;
        for (const ctrl of abortControllersRef.current.values()) {
          ctrl.abort();
        }
        abortControllersRef.current.clear();
        inFlightRef.current.clear();
        serverSeqRef.current.clear();
        unsupportedServersRef.current.clear();
        setAccountId(nextAccount);
        setAppsByKey({});
        setAppsByPortKey({});
        setServerStatusById({});
        setBusyByKey({});
        setErrorByKey({});
      }
    });
    return unsubscribe;
  }, [accountId]);

  const applyServerList = useCallback((serverId: string, records: MiniAppRecord[]) => {
    setAppsByKey((prev) => {
      let changed = false;
      const next: Record<string, MiniAppRecord> = {};
      const prefix = `${serverId}\0`;
      for (const [k, v] of Object.entries(prev)) {
        if (!k.startsWith(prefix)) {
          next[k] = v;
        }
      }
      for (const rec of records) {
        const key = miniAppRecordKey(serverId, rec.manifest.id);
        const existing = prev[key];
        // Preserve richer GET detail fields (crashLogTail / full description) when list projection omits them.
        const merged: MiniAppRecord = existing
          && rec.runtime.crashLogTail.length === 0
          && existing.runtime.crashLogTail.length > 0
          && rec.runtime.state === existing.runtime.state
          && rec.runtime.lastExitCode === existing.runtime.lastExitCode
          && rec.runtime.startedAt === existing.runtime.startedAt
          ? {
              manifest: {
                ...rec.manifest,
                description: existing.manifest.description.length > rec.manifest.description.length
                  ? existing.manifest.description
                  : rec.manifest.description,
              },
              runtime: {
                ...rec.runtime,
                crashLogTail: existing.runtime.crashLogTail,
                storage: rec.runtime.storage ?? existing.runtime.storage,
              },
            }
          : rec;
        if (isRecordEqual(existing, merged)) {
          next[key] = existing!;
        } else {
          next[key] = merged;
          changed = true;
        }
      }
      const prevServerCount = Object.keys(prev).filter((k) => k.startsWith(prefix)).length;
      if (records.length !== prevServerCount) changed = true;
      return changed ? next : prev;
    });

    setAppsByPortKey((prev) => {
      let changed = false;
      const next: Record<string, MiniAppRecord> = {};
      const prefix = `${serverId}\0:`;
      for (const [k, v] of Object.entries(prev)) {
        if (!k.startsWith(prefix)) {
          next[k] = v;
        }
      }
      let nextCount = 0;
      for (const rec of records) {
        const port = rec.runtime.port ?? rec.manifest.port;
        if (typeof port !== 'number') continue;
        const pKey = miniAppPortKey(serverId, port);
        const existing = prev[pKey];
        if (isRecordEqual(existing, rec)) {
          next[pKey] = existing!;
        } else {
          next[pKey] = rec;
          changed = true;
        }
        nextCount += 1;
      }
      const prevServerCount = Object.keys(prev).filter((k) => k.startsWith(prefix)).length;
      if (nextCount !== prevServerCount) changed = true;
      return changed ? next : prev;
    });
  }, []);

  const mergeSingleRecord = useCallback((serverId: string, record: MiniAppRecord) => {
    const key = miniAppRecordKey(serverId, record.manifest.id);
    setAppsByKey((prev) => {
      const existing = prev[key];
      return isRecordEqual(existing, record) ? prev : { ...prev, [key]: record };
    });
    const port = record.runtime.port ?? record.manifest.port;
    if (typeof port === 'number') {
      const pKey = miniAppPortKey(serverId, port);
      setAppsByPortKey((prev) => {
        const existing = prev[pKey];
        return isRecordEqual(existing, record) ? prev : { ...prev, [pKey]: record };
      });
    }
  }, []);

  const fetchOneServer = useCallback(async (serverId: string, force = false) => {
    if (!serverId) return;
    if (serverOnlineById.get(serverId) === false) {
      bumpServerSeq(serverId);
      setServerStatusById((prev) => (prev[serverId] === 'offline' ? prev : { ...prev, [serverId]: 'offline' }));
      return;
    }
    if (!force && unsupportedServersRef.current.has(serverId)) return;
    if (!force && inFlightRef.current.has(serverId)) return;

    const seq = bumpServerSeq(serverId);
    const epoch = accountEpochRef.current;
    const ctrl = new AbortController();
    inFlightRef.current.add(serverId);
    abortControllersRef.current.set(serverId, ctrl);
    setServerStatusById((prev) => (
      !prev[serverId] || prev[serverId] === 'idle' || prev[serverId] === 'offline'
        ? { ...prev, [serverId]: 'loading' }
        : prev
    ));

    try {
      const records = await listMiniApps(serverId, ctrl.signal);
      if (
        !mountedRef.current
        || epoch !== accountEpochRef.current
        || serverSeqRef.current.get(serverId) !== seq
      ) {
        return;
      }
      unsupportedServersRef.current.delete(serverId);
      applyServerList(serverId, records);
      setServerStatusById((prev) => (prev[serverId] === 'ok' ? prev : { ...prev, [serverId]: 'ok' }));
    } catch (err) {
      if (
        !mountedRef.current
        || epoch !== accountEpochRef.current
        || serverSeqRef.current.get(serverId) !== seq
        || ctrl.signal.aborted
      ) {
        return;
      }
      const code = mapMiniAppErrorCode(err);
      let nextStatus: MiniAppServerPollStatus = 'error';
      if (code === 'unsupported') {
        unsupportedServersRef.current.add(serverId);
        nextStatus = 'unsupported';
      } else if (code === 'daemon_offline') {
        nextStatus = 'offline';
      }
      setServerStatusById((prev) => (prev[serverId] === nextStatus ? prev : { ...prev, [serverId]: nextStatus }));
    } finally {
      if (serverSeqRef.current.get(serverId) === seq) {
        inFlightRef.current.delete(serverId);
        if (abortControllersRef.current.get(serverId) === ctrl) {
          abortControllersRef.current.delete(serverId);
        }
      }
    }
  }, [applyServerList, bumpServerSeq, serverOnlineById]);

  const refresh = useCallback(async (serverId?: string) => {
    if (serverId) {
      await fetchOneServer(serverId, true);
      return;
    }
    await Promise.all(targetServerIds.map((id) => fetchOneServer(id, true)));
  }, [fetchOneServer, targetServerIds]);

  const loadDetail = useCallback(async (serverId: string, appId: string): Promise<MiniAppRecord | null> => {
    if (!serverId || !appId || serverOnlineById.get(serverId) === false) return null;
    const epoch = accountEpochRef.current;
    const seqBefore = serverSeqRef.current.get(serverId) ?? 0;
    try {
      const record = await getMiniApp(serverId, appId);
      if (
        !mountedRef.current
        || epoch !== accountEpochRef.current
        || (serverSeqRef.current.get(serverId) ?? 0) < seqBefore
      ) {
        return null;
      }
      mergeSingleRecord(serverId, record);
      setServerStatusById((prev) => (prev[serverId] === 'ok' ? prev : { ...prev, [serverId]: 'ok' }));
      return record;
    } catch (err) {
      if (!mountedRef.current || epoch !== accountEpochRef.current) return null;
      const code = mapMiniAppErrorCode(err);
      if (code === 'daemon_offline' || code === 'unsupported') {
        setServerStatusById((prev) => (prev[serverId] === code ? prev : {
          ...prev,
          [serverId]: code === 'daemon_offline' ? 'offline' : 'unsupported',
        }));
      }
      return null;
    }
  }, [mergeSingleRecord, serverOnlineById]);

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
    setAppsByKey((prev) => {
      const existing = prev[key];
      if (!existing) return prev;
      const updated: MiniAppRecord = { ...existing, runtime };
      return isRecordEqual(existing, updated) ? prev : { ...prev, [key]: updated };
    });
    if (runtime.port !== null) {
      const pKey = miniAppPortKey(serverId, runtime.port);
      setAppsByPortKey((prev) => {
        const existing = prev[pKey];
        if (!existing || existing.manifest.id !== runtime.id) return prev;
        const updated: MiniAppRecord = { ...existing, runtime };
        return isRecordEqual(existing, updated) ? prev : { ...prev, [pKey]: updated };
      });
    }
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
    // Invalidate any in-flight list polls on this server so late replies never overwrite this mutation.
    bumpServerSeq(serverId);
    setBusyByKey((prev) => ({ ...prev, [key]: actionName }));
    setErrorByKey((prev) => ({ ...prev, [key]: null }));
    try {
      const runtime = await fn();
      if (!mountedRef.current || epoch !== accountEpochRef.current) return null;
      bumpServerSeq(serverId);
      updateSingleRuntime(serverId, runtime);
      setServerStatusById((prev) => (prev[serverId] === 'ok' ? prev : { ...prev, [serverId]: 'ok' }));
      return runtime;
    } catch (err) {
      if (!mountedRef.current || epoch !== accountEpochRef.current) return null;
      const code = mapMiniAppErrorCode(err);
      setErrorByKey((prev) => ({ ...prev, [key]: code }));
      if (code === 'daemon_offline' || code === 'unsupported') {
        setServerStatusById((prev) => ({
          ...prev,
          [serverId]: code === 'daemon_offline' ? 'offline' : 'unsupported',
        }));
      }
      return null;
    } finally {
      if (mountedRef.current && epoch === accountEpochRef.current) {
        setBusyByKey((prev) => ({ ...prev, [key]: null }));
      }
    }
  }, [bumpServerSeq, updateSingleRuntime]);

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
    bumpServerSeq(serverId);
    setBusyByKey((prev) => ({ ...prev, [key]: 'uninstall' }));
    setErrorByKey((prev) => ({ ...prev, [key]: null }));
    try {
      await uninstallMiniApp(serverId, appId, keepBookmark);
      if (!mountedRef.current || epoch !== accountEpochRef.current) return false;
      bumpServerSeq(serverId);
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
  }, [bumpServerSeq]);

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
    setBusyByKey((prev) => ({ ...prev, [key]: 'backup' }));
    setErrorByKey((prev) => ({ ...prev, [key]: null }));
    try {
      const result = await downloadMiniAppBackup(serverId, appId);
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
        return {
          status: delivery,
          filename: result.filename,
          sizeBytes: result.sizeBytes,
        };
      } catch (shareErr) {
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
      if (mountedRef.current && epoch === accountEpochRef.current) {
        setErrorByKey((prev) => ({ ...prev, [key]: mapMiniAppErrorCode(err) }));
      }
      throw err;
    } finally {
      if (mountedRef.current && epoch === accountEpochRef.current) {
        setBusyByKey((prev) => ({ ...prev, [key]: null }));
      }
    }
  }, []);

  return {
    appsByKey,
    appsByPortKey,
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
