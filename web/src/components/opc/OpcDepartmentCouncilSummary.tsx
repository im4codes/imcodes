/**
 * Dedicated leaf component displaying active Advisory Council seats, roles,
 * models, and default vote visibility on OPC Company Dashboard cards and in
 * the OPC Setup Wizard Step 2 completion summary.
 *
 * Design invariants:
 * - Hydrates `fetchAdvisoryCouncilConfig` once per `(serverId, accountUserId,
 *   relayOrigin, sessionName)` while online with in-flight deduplication and
 *   unmount/key-change stale guards (zero polling, zero root `App()` state).
 * - Subscribes per card via `useAdvisoryCouncilConfig` so external council
 *   edits or wizard provisioning reflect immediately.
 * - Wraps cleanly at 375px mobile width with zero horizontal overflow.
 */
import { useEffect, useMemo } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
  ADVISORY_COUNCIL_VOTE_VISIBILITY,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
} from '@shared/advisory-council.js';
import { fetchAdvisoryCouncilConfig } from '../../api/advisory-council.js';
import {
  setAdvisoryCouncilConfig,
  useAdvisoryCouncilConfig,
} from '../../stores/advisory-council-store.js';

const inFlightHydrations = new Map<string, Promise<void>>();
const hydratedKeys = new Set<string>();
let hydrationCacheEpoch = 0;

function buildHydrationKey(params: {
  serverId: string;
  sessionName: string;
  accountUserId?: string | null;
  relayOrigin?: string | null;
}): string {
  return [
    params.relayOrigin?.trim() || '',
    params.accountUserId?.trim() || '',
    params.serverId.trim(),
    params.sessionName.trim(),
  ].join('\0');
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

export interface OpcCouncilSeatChipsProps {
  config: AdvisoryCouncilConfig | null | undefined;
  testIdPrefix?: string;
  compact?: boolean;
}

/**
 * Pure presentational summary of configured Advisory Council seats, default
 * vote visibility mode (`blind` / `public`), and each advisor's role + model.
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
          const roleText = slot.roleLabel?.trim() || slot.roleKey;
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
    if (!isOnline || !cleanServer || !cleanSession) return;
    const key = buildHydrationKey({
      serverId: cleanServer,
      sessionName: cleanSession,
      accountUserId,
      relayOrigin,
    });
    if (hydratedKeys.has(key) || inFlightHydrations.has(key)) return;

    const epoch = hydrationCacheEpoch;
    const request = fetchAdvisoryCouncilConfig(cleanServer, cleanSession, relayOrigin)
      .then((res) => {
        if (epoch !== hydrationCacheEpoch) return;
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
        // Ignore transient hydration failures; retry on next remount/reconnect.
      })
      .finally(() => {
        if (epoch === hydrationCacheEpoch) {
          inFlightHydrations.delete(key);
        }
      });
    inFlightHydrations.set(key, request);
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
  hydrationCacheEpoch += 1;
  hydratedKeys.clear();
  inFlightHydrations.clear();
}
