/**
 * Dedicated leaf component displaying active Advisory Council seats, roles,
 * models, and default vote visibility on OPC Company Dashboard cards and in
 * the OPC Setup Wizard Step 2 completion summary.
 *
 * Design invariants:
 * - Hydrates `fetchAdvisoryCouncilConfig` once per `(authScope, serverId,
 *   sessionName)` while online with ref-counted in-flight deduplication:
 *   leaving the last subscriber aborts/invalidates the request so late
 *   responses never write stale data; auth resets clear `hydratedKeys` and
 *   abort all in-flight fetches so `A -> B -> A` re-hydrates cleanly.
 * - Subscribes per card via `useAdvisoryCouncilConfig` and provides
 *   `useAdvisoryCouncilServerSync` so external `CONFIG_UPDATED` WS frames
 *   update ANY department or HQ card immediately (not just the active chat).
 * - Built-in advisor role labels localize via `isDefaultAdvisorRoleLabel` +
 *   `t('advisoryCouncil.roles.<roleKey>')`, preserving custom labels verbatim.
 * - Wraps cleanly at 375px mobile width with zero horizontal overflow.
 */
import { useEffect, useMemo } from 'preact/hooks';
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

function buildHydrationKey(params: {
  serverId: string;
  sessionName: string;
  accountUserId?: string | null;
  relayOrigin?: string | null;
}): string {
  const authKey = getCurrentAuthScopeKey(params.relayOrigin, params.accountUserId);
  return `${authKey}\0${params.serverId.trim()}\0${params.sessionName.trim()}`;
}

export function invalidateOpcCouncilHydrationForServer(
  serverId: string,
  scope?: { accountUserId?: string | null; relayOrigin?: string | null },
): void {
  const cleanServer = serverId.trim();
  if (!cleanServer) return;
  const authKey = getCurrentAuthScopeKey(scope?.relayOrigin, scope?.accountUserId);
  const prefix = `${authKey}\0${cleanServer}\0`;
  for (const key of [...hydratedKeys]) {
    if (key.startsWith(prefix)) hydratedKeys.delete(key);
  }
  for (const [key, entry] of [...inFlightHydrations.entries()]) {
    if (key.startsWith(prefix)) {
      entry.controller.abort();
      inFlightHydrations.delete(key);
    }
  }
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

export interface UseAdvisoryCouncilServerSyncOptions {
  serverIds: readonly string[];
  selectedServerId?: string | null;
  fallbackWs?: CouncilSyncWsLike | null;
  resolveServerWs?: (serverId: string) => CouncilSyncWsLike | null;
  accountUserId?: string | null;
  relayOrigin?: string | null;
}

/**
 * Subscribe once per bound server WS to `advisory_council.config_updated` so
 * ALL HQ & department dashboard cards update reactively even when they are
 * not the currently open chat session.
 */
export function useAdvisoryCouncilServerSync({
  serverIds,
  selectedServerId,
  fallbackWs,
  resolveServerWs,
  accountUserId = null,
  relayOrigin = null,
}: UseAdvisoryCouncilServerSyncOptions): void {
  const serverIdsKey = useMemo(
    () => [...new Set(serverIds.map((id) => id.trim()).filter(Boolean))].sort().join('\0'),
    [serverIds],
  );

  // Clear cached hydration state on unmount so reopening the dashboard
  // recalibrates any updates missed while closed (without aborting fresh mount fetches).
  useEffect(() => {
    ensureResetListener();
    if (!serverIdsKey) return undefined;
    const ids = serverIdsKey.split('\0');
    return () => {
      for (const srvId of ids) {
        invalidateOpcCouncilHydrationForServer(srvId, { accountUserId, relayOrigin });
      }
    };
  }, [accountUserId, relayOrigin, serverIdsKey]);

  useEffect(() => {
    ensureResetListener();
    if (!serverIdsKey) return undefined;
    const unsubs: Array<() => void> = [];
    const boundSockets = new Map<CouncilSyncWsLike, Set<string>>();

    for (const srvId of serverIdsKey.split('\0')) {
      const candidate = resolveServerWs?.(srvId)
        ?? (selectedServerId?.trim() === srvId ? fallbackWs : null);
      if (!candidate || typeof candidate.onMessage !== 'function') continue;
      let ids = boundSockets.get(candidate);
      if (!ids) {
        ids = new Set();
        boundSockets.set(candidate, ids);
      }
      ids.add(srvId);
    }

    for (const [sock, srvSet] of boundSockets.entries()) {
      if (typeof sock.onMessage !== 'function') continue;
      const unsub = sock.onMessage((msg: unknown) => {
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
          : (srvSet.size === 1 ? [...srvSet][0]! : '');
        if (!targetServer || !srvSet.has(targetServer)) return;

        const key = buildHydrationKey({
          serverId: targetServer,
          sessionName: targetSession,
          accountUserId,
          relayOrigin,
        });
        hydratedKeys.add(key);
        setAdvisoryCouncilConfig(targetSession, raw.config ?? null, {
          serverId: targetServer,
          accountUserId,
          relayOrigin,
        });
      });
      if (typeof unsub === 'function') unsubs.push(unsub);
    }

    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [accountUserId, fallbackWs, relayOrigin, resolveServerWs, selectedServerId, serverIdsKey]);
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
    const key = buildHydrationKey({
      serverId: cleanServer,
      sessionName: cleanSession,
      accountUserId,
      relayOrigin,
    });
    if (hydratedKeys.has(key)) return undefined;

    let entry = inFlightHydrations.get(key);
    if (!entry) {
      const epoch = hydrationCacheEpoch;
      const gen = ++hydrationGenSeq;
      const controller = new AbortController();
      const promise = fetchAdvisoryCouncilConfig(cleanServer, cleanSession, relayOrigin, {
        signal: controller.signal,
      })
        .then((res) => {
          if (epoch !== hydrationCacheEpoch) return;
          if (inFlightHydrations.get(key)?.gen !== gen) return;
          if (controller.signal.aborted) return;
          if (res && 'config' in res) {
            hydratedKeys.add(key);
            setAdvisoryCouncilConfig(cleanSession, res.config ?? null, {
              serverId: cleanServer,
              accountUserId,
              relayOrigin,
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
      entry = { promise, controller, gen, subscribers: 1 };
      inFlightHydrations.set(key, entry);
    } else {
      entry.subscribers += 1;
    }

    const activeEntry = entry;
    return () => {
      activeEntry.subscribers -= 1;
      if (activeEntry.subscribers <= 0 && inFlightHydrations.get(key)?.gen === activeEntry.gen) {
        activeEntry.controller.abort();
        inFlightHydrations.delete(key);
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
}
