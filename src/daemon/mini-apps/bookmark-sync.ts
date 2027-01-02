/**
 * Automatic Local Preview Bookmark synchronization for daemon-managed Mini-Apps.
 *
 * Key invariants:
 * - Only publishes once the app is genuinely healthy on its live bound port
 *   (never on pre-health port allocation events).
 * - Pending sync queue stores only intent/generation, NEVER stale port numbers;
 *   each serialized sync reads the live manifest + live healthy runtime port.
 * - Tracks `linkGeneration` across every server-link `open` (including the first)
 *   so an `open` arriving while an old HTTP POST is in flight triggers one
 *   bounded retry after the old attempt settles.
 * - Uses dedicated `/api/local-preview-bookmarks/managed` routes so older
 *   servers reject unsupported requests instead of mutating manual cards.
 * - Only deletes a bookmark on uninstall when a reliable owned `bookmarkId`
 *   exists (after settling any in-flight sync for that app), passing
 *   `?expectedManagedAppId=<appId>&expectedServerId=<serverId>` so the server
 *   verifies ownership inside the DB transaction. Never blind-deletes by `(serverId, port, path)`.
 */
import {
  LOCAL_PREVIEW_BOOKMARK_ERRORS,
  LOCAL_PREVIEW_BOOKMARKS_LIMITS,
  LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH,
  type LocalPreviewBookmark,
} from '../../../shared/local-preview-bookmarks.js';
import { daemonServerAuthHeaders } from '../../../shared/daemon-server-auth.js';
import { DAEMON_TOKEN_ROUTE_NOT_ALLOWED, daemonApiUrl } from '../../../shared/daemon-token-routes.js';
import { isValidMiniAppPort, MiniAppError, type MiniAppRuntimeStatus } from '../../../shared/mini-apps.js';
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
  /** Live runtime status reader (used to enforce healthy-only publish and live port lookup). */
  getRuntimeStatus?: (appId: string) => MiniAppRuntimeStatus;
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
  private readonly getRuntimeStatus?: (appId: string) => MiniAppRuntimeStatus;
  private readonly getEndpoint: () => Promise<MiniAppBookmarkEndpoint | null> | MiniAppBookmarkEndpoint | null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly loadSharedMachineAuthority?: () => Promise<string | null>;
  private readonly refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;

  /** Maps appId -> monotonic sync intent generation (no stale port stored). */
  private readonly pendingSyncIntent = new Map<string, number>();
  /** Maps appId -> monotonic lifecycle generation (incremented on uninstall/recreate). */
  private readonly appLifecycleGen = new Map<string, number>();
  /** Tracks last confirmed bookmarkId created/linked by this app instance. */
  private readonly confirmedBookmarkIds = new Map<string, string>();
  private readonly appQueues = new Map<string, Promise<unknown>>();
  private syncSeq = 0;
  private linkGeneration = 0;
  private flushing = false;
  private flushRequestedAgain = false;

  constructor(options: MiniAppBookmarkSyncOptions) {
    this.store = options.store;
    this.getRuntimeStatus = options.getRuntimeStatus;
    this.getEndpoint = options.getEndpoint ?? loadBoundDaemonEndpoint;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
    this.loadSharedMachineAuthority = options.loadSharedMachineAuthority;
    this.refreshSharedMachineAuthority = options.refreshSharedMachineAuthority;
  }

  private nextSyncSeq(): number {
    this.syncSeq += 1;
    return this.syncSeq;
  }

  private currentLifecycleGen(appId: string): number {
    return this.appLifecycleGen.get(appId) ?? 0;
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
    return Array.from(this.pendingSyncIntent.keys());
  }

  getLinkGeneration(): number {
    return this.linkGeneration;
  }

  /** Called when an app is uninstalled/reset so stale queued syncs cannot resurrect bookmarks. */
  markAppLifecycleReset(appId: string): void {
    this.appLifecycleGen.set(appId, this.currentLifecycleGen(appId) + 1);
    this.pendingSyncIntent.delete(appId);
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
  ): Promise<{ ok: boolean; status: number; bookmark?: LocalPreviewBookmark; conflictBookmark?: LocalPreviewBookmark; error?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      return await withSharedMachineAuthorityRetry<{ ok: boolean; status: number; bookmark?: LocalPreviewBookmark; conflictBookmark?: LocalPreviewBookmark; error?: string }>(
        {
          loadSharedMachineAuthority: this.loadSharedMachineAuthority,
          refreshSharedMachineAuthority: this.refreshSharedMachineAuthority,
        },
        async (authority) => {
          const headers = daemonServerAuthHeaders(
            { serverId: endpoint.serverId, token: endpoint.token, sharedMachineAuthority: authority },
            { 'Content-Type': 'application/json' },
          );
          const url = daemonApiUrl(cleanBaseUrl(endpoint.workerUrl), 'POST', LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH);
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
            const conflictBookmark = rec.bookmark && typeof rec.bookmark === 'object'
              ? (rec.bookmark as LocalPreviewBookmark)
              : undefined;
            return {
              result: { ok: false, status: res.status, error: errMsg, ...(conflictBookmark ? { conflictBookmark } : {}) },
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

  private scheduleLinkOpenRetry(): void {
    queueMicrotask(() => {
      void this.flushPendingOnReconnect();
    });
  }

  /**
   * Synchronize the bookmark for `appId`. When `getRuntimeStatus` is wired,
   * strictly publishes ONLY when the live runtime is `healthy` with an active port,
   * ignoring any stale port argument supplied by an older caller/retry.
   */
  async syncApp(appId: string, requestedPort?: number): Promise<MiniAppBookmarkSyncResult> {
    const lifecycleAtSchedule = this.currentLifecycleGen(appId);
    const intentSeq = this.nextSyncSeq();
    this.pendingSyncIntent.set(appId, intentSeq);

    return this.runAppSerial(appId, async () => {
      // Abort if app was uninstalled/reset while waiting for earlier work.
      if (this.currentLifecycleGen(appId) !== lifecycleAtSchedule) {
        return { synced: false, skipped: true };
      }
      // If a newer sync intent replaced this one while queued, let the newer turn run.
      const latestIntent = this.pendingSyncIntent.get(appId);
      if (latestIntent !== undefined && latestIntent > intentSeq) {
        return { synced: false, skipped: true };
      }

      let manifest;
      try {
        manifest = await this.store.getApp(appId);
      } catch (err) {
        if (err instanceof MiniAppError && err.code === 'app_not_found') {
          if (this.pendingSyncIntent.get(appId) === intentSeq) {
            this.pendingSyncIntent.delete(appId);
          }
          return { synced: false, skipped: true };
        }
        return { synced: false, error: err instanceof Error ? err.message : String(err) };
      }

      if (manifest.bookmark?.enabled === false) {
        if (this.pendingSyncIntent.get(appId) === intentSeq) {
          this.pendingSyncIntent.delete(appId);
        }
        return { synced: false, skipped: true };
      }

      let effectivePort: number | null | undefined;
      if (this.getRuntimeStatus) {
        const live = this.getRuntimeStatus(appId);
        if (live.state !== 'healthy' || live.pid === null || live.port === null) {
          // Do not publish a bookmark for a stopped/starting/failed app.
          if (this.pendingSyncIntent.get(appId) === intentSeq) {
            this.pendingSyncIntent.delete(appId);
          }
          return { synced: false, skipped: true };
        }
        effectivePort = live.port;
      } else {
        effectivePort = requestedPort !== undefined ? requestedPort : manifest.port;
      }

      if (!isValidMiniAppPort(effectivePort)) {
        if (this.pendingSyncIntent.get(appId) === intentSeq) {
          this.pendingSyncIntent.delete(appId);
        }
        return { synced: false, skipped: true };
      }

      const endpoint = await this.resolveEndpoint();
      if (!endpoint) {
        // Keep intent pending for next server-link open.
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
      const knownId = manifest.bookmarkId ?? this.confirmedBookmarkIds.get(appId);
      const withIdPayload = knownId
        ? { ...basePayload, id: knownId, expectedManagedAppId: manifest.id }
        : basePayload;

      const attemptLinkGen = this.linkGeneration;
      let res = await this.postUpsert(endpoint, withIdPayload);
      let knownIdInvalidated = false;

      if (!res.ok && knownId) {
        if (res.status === 404 && res.error === LOCAL_PREVIEW_BOOKMARK_ERRORS.NOT_FOUND) {
          knownIdInvalidated = true;
          // Only treat structured `bookmark_not_found` (never a generic route-missing 404
          // from an older server) as an out-of-band deletion. Retry once without `id`
          // so the server matches only by `managedAppId` or creates a replacement card.
          res = await this.postUpsert(endpoint, basePayload);
        } else if (
          res.status === 409
          && res.conflictBookmark?.id === knownId
          && (res.conflictBookmark.serverId !== endpoint.serverId || res.conflictBookmark.managedAppId !== appId)
        ) {
          // Previously linked card was unlinked, rebound to another app, or moved to another server.
          // Drop the stale id link so subsequent uninstalls cannot delete the user's card.
          knownIdInvalidated = true;
        }
      }

      if (!res.ok) {
        if (knownIdInvalidated) {
          this.confirmedBookmarkIds.delete(appId);
          if (this.currentLifecycleGen(appId) === lifecycleAtSchedule && manifest.bookmarkId === knownId) {
            try {
              await this.store.updateApp(appId, { bookmarkId: null });
            } catch (err) {
              logger.warn({ appId, bookmarkId: knownId, err }, 'Failed to clear stale bookmarkId from mini-app manifest');
            }
          }
        }
        // Preserve intent for reconnect retry. Note: do not clear a newer intent if one arrived.
        const currentIntent = this.pendingSyncIntent.get(appId);
        if (currentIntent === undefined) {
          this.pendingSyncIntent.set(appId, intentSeq);
        }
        logger.warn({ appId, port: effectivePort, status: res.status, error: res.error }, 'Mini-app bookmark sync failed; queued for reconnect retry');
        // If a server-link `open` arrived while this old request was still in flight,
        // kick one bounded retry immediately instead of waiting for another disconnect.
        if (this.linkGeneration > attemptLinkGen && this.currentLifecycleGen(appId) === lifecycleAtSchedule) {
          this.scheduleLinkOpenRetry();
        }
        return { synced: false, queued: true, error: res.error };
      }

      // Confirm exact ownership (`serverId` + `managedAppId`) before caching/persisting the returned bookmarkId.
      // Older servers that omit `managedAppId` or return an unexpected card must never be treated as confirmed.
      const returnedBookmark = res.bookmark;
      const returnedId = typeof returnedBookmark?.id === 'string' && returnedBookmark.id.trim()
        ? returnedBookmark.id.trim()
        : undefined;
      const returnedOwnerMatches = returnedBookmark?.managedAppId === appId
        && returnedBookmark?.serverId === endpoint.serverId;

      if (returnedId && returnedOwnerMatches) {
        this.confirmedBookmarkIds.set(appId, returnedId);
        if (this.currentLifecycleGen(appId) === lifecycleAtSchedule && returnedId !== manifest.bookmarkId) {
          try {
            await this.store.updateApp(appId, { bookmarkId: returnedId });
          } catch (err) {
            logger.warn({ appId, bookmarkId: returnedId, err }, 'Failed to persist bookmarkId to mini-app manifest');
          }
        }
      } else {
        if (knownIdInvalidated) {
          this.confirmedBookmarkIds.delete(appId);
          if (this.currentLifecycleGen(appId) === lifecycleAtSchedule && manifest.bookmarkId === knownId) {
            try {
              await this.store.updateApp(appId, { bookmarkId: null });
            } catch (err) {
              logger.warn({ appId, bookmarkId: knownId, err }, 'Failed to clear stale bookmarkId from mini-app manifest');
            }
          }
        }
        if (!returnedOwnerMatches) {
          const currentIntent = this.pendingSyncIntent.get(appId);
          if (currentIntent === undefined) {
            this.pendingSyncIntent.set(appId, intentSeq);
          }
          logger.warn({ appId, returnedId, serverId: endpoint.serverId }, 'Mini-app bookmark sync response lacked confirmed ownership; deferred');
          return { synced: false, queued: true, error: 'bookmark_ownership_unconfirmed' };
        }
      }

      // Only clear pending intent if no newer sync intent superseded this one during the POST.
      if (this.pendingSyncIntent.get(appId) === intentSeq) {
        this.pendingSyncIntent.delete(appId);
      }
      return { synced: true, ...(returnedId && returnedOwnerMatches ? { bookmarkId: returnedId } : {}) };
    });
  }

  /**
   * Wait for any in-flight sync for `appId` to settle, cancel queued syncs,
   * and delete ONLY the bookmark reliably linked to `appId` (via `bookmarkId`
   * + `?expectedManagedAppId=<appId>`). Never blind-deletes by address.
   */
  async settleAndDeleteForApp(
    appId: string,
    fallbackSnapshot: MiniAppBookmarkDeleteSnapshot,
    options: { keepBookmark?: boolean } = {},
  ): Promise<MiniAppBookmarkDeleteResult> {
    this.markAppLifecycleReset(appId);
    return this.runAppSerial(appId, async () => {
      const reliableBookmarkId = this.confirmedBookmarkIds.get(appId)
        ?? (fallbackSnapshot.bookmarkId?.trim() || undefined);
      this.confirmedBookmarkIds.delete(appId);
      this.pendingSyncIntent.delete(appId);

      if (options.keepBookmark === true) {
        return { deleted: false, skipped: true };
      }
      if (!reliableBookmarkId) {
        // Zero blind deletes by `(serverId, port, path)` when no bookmark link was ever established.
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
            const headers = daemonServerAuthHeaders(
              { serverId: endpoint.serverId, token: endpoint.token, sharedMachineAuthority: authority },
            );
            const path = `${LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH}/${encodeURIComponent(reliableBookmarkId)}`
              + `?expectedManagedAppId=${encodeURIComponent(appId)}`
              + `&expectedServerId=${encodeURIComponent(endpoint.serverId)}`;
            const url = daemonApiUrl(cleanBaseUrl(endpoint.workerUrl), 'DELETE', path);
            const res = await this.fetchImpl(url, {
              method: 'DELETE',
              headers,
              signal: controller.signal,
            });
            const body = await parseJsonSafe(res);
            if (!res.ok) {
              const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
              const errMsg = typeof rec.error === 'string' ? rec.error : `HTTP ${res.status}`;
              const unsupportedServer = res.status === 404
                || (res.status === 403 && rec.error === DAEMON_TOKEN_ROUTE_NOT_ALLOWED);
              logger.warn({ appId, status: res.status, error: errMsg, unsupportedServer }, 'Mini-app bookmark delete failed');
              return {
                result: { deleted: false, ...(unsupportedServer ? { skipped: true } : {}), error: errMsg },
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

  /** Backward-compatible helper delegating to `settleAndDeleteForApp`. */
  async deleteBookmarkForApp(
    appId: string,
    snapshot: MiniAppBookmarkDeleteSnapshot,
  ): Promise<MiniAppBookmarkDeleteResult> {
    return this.settleAndDeleteForApp(appId, snapshot, { keepBookmark: false });
  }

  /** Called on EVERY server-link `open` (including the first connection). */
  async notifyServerLinkOpen(): Promise<void> {
    this.linkGeneration += 1;
    await this.flushPendingOnReconnect();
  }

  async flushPendingOnReconnect(): Promise<void> {
    if (this.flushing) {
      this.flushRequestedAgain = true;
      return;
    }
    this.flushing = true;
    try {
      do {
        this.flushRequestedAgain = false;
        const appIds = Array.from(this.pendingSyncIntent.keys());
        for (const appId of appIds) {
          // Only replay if this app still has a pending intent (skip apps that already succeeded).
          if (!this.pendingSyncIntent.has(appId)) continue;
          await this.syncApp(appId);
        }
      } while (this.flushRequestedAgain);
    } finally {
      this.flushing = false;
    }
  }
}
