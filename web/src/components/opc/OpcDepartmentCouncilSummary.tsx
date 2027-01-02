/**
 * Dedicated leaf component displaying active Advisory Council seats, roles,
 * models, and default vote visibility on OPC Company Dashboard cards and in
 * the OPC Setup Wizard Step 2 completion summary.
 *
 * Design invariants:
 * - Hydrates `fetchAdvisoryCouncilConfig` once per `(authScope, serverId,
 *   sessionName)` while online with ref-counted in-flight deduplication:
 *   ONLY the last leaf subscriber leaving or an auth reset aborts in-flight
 *   requests (server-list additions/removals never cancel surviving cards).
 * - Subscribes per card via `useAdvisoryCouncilConfig` and provides
 *   `useAdvisoryCouncilServerSync` so external `CONFIG_UPDATED` WS frames
 *   update ANY department or HQ card immediately across BOTH pre-connected
 *   and lazily acquired cross-server WS connections (re-calibrating once
 *   after a lazy connection attaches, and releasing acquired connections on
 *   server removal, auth switch, or unmount).
 * - Built-in advisor role labels localize via `isDefaultAdvisorRoleLabel` +
 *   `t('advisoryCouncil.roles.<roleKey>')`, preserving custom labels verbatim.
 * - Wraps cleanly at 375px mobile width with zero horizontal overflow.
 */
import { useEffect, useMemo, useRef } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
  ADVISORY_COUNCIL_VOTE_VISIBILITY,
  ADVISORY_COUNCIL_WIRE_MSG,
  isDefaultAdvisorRoleLabel,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
} from '@shared/advisory-council.js';
import { fetchAdvisoryCouncilConfig } from '../../api/advisory-council.js';
import {
  registerAdvisoryCouncilResetListener,
  setAdvisoryCouncilConfig,
  useAdvisoryCouncilConfig,
} from '../../stores/advisory-council-store.js';
import { getCurrentAuthScopeKey } from '../../stores/auth-scope.js';

interface InFlightHydration {
  promise: Promise<void>;
  controller: AbortController;
  gen: number;
  subscribers: number;
}

const inFlightHydrations = new Map<string, InFlightHydration>();
const hydratedKeys = new Set<string>();
const recalibrationListenersByServer = new Map<string, Set<() => void>>();
let hydrationCacheEpoch = 0;
let hydrationGenSeq = 0;
let resetListenerRegistered = false;

function clearAllHydrationState(): void {
  hydrationCacheEpoch += 1;
  hydratedKeys.clear();
  for (const entry of inFlightHydrations.values()) {
    entry.controller.abort();
  }
  inFlightHydrations.clear();
}

function ensureResetListener(): void {
  if (resetListenerRegistered) return;
  resetListenerRegistered = true;
  registerAdvisoryCouncilResetListener(clearAllHydrationState);
}

function serverScopeKey(
  serverId: string,
  scope?: { accountUserId?: string | null; relayOrigin?: string | null },
): string {
  const authKey = getCurrentAuthScopeKey(scope?.relayOrigin, scope?.accountUserId);
  return `${authKey}\0${serverId.trim()}`;
}

function buildHydrationKey(params: {
  serverId: string;
  sessionName: string;
  accountUserId?: string | null;
  relayOrigin?: string | null;
}): string {
  return `${serverScopeKey(params.serverId, params)}\0${params.sessionName.trim()}`;
}

/**
 * Clear completed hydration cache entries for a server WITHOUT aborting any
 * active in-flight requests owned by still-mounted leaf cards.
 */
export function clearOpcCouncilHydratedKeysForServer(
  serverId: string,
  scope?: { accountUserId?: string | null; relayOrigin?: string | null },
): void {
  const cleanServer = serverId.trim();
  if (!cleanServer) return;
  const prefix = `${serverScopeKey(cleanServer, scope)}\0`;
  for (const key of [...hydratedKeys]) {
    if (key.startsWith(prefix)) hydratedKeys.delete(key);
  }
}

/**
 * Full invalidation (completed cache + abort in-flight) for explicit teardown
 * or auth-scoped reset. Never call this for surviving servers when a server
 * list merely adds or removes another server.
 */
export function invalidateOpcCouncilHydrationForServer(
  serverId: string,
  scope?: { accountUserId?: string | null; relayOrigin?: string | null },
): void {
  const cleanServer = serverId.trim();
  if (!cleanServer) return;
  clearOpcCouncilHydratedKeysForServer(cleanServer, scope);
  const prefix = `${serverScopeKey(cleanServer, scope)}\0`;
  for (const [key, entry] of [...inFlightHydrations.entries()]) {
    if (key.startsWith(prefix)) {
      entry.controller.abort();
      inFlightHydrations.delete(key);
    }
  }
}

function notifyServerRecalibration(
  serverId: string,
  scope?: { accountUserId?: string | null; relayOrigin?: string | null },
): void {
  const key = serverScopeKey(serverId, scope);
  const subs = recalibrationListenersByServer.get(key);
  if (!subs || subs.size === 0) return;
  for (const cb of [...subs]) cb();
}

function startOrJoinHydration(
  params: {
    serverId: string;
    sessionName: string;
    accountUserId?: string | null;
    relayOrigin?: string | null;
  },
  options?: { attachSubscriber?: boolean },
): InFlightHydration | null {
  const key = buildHydrationKey(params);
  if (hydratedKeys.has(key)) return null;

  let entry = inFlightHydrations.get(key);
  if (!entry) {
    const epoch = hydrationCacheEpoch;
    const gen = ++hydrationGenSeq;
    const controller = new AbortController();
    const promise = fetchAdvisoryCouncilConfig(params.serverId, params.sessionName, params.relayOrigin, {
      signal: controller.signal,
    })
      .then((res) => {
        if (epoch !== hydrationCacheEpoch) return;
        if (inFlightHydrations.get(key)?.gen !== gen) return;
        if (controller.signal.aborted) return;
        if (res && 'config' in res) {
          hydratedKeys.add(key);
          setAdvisoryCouncilConfig(params.sessionName, res.config ?? null, {
            serverId: params.serverId,
            accountUserId: params.accountUserId,
            relayOrigin: params.relayOrigin,
          });
        }
      })
      .catch(() => {
        // Ignore transient or aborted hydration failures; retry on next mount/reconnect.
      })
      .finally(() => {
        if (epoch === hydrationCacheEpoch && inFlightHydrations.get(key)?.gen === gen) {
          inFlightHydrations.delete(key);
        }
      });
    entry = {
      promise,
      controller,
      gen,
      subscribers: options?.attachSubscriber ? 1 : 0,
    };
    inFlightHydrations.set(key, entry);
  } else if (options?.attachSubscriber) {
    entry.subscribers += 1;
  }
  return entry;
}

function getValidSlots(config: AdvisoryCouncilConfig | null | undefined): AdvisoryCouncilSlotConfig[] {
  if (!config || !Array.isArray(config.slots)) return [];
  return [...config.slots]
    .filter((slot) => typeof slot.sessionName === 'string' && slot.sessionName.trim().length > 0)
    .sort((a, b) => (
      a.slotId.localeCompare(b.slotId)
      || a.roleKey.localeCompare(b.roleKey)
      || (a.sessionName ?? '').localeCompare(b.sessionName ?? '')
    ));
}

function formatAdvisorModelTag(slot: AdvisoryCouncilSlotConfig): string {
  const model = slot.model?.trim() || '';
  if (model) return model;
  return slot.agentType?.trim() || '';
}

export interface CouncilSyncWsLike {
  connected?: boolean;
  onMessage?: (cb: (msg: unknown) => void) => () => void;
}

function isUsableSyncSocket(sock: CouncilSyncWsLike | null | undefined): sock is CouncilSyncWsLike & {
  onMessage: (cb: (msg: unknown) => void) => () => void;
} {
  return Boolean(sock && sock.connected !== false && typeof sock.onMessage === 'function');
}

interface ServerSubHandle {
  serverId: string;
  accountUserId: string | null;
  relayOrigin: string | null;
  ws?: CouncilSyncWsLike;
  unsub?: () => void;
  release?: () => void;
  acquired: boolean;
  cancelled: boolean;
}

function disposeServerSubHandle(handle: ServerSubHandle): void {
  handle.cancelled = true;
  if (handle.unsub) {
    const fn = handle.unsub;
    handle.unsub = undefined;
    try {
      fn();
    } catch {
      // Ignore listener cleanup errors.
    }
  }
  if (handle.release) {
    const fn = handle.release;
    handle.release = undefined;
    try {
      fn();
    } catch {
      // Ignore connection release errors.
    }
  }
}

export interface UseAdvisoryCouncilServerSyncOptions {
  serverIds: readonly string[];
  selectedServerId?: string | null;
  fallbackWs?: CouncilSyncWsLike | null;
  resolveServerWs?: (serverId: string) => CouncilSyncWsLike | null;
  acquireServerWs?: (serverId: string) => Promise<{ ws: CouncilSyncWsLike | null; release: () => void }>;
  accountUserId?: string | null;
  relayOrigin?: string | null;
}

/**
 * Subscribe once per bound server (reusing pre-connected sockets or acquiring
 * lazy cross-server sockets via `acquireServerWs`) to `advisory_council.config_updated`
 * so ALL HQ & department dashboard cards update reactively without polling or
 * aborting surviving cards when the server list changes.
 */
export function useAdvisoryCouncilServerSync({
  serverIds,
  selectedServerId,
  fallbackWs,
  resolveServerWs,
  acquireServerWs,
  accountUserId = null,
  relayOrigin = null,
}: UseAdvisoryCouncilServerSyncOptions): void {
  const serverIdsKey = useMemo(
    () => [...new Set(serverIds.map((id) => id.trim()).filter(Boolean))].sort().join('\0'),
    [serverIds],
  );
  const subsRef = useRef<Map<string, ServerSubHandle>>(new Map());

  const attachListener = (
    sock: CouncilSyncWsLike & { onMessage: (cb: (msg: unknown) => void) => () => void },
    serverId: string,
    acctId: string | null,
    origin: string | null,
  ) => sock.onMessage((msg: unknown) => {
    if (!msg || typeof msg !== 'object') return;
    const raw = msg as {
      type?: string;
      serverId?: string;
      sessionName?: string;
      config?: AdvisoryCouncilConfig | null;
    };
    if (raw.type !== ADVISORY_COUNCIL_WIRE_MSG.CONFIG_UPDATED) return;
    const targetSession = typeof raw.sessionName === 'string' ? raw.sessionName.trim() : '';
    if (!targetSession) return;
    const targetServer = typeof raw.serverId === 'string' && raw.serverId.trim()
      ? raw.serverId.trim()
      : serverId;
    if (targetServer !== serverId) return;

    const key = buildHydrationKey({
      serverId: targetServer,
      sessionName: targetSession,
      accountUserId: acctId,
      relayOrigin: origin,
    });
    hydratedKeys.add(key);
    setAdvisoryCouncilConfig(targetSession, raw.config ?? null, {
      serverId: targetServer,
      accountUserId: acctId,
      relayOrigin: origin,
    });
  });

  useEffect(() => {
    ensureResetListener();
    const activeSubs = subsRef.current;
    const desiredKeys = new Map<string, string>();
    if (serverIdsKey) {
      for (const srvId of serverIdsKey.split('\0')) {
        desiredKeys.set(serverScopeKey(srvId, { accountUserId, relayOrigin }), srvId);
      }
    }

    // Remove subscriptions only for servers that actually exited (or auth scope changed).
    // Clear only completed cache keys — never abort in-flight requests of surviving cards.
    for (const [subKey, handle] of [...activeSubs.entries()]) {
      if (!desiredKeys.has(subKey)) {
        disposeServerSubHandle(handle);
        activeSubs.delete(subKey);
        clearOpcCouncilHydratedKeysForServer(handle.serverId, {
          accountUserId: handle.accountUserId,
          relayOrigin: handle.relayOrigin,
        });
      }
    }

    for (const [subKey, srvId] of desiredKeys.entries()) {
      const candidate = resolveServerWs?.(srvId)
        ?? (selectedServerId?.trim() === srvId ? fallbackWs : null);
      const directSocket = isUsableSyncSocket(candidate) ? candidate : null;
      const existing = activeSubs.get(subKey);

      if (existing) {
        if (directSocket && existing.ws !== directSocket) {
          disposeServerSubHandle(existing);
          activeSubs.delete(subKey);
        } else {
          continue;
        }
      }

      if (directSocket) {
        const handle: ServerSubHandle = {
          serverId: srvId,
          accountUserId,
          relayOrigin,
          ws: directSocket,
          unsub: attachListener(directSocket, srvId, accountUserId, relayOrigin),
          acquired: false,
          cancelled: false,
        };
        activeSubs.set(subKey, handle);
        continue;
      }

      if (acquireServerWs) {
        const handle: ServerSubHandle = {
          serverId: srvId,
          accountUserId,
          relayOrigin,
          acquired: true,
          cancelled: false,
        };
        activeSubs.set(subKey, handle);
        void acquireServerWs(srvId)
          .then(({ ws: acquiredWs, release }) => {
            if (handle.cancelled || activeSubs.get(subKey) !== handle) {
              try {
                release();
              } catch {
                // Ignore release errors for stale acquisitions.
              }
              return;
            }
            handle.release = release;
            if (isUsableSyncSocket(acquiredWs)) {
              handle.ws = acquiredWs;
              handle.unsub = attachListener(acquiredWs, srvId, accountUserId, relayOrigin);
              // Recalibrate once after lazy WS attach to close any gap between HTTP GET and subscribe.
              clearOpcCouncilHydratedKeysForServer(srvId, { accountUserId, relayOrigin });
              notifyServerRecalibration(srvId, { accountUserId, relayOrigin });
            } else {
              disposeServerSubHandle(handle);
              activeSubs.delete(subKey);
            }
          })
          .catch(() => {
            if (activeSubs.get(subKey) === handle) {
              activeSubs.delete(subKey);
            }
          });
      }
    }
  }, [accountUserId, acquireServerWs, fallbackWs, relayOrigin, resolveServerWs, selectedServerId, serverIdsKey]);

  // True unmount cleanup: release all active/acquired subscriptions and clear
  // completed cache keys so reopening the dashboard recalibrates cleanly.
  useEffect(() => () => {
    const activeSubs = subsRef.current;
    for (const handle of activeSubs.values()) {
      disposeServerSubHandle(handle);
      clearOpcCouncilHydratedKeysForServer(handle.serverId, {
        accountUserId: handle.accountUserId,
        relayOrigin: handle.relayOrigin,
      });
    }
    activeSubs.clear();
  }, []);
}

export interface OpcCouncilSeatChipsProps {
  config: AdvisoryCouncilConfig | null | undefined;
  testIdPrefix?: string;
  compact?: boolean;
}

/**
 * Pure presentational summary of configured Advisory Council seats, default
 * vote visibility mode (`blind` / `public`), and each advisor's localized role
 * + model.
 */
export function OpcCouncilSeatChips({
  config,
  testIdPrefix = 'opc-council-summary',
  compact = false,
}: OpcCouncilSeatChipsProps) {
  const { t } = useTranslation();
  const activeSlots = useMemo(() => getValidSlots(config), [config]);

  if (!config || activeSlots.length === 0) return null;

  const isPublic = config.defaultVisibility === ADVISORY_COUNCIL_VOTE_VISIBILITY.PUBLIC;
  const visibility = isPublic
    ? ADVISORY_COUNCIL_VOTE_VISIBILITY.PUBLIC
    : ADVISORY_COUNCIL_DEFAULT_VISIBILITY;

  return (
    <div
      class={`opc-council-summary${compact ? ' is-compact' : ''}`}
      data-testid={testIdPrefix}
      data-visibility={visibility}
      data-seat-count={String(activeSlots.length)}
    >
      <div class="opc-council-summary-head">
        <span class="opc-mini-badge is-ready" data-testid={`${testIdPrefix}-count`}>
          {t('opcHub.councilSummary.title')} · {t('opcHub.councilSummary.seatCount', { count: activeSlots.length })}
        </span>
        <span
          class={`opc-mini-badge opc-council-mode-badge${isPublic ? ' is-public' : ' is-blind'}`}
          data-testid={`${testIdPrefix}-mode`}
        >
          {isPublic
            ? t('opcHub.councilSummary.publicMode')
            : t('opcHub.councilSummary.blindMode')}
        </span>
      </div>
      <div class="opc-council-seat-list" data-testid={`${testIdPrefix}-seats`}>
        {activeSlots.map((slot) => {
          const roleText = isDefaultAdvisorRoleLabel(slot.roleKey, slot.roleLabel)
            ? t(`advisoryCouncil.roles.${slot.roleKey}`, { defaultValue: slot.roleLabel?.trim() || slot.roleKey })
            : (slot.roleLabel?.trim() || slot.roleKey);
          const modelTag = formatAdvisorModelTag(slot);
          return (
            <span
              key={`${slot.slotId}:${slot.sessionName ?? ''}`}
              class="opc-council-seat-chip"
              data-testid={`${testIdPrefix}-seat-${slot.slotId}`}
              title={slot.stance ? `${roleText} — ${slot.stance}` : roleText}
            >
              <strong class="opc-council-seat-role">{roleText}</strong>
              {modelTag && <span class="opc-council-seat-model">{modelTag}</span>}
            </span>
          );
        })}
      </div>
    </div>
  );
}

export interface OpcDepartmentCouncilSummaryProps {
  unitId: string;
  serverId: string;
  sessionName: string;
  accountUserId?: string | null;
  relayOrigin?: string | null;
  isOnline: boolean;
}

/**
 * Self-hydrating per-card Advisory Council display subscribed to
 * `advisory-council-store` so dashboard cards reflect active seats and
 * blind-vote settings immediately without root re-renders.
 */
export function OpcDepartmentCouncilSummary({
  unitId,
  serverId,
  sessionName,
  accountUserId = null,
  relayOrigin = null,
  isOnline,
}: OpcDepartmentCouncilSummaryProps) {
  const cleanServer = serverId.trim();
  const cleanSession = sessionName.trim();
  const scope = useMemo(
    () => ({
      serverId: cleanServer || null,
      accountUserId,
      relayOrigin,
    }),
    [accountUserId, cleanServer, relayOrigin],
  );
  const config = useAdvisoryCouncilConfig(cleanSession || null, scope);

  useEffect(() => {
    ensureResetListener();
    if (!isOnline || !cleanServer || !cleanSession) return undefined;
    const params = {
      serverId: cleanServer,
      sessionName: cleanSession,
      accountUserId,
      relayOrigin,
    };
    const key = buildHydrationKey(params);
    const activeEntry = startOrJoinHydration(params, { attachSubscriber: true });

    const srvKey = serverScopeKey(cleanServer, params);
    let srvListeners = recalibrationListenersByServer.get(srvKey);
    if (!srvListeners) {
      srvListeners = new Set();
      recalibrationListenersByServer.set(srvKey, srvListeners);
    }
    const onRecalibrate = () => {
      // Never abort an in-flight request; only kick off a fresh calibration GET when idle.
      if (!hydratedKeys.has(key) && !inFlightHydrations.has(key)) {
        startOrJoinHydration(params, { attachSubscriber: false });
      }
    };
    srvListeners.add(onRecalibrate);

    return () => {
      srvListeners?.delete(onRecalibrate);
      if (srvListeners && srvListeners.size === 0) {
        recalibrationListenersByServer.delete(srvKey);
      }
      if (activeEntry) {
        activeEntry.subscribers -= 1;
        if (activeEntry.subscribers <= 0 && inFlightHydrations.get(key)?.gen === activeEntry.gen) {
          activeEntry.controller.abort();
          inFlightHydrations.delete(key);
        }
      }
    };
  }, [accountUserId, cleanServer, cleanSession, isOnline, relayOrigin]);

  if (!cleanServer || !cleanSession || !config) return null;
  return (
    <OpcCouncilSeatChips
      config={config}
      testIdPrefix={`opc-dept-council-${unitId}`}
      compact
    />
  );
}

export function __resetOpcCouncilHydrationCacheForTests(): void {
  clearAllHydrationState();
  recalibrationListenersByServer.clear();
}
