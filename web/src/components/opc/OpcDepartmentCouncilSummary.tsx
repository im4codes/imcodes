/**
 * Dedicated leaf component displaying active Advisory Council seats, roles,
 * models, and default vote visibility on OPC Company Dashboard cards and in
 * the OPC Setup Wizard Step 2 completion summary.
 *
 * Design invariants:
 * - Maintains a single unified lifecycle per `(authScope, serverId, sessionName)`:
 *   - `subscriberCounts` tracks mounted leaf cards independently of request generation,
 *     so BOTH initial fetches and follow-up calibration fetches abort immediately when
 *     the last card leaves (or on auth reset), while server-list changes never cancel
 *     surviving cards.
 *   - `pendingRecalibrate` schedules at most ONE bounded follow-up GET when a lazy WS
 *     or delayed direct socket finishes attaching after a gap (even while the initial
 *     GET is still in flight), preventing missed updates between snapshot read and
 *     subscription attach.
 * - Subscribes per card via `useAdvisoryCouncilConfig` and provides
 *   `useAdvisoryCouncilServerSync` so external `CONFIG_UPDATED` WS frames update ANY
 *   department or HQ card immediately across pre-connected and lazily acquired sockets.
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
}

const subscriberCounts = new Map<string, number>();
const pendingRecalibrate = new Set<string>();
const inFlightHydrations = new Map<string, InFlightHydration>();
const hydratedKeys = new Set<string>();
const recalibrationListenersByServer = new Map<string, Set<() => void>>();
let hydrationCacheEpoch = 0;
let hydrationGenSeq = 0;
let resetListenerRegistered = false;

function clearAllHydrationState(): void {
  hydrationCacheEpoch += 1;
  hydratedKeys.clear();
  pendingRecalibrate.clear();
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
 * Full invalidation (completed cache + pending calibration + abort in-flight)
 * for explicit teardown or auth-scoped reset. Never call this for surviving
 * servers when a server list merely adds or removes another server.
 */
export function invalidateOpcCouncilHydrationForServer(
  serverId: string,
  scope?: { accountUserId?: string | null; relayOrigin?: string | null },
): void {
  const cleanServer = serverId.trim();
  if (!cleanServer) return;
  clearOpcCouncilHydratedKeysForServer(cleanServer, scope);
  const prefix = `${serverScopeKey(cleanServer, scope)}\0`;
  for (const key of [...pendingRecalibrate]) {
    if (key.startsWith(prefix)) pendingRecalibrate.delete(key);
  }
  for (const [key, entry] of [...inFlightHydrations.entries()]) {
    if (key.startsWith(prefix)) {
      entry.controller.abort();
      inFlightHydrations.delete(key);
    }
  }
}

function recalibrateServer(
  serverId: string,
  scope?: { accountUserId?: string | null; relayOrigin?: string | null },
): void {
  clearOpcCouncilHydratedKeysForServer(serverId, scope);
  const key = serverScopeKey(serverId, scope);
  const subs = recalibrationListenersByServer.get(key);
  if (!subs || subs.size === 0) return;
  for (const cb of [...subs]) cb();
}

function ensureKeyHydrated(params: {
  serverId: string;
  sessionName: string;
  accountUserId?: string | null;
  relayOrigin?: string | null;
}): void {
  const key = buildHydrationKey(params);
  if ((subscriberCounts.get(key) ?? 0) <= 0) return;
  if (hydratedKeys.has(key) || inFlightHydrations.has(key)) return;

  const epoch = hydrationCacheEpoch;
  const gen = ++hydrationGenSeq;
  const controller = new AbortController();
  let followUp = false;

  const promise = fetchAdvisoryCouncilConfig(params.serverId, params.sessionName, params.relayOrigin, {
    signal: controller.signal,
  })
    .then((res) => {
      if (epoch !== hydrationCacheEpoch) return;
      if (inFlightHydrations.get(key)?.gen !== gen) return;
      if (controller.signal.aborted) return;
      if ((subscriberCounts.get(key) ?? 0) <= 0) return;
      if (res && 'config' in res) {
        setAdvisoryCouncilConfig(params.sessionName, res.config ?? null, {
          serverId: params.serverId,
          accountUserId: params.accountUserId,
          relayOrigin: params.relayOrigin,
        });
        if (pendingRecalibrate.delete(key)) {
          followUp = true;
        } else {
          hydratedKeys.add(key);
        }
      }
    })
    .catch(() => {
      if (
        epoch === hydrationCacheEpoch
        && inFlightHydrations.get(key)?.gen === gen
        && !controller.signal.aborted
        && (subscriberCounts.get(key) ?? 0) > 0
        && pendingRecalibrate.delete(key)
      ) {
        followUp = true;
      }
    })
    .finally(() => {
      if (epoch === hydrationCacheEpoch && inFlightHydrations.get(key)?.gen === gen) {
        inFlightHydrations.delete(key);
        if (followUp && !controller.signal.aborted && (subscriberCounts.get(key) ?? 0) > 0) {
          ensureKeyHydrated(params);
        }
      }
    });

  inFlightHydrations.set(key, { promise, controller, gen });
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
  const gapServersRef = useRef<Set<string>>(new Set());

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
    pendingRecalibrate.delete(key);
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
    const gapServers = gapServersRef.current;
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
        gapServers.delete(subKey);
        clearOpcCouncilHydratedKeysForServer(handle.serverId, {
          accountUserId: handle.accountUserId,
          relayOrigin: handle.relayOrigin,
        });
      }
    }
    for (const subKey of [...gapServers]) {
      if (!desiredKeys.has(subKey)) gapServers.delete(subKey);
    }

    for (const [subKey, srvId] of desiredKeys.entries()) {
      const candidate = resolveServerWs?.(srvId)
        ?? (selectedServerId?.trim() === srvId ? fallbackWs : null);
      const directSocket = isUsableSyncSocket(candidate) ? candidate : null;
      const existing = activeSubs.get(subKey);

      if (existing) {
        if (directSocket && existing.ws !== directSocket) {
          const hadGap = !existing.ws || gapServers.has(subKey);
          disposeServerSubHandle(existing);
          activeSubs.delete(subKey);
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
          gapServers.delete(subKey);
          if (hadGap) {
            recalibrateServer(srvId, { accountUserId, relayOrigin });
          }
        }
        continue;
      }

      if (directSocket) {
        const hadGap = gapServers.has(subKey);
        gapServers.delete(subKey);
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
        if (hadGap) {
          recalibrateServer(srvId, { accountUserId, relayOrigin });
        }
        continue;
      }

      gapServers.add(subKey);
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
              gapServers.delete(subKey);
              // Recalibrate once after lazy WS attach (queued if initial GET is still in flight).
              recalibrateServer(srvId, { accountUserId, relayOrigin });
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
    gapServersRef.current.clear();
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
    subscriberCounts.set(key, (subscriberCounts.get(key) ?? 0) + 1);
    ensureKeyHydrated(params);

    const srvKey = serverScopeKey(cleanServer, params);
    let srvListeners = recalibrationListenersByServer.get(srvKey);
    if (!srvListeners) {
      srvListeners = new Set();
      recalibrationListenersByServer.set(srvKey, srvListeners);
    }
    const onRecalibrate = () => {
      if ((subscriberCounts.get(key) ?? 0) <= 0) return;
      if (inFlightHydrations.has(key)) {
        pendingRecalibrate.add(key);
        return;
      }
      ensureKeyHydrated(params);
    };
    srvListeners.add(onRecalibrate);

    return () => {
      srvListeners?.delete(onRecalibrate);
      if (srvListeners && srvListeners.size === 0) {
        recalibrationListenersByServer.delete(srvKey);
      }
      const next = (subscriberCounts.get(key) ?? 1) - 1;
      if (next <= 0) {
        subscriberCounts.delete(key);
        pendingRecalibrate.delete(key);
        const current = inFlightHydrations.get(key);
        if (current) {
          current.controller.abort();
          inFlightHydrations.delete(key);
        }
      } else {
        subscriberCounts.set(key, next);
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
  subscriberCounts.clear();
  recalibrationListenersByServer.clear();
}
