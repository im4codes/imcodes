/**
 * Automatic Local Preview Bookmark synchronization for daemon-managed Mini-Apps.
 *
 * - Upserts a pinned bookmark with `managedAppId` once `GET /api/health` passes.
 * - Updates the bookmark port when port collision auto-bumping changes it.
 * - Never throws or blocks app startup when the daemon is unbound or offline;
 *   pending syncs are retained and retried on server reconnect.
 * - Best-effort deletes the linked bookmark on uninstall (unless `keepBookmark`).
 */
import {
  LOCAL_PREVIEW_BOOKMARKS_API_PATH,
  LOCAL_PREVIEW_BOOKMARKS_LIMITS,
  type LocalPreviewBookmark,
} from '../../../shared/local-preview-bookmarks.js';
import { daemonServerAuthHeaders } from '../../../shared/daemon-server-auth.js';
import { daemonApiUrl } from '../../../shared/daemon-token-routes.js';
import { isValidMiniAppPort, MiniAppError } from '../../../shared/mini-apps.js';
import logger from '../../util/logger.js';
import {
  isSharedMachineAuthorityInvalidationResponse,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from '../shared-machine-authority.js';
import type { MiniAppStore } from './store.js';

const DEFAULT_SYNC_TIMEOUT_MS = 10_000;

export interface MiniAppBookmarkEndpoint {
  serverId: string;
  workerUrl: string;
  token: string;
}

export interface MiniAppBookmarkSyncOptions {
  store: MiniAppStore;
  /** When provided (even as `null`), skips bound-credential lookup. */
  getEndpoint?: () => Promise<MiniAppBookmarkEndpoint | null> | MiniAppBookmarkEndpoint | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
}

export interface MiniAppBookmarkSyncResult {
  synced: boolean;
  skipped?: boolean;
  queued?: boolean;
  bookmarkId?: string;
  error?: string;
}

export interface MiniAppBookmarkDeleteSnapshot {
  bookmarkId?: string;
  port?: number;
  path?: string;
}

export interface MiniAppBookmarkDeleteResult {
  deleted: boolean;
  skipped?: boolean;
  error?: string;
}

function cleanBaseUrl(workerUrl: string): string {
  return workerUrl.replace(/\/+$/, '');
}

function clampBookmarkTitle(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.length > LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_TITLE_CHARS
    ? trimmed.slice(0, LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_TITLE_CHARS)
    : trimmed;
}

async function loadBoundDaemonEndpoint(): Promise<MiniAppBookmarkEndpoint | null> {
  try {
    const { loadCredentials } = await import('../../bind/bind-flow.js');
    const creds = await loadCredentials();
    if (!creds?.serverId || !creds.workerUrl || !creds.token) return null;
    return { serverId: creds.serverId, workerUrl: creds.workerUrl, token: creds.token };
  } catch {
    return null;
  }
}

async function parseJsonSafe(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export class MiniAppBookmarkSync {
  private readonly store: MiniAppStore;
  private readonly getEndpoint: () => Promise<MiniAppBookmarkEndpoint | null> | MiniAppBookmarkEndpoint | null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly loadSharedMachineAuthority?: () => Promise<string | null>;
  private readonly refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  private readonly pendingSyncApps = new Map<string, number | undefined>();
  private readonly appQueues = new Map<string, Promise<unknown>>();
  private flushing = false;

  constructor(options: MiniAppBookmarkSyncOptions) {
    this.store = options.store;
    this.getEndpoint = options.getEndpoint ?? loadBoundDaemonEndpoint;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
    this.loadSharedMachineAuthority = options.loadSharedMachineAuthority;
    this.refreshSharedMachineAuthority = options.refreshSharedMachineAuthority;
  }

  private runAppSerial<T>(appId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.appQueues.get(appId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.appQueues.set(appId, next);
    return next.finally(() => {
      if (this.appQueues.get(appId) === next) {
        this.appQueues.delete(appId);
      }
    });
  }

  getPendingAppIds(): string[] {
    return Array.from(this.pendingSyncApps.keys());
  }

  private async resolveEndpoint(): Promise<MiniAppBookmarkEndpoint | null> {
    try {
      const ep = await this.getEndpoint();
      if (!ep?.serverId || !ep.workerUrl || !ep.token) return null;
      return ep;
    } catch {
      return null;
    }
  }

  private async postUpsert(
    endpoint: MiniAppBookmarkEndpoint,
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number; bookmark?: LocalPreviewBookmark; error?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      return await withSharedMachineAuthorityRetry<{ ok: boolean; status: number; bookmark?: LocalPreviewBookmark; error?: string }>(
        {
          loadSharedMachineAuthority: this.loadSharedMachineAuthority,
          refreshSharedMachineAuthority: this.refreshSharedMachineAuthority,
        },
        async (authority) => {
          const headers = daemonServerAuthHeaders(
            { serverId: endpoint.serverId, token: endpoint.token, sharedMachineAuthority: authority },
            { 'Content-Type': 'application/json' },
          );
          const url = daemonApiUrl(cleanBaseUrl(endpoint.workerUrl), 'POST', LOCAL_PREVIEW_BOOKMARKS_API_PATH);
          const res = await this.fetchImpl(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: controller.signal,
          });
          const body = await parseJsonSafe(res);
          const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          if (!res.ok) {
            const errMsg = typeof rec.error === 'string'
              ? rec.error
              : (typeof rec.message === 'string' ? rec.message : `HTTP ${res.status}`);
            return {
              result: { ok: false, status: res.status, error: errMsg },
              authorityInvalidated: isSharedMachineAuthorityInvalidationResponse(res, body),
            };
          }
          const bm = rec.bookmark && typeof rec.bookmark === 'object'
            ? (rec.bookmark as LocalPreviewBookmark)
            : undefined;
          return {
            result: { ok: true, status: res.status, ...(bm ? { bookmark: bm } : {}) },
            authorityInvalidated: false,
          };
        },
      );
    } catch (err) {
      return {
        ok: false,
        status: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async syncApp(appId: string, actualPort?: number): Promise<MiniAppBookmarkSyncResult> {
    return this.runAppSerial(appId, async () => {
      let manifest;
      try {
        manifest = await this.store.getApp(appId);
      } catch (err) {
        if (err instanceof MiniAppError && err.code === 'app_not_found') {
          this.pendingSyncApps.delete(appId);
          return { synced: false, skipped: true };
        }
        return { synced: false, error: err instanceof Error ? err.message : String(err) };
      }

      if (manifest.bookmark?.enabled === false) {
        this.pendingSyncApps.delete(appId);
        return { synced: false, skipped: true };
      }

      const effectivePort = actualPort !== undefined ? actualPort : manifest.port;
      if (!isValidMiniAppPort(effectivePort)) {
        return { synced: false, skipped: true };
      }

      const endpoint = await this.resolveEndpoint();
      if (!endpoint) {
        this.pendingSyncApps.set(appId, effectivePort);
        logger.debug({ appId, port: effectivePort }, 'Mini-app bookmark sync deferred (daemon unbound)');
        return { synced: false, queued: true, error: 'daemon_unbound' };
      }

      const basePayload: Record<string, unknown> = {
        serverId: endpoint.serverId,
        title: clampBookmarkTitle(manifest.name),
        port: effectivePort,
        path: manifest.bookmark?.path ?? '/',
        pinned: manifest.bookmark?.pinned ?? true,
        managedAppId: manifest.id,
      };

      const withIdPayload = manifest.bookmarkId
        ? { ...basePayload, id: manifest.bookmarkId }
        : basePayload;

      let res = await this.postUpsert(endpoint, withIdPayload);
      // If the previously linked bookmark was deleted out-of-band, retry once without `id`
      // so the server matches by `managedAppId`/target or creates a replacement card.
      if (!res.ok && res.status === 404 && manifest.bookmarkId) {
        res = await this.postUpsert(endpoint, basePayload);
      }

      if (!res.ok) {
        this.pendingSyncApps.set(appId, effectivePort);
        logger.warn({ appId, port: effectivePort, status: res.status, error: res.error }, 'Mini-app bookmark sync failed; queued for reconnect retry');
        return { synced: false, queued: true, error: res.error };
      }

      this.pendingSyncApps.delete(appId);
      const returnedId = typeof res.bookmark?.id === 'string' && res.bookmark.id.trim()
        ? res.bookmark.id.trim()
        : undefined;
      if (returnedId && returnedId !== manifest.bookmarkId) {
        try {
          await this.store.updateApp(appId, { bookmarkId: returnedId });
        } catch (err) {
          logger.warn({ appId, bookmarkId: returnedId, err }, 'Failed to persist bookmarkId to mini-app manifest');
        }
      }
      return { synced: true, ...(returnedId ? { bookmarkId: returnedId } : {}) };
    });
  }

  async deleteBookmarkForApp(
    appId: string,
    snapshot: MiniAppBookmarkDeleteSnapshot,
  ): Promise<MiniAppBookmarkDeleteResult> {
    return this.runAppSerial(appId, async () => {
      this.pendingSyncApps.delete(appId);
      const hasId = Boolean(snapshot.bookmarkId && snapshot.bookmarkId.trim());
      const hasTarget = isValidMiniAppPort(snapshot.port);
      if (!hasId && !hasTarget) {
        return { deleted: false, skipped: true };
      }

      const endpoint = await this.resolveEndpoint();
      if (!endpoint) {
        logger.debug({ appId }, 'Mini-app bookmark delete skipped (daemon unbound)');
        return { deleted: false, skipped: true, error: 'daemon_unbound' };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      timer.unref?.();
      try {
        return await withSharedMachineAuthorityRetry<MiniAppBookmarkDeleteResult>(
          {
            loadSharedMachineAuthority: this.loadSharedMachineAuthority,
            refreshSharedMachineAuthority: this.refreshSharedMachineAuthority,
          },
          async (authority) => {
            const pathSuffix = hasId ? `/${encodeURIComponent(snapshot.bookmarkId!.trim())}` : '';
            const payload = hasId
              ? undefined
              : {
                  serverId: endpoint.serverId,
                  port: snapshot.port,
                  path: snapshot.path ?? '/',
                };
            const headers = daemonServerAuthHeaders(
              { serverId: endpoint.serverId, token: endpoint.token, sharedMachineAuthority: authority },
              payload ? { 'Content-Type': 'application/json' } : undefined,
            );
            const url = daemonApiUrl(
              cleanBaseUrl(endpoint.workerUrl),
              'DELETE',
              `${LOCAL_PREVIEW_BOOKMARKS_API_PATH}${pathSuffix}`,
            );
            const res = await this.fetchImpl(url, {
              method: 'DELETE',
              headers,
              ...(payload ? { body: JSON.stringify(payload) } : {}),
              signal: controller.signal,
            });
            const body = await parseJsonSafe(res);
            if (!res.ok) {
              const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
              const errMsg = typeof rec.error === 'string' ? rec.error : `HTTP ${res.status}`;
              logger.warn({ appId, status: res.status, error: errMsg }, 'Mini-app bookmark delete failed');
              return {
                result: { deleted: false, error: errMsg },
                authorityInvalidated: isSharedMachineAuthorityInvalidationResponse(res, body),
              };
            }
            const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
            return {
              result: { deleted: rec.deleted === true },
              authorityInvalidated: false,
            };
          },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn({ appId, err: msg }, 'Mini-app bookmark delete failed');
        return { deleted: false, error: msg };
      } finally {
        clearTimeout(timer);
      }
    });
  }

  async flushPendingOnReconnect(): Promise<void> {
    if (this.flushing || this.pendingSyncApps.size === 0) return;
    this.flushing = true;
    try {
      const entries = Array.from(this.pendingSyncApps.entries());
      for (const [appId, port] of entries) {
        await this.syncApp(appId, port);
      }
    } finally {
      this.flushing = false;
    }
  }
}
