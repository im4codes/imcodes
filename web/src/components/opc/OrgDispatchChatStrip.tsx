import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  deriveOrgDispatchDisplayState,
  type OrgDispatchRecord,
} from '@shared/org-dispatches.js';
import { useOrgDispatches } from '../../stores/org-dispatches-store.js';
import { useOrgUnitsSnapshot } from '../../stores/org-units-store.js';
import { getOpcAppBridge } from '../../stores/opc-hub-store.js';
import {
  resolveOpcSessionLiveRuntime,
  useOpcSessionRuntimeVersion,
} from '../../stores/opc-session-runtime-store.js';
import { useOpcRemoteServerRuntimes } from '../../stores/opc-remote-runtime-watcher.js';
import { OrgDispatchChatCard } from './OrgDispatchChatCard.js';

const DISMISSED_DISPATCHES_STORAGE_KEY = 'imcodes_opc_dismissed_dispatches';
const MAX_DISMISSED_DISPATCH_KEYS = 200;
const MAX_RENDERED_DISPATCH_CARDS = 3;

export function buildOrgDispatchDismissKey(dispatch: OrgDispatchRecord): string {
  return `${dispatch.dispatchId}:${dispatch.targetUnitId}:${dispatch.updatedAt}:${dispatch.status}:${dispatch.needsDecision ? 1 : 0}`;
}

function readDismissedDispatchKeys(): Set<string> {
  try {
    const raw = localStorage.getItem(DISMISSED_DISPATCHES_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0));
  } catch {
    return new Set();
  }
}

function writeDismissedDispatchKeys(keys: Set<string>): void {
  try {
    const bounded = [...keys].slice(-MAX_DISMISSED_DISPATCH_KEYS);
    localStorage.setItem(DISMISSED_DISPATCHES_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Ignore storage errors (private browsing, quota exceeded).
  }
}

export interface OrgDispatchChatStripProps {
  serverId?: string | null;
  sessionName?: string | null;
}

/**
 * Self-contained chat strip showing active dispatches sent from the current
 * CEO Office / department session. Defaults to a compact single-line bar so it
 * never squeezes or locks the chat scroll region; clicking expands into a
 * height-capped independently scrollable panel with clamped previews.
 *
 * Counts and "hide all" always operate over the full matching non-dismissed set
 * (never only the 3 rendered cards), and runtime badges subscribe reactively
 * through `opc-session-runtime-store` so status updates arrive even when the
 * dispatch record reference is unchanged.
 */
export function OrgDispatchChatStrip({ serverId, sessionName }: OrgDispatchChatStripProps) {
  const { t } = useTranslation();
  const orgState = useOrgUnitsSnapshot();
  const hasOrgUnits = orgState.units.length > 0;
  const dispatchState = useOrgDispatches({ serverId, autoFetch: hasOrgUnits });
  const runtimeVersion = useOpcSessionRuntimeVersion();
  const [expanded, setExpanded] = useState(false);
  const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(() => readDismissedDispatchKeys());

  const unitsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const u of orgState.units) map.set(u.id, u.name);
    return map;
  }, [orgState.units]);

  // All non-terminal, non-dismissed dispatches for this session (unbounded by display slice).
  const allVisible = useMemo(() => {
    if (!hasOrgUnits || !sessionName) return [];
    const items: Array<{ dispatch: OrgDispatchRecord; dismissKey: string }> = [];
    for (const d of dispatchState.dispatches) {
      if (d.fromSessionKey !== sessionName) continue;
      if (serverId && d.fromServerId && d.fromServerId !== serverId) continue;
      if (d.status === 'completed' || d.status === 'cancelled') continue;
      const dismissKey = buildOrgDispatchDismissKey(d);
      if (dismissedKeys.has(dismissKey)) continue;
      items.push({ dispatch: d, dismissKey });
    }
    return items;
  }, [dispatchState.dispatches, dismissedKeys, hasOrgUnits, serverId, sessionName]);

  // Watch only remote servers targeted by currently visible active dispatches.
  const remoteTargetServerIds = useMemo(() => {
    const activeSid = serverId?.trim() || '';
    const ids = new Set<string>();
    for (const item of allVisible) {
      const targetSid = item.dispatch.targetServerId?.trim() || '';
      if (targetSid && targetSid !== activeSid) {
        ids.add(targetSid);
      }
    }
    return [...ids];
  }, [allVisible, serverId]);
  useOpcRemoteServerRuntimes(remoteTargetServerIds);

  const displayed = useMemo(() => {
    const bridgeRuntime = getOpcAppBridge().getSessionLiveRuntime;
    return allVisible.slice(0, MAX_RENDERED_DISPATCH_CARDS).map(({ dispatch, dismissKey }) => {
      const liveRuntime = bridgeRuntime
        ? bridgeRuntime(dispatch.targetServerId, dispatch.targetSessionKey)
        : resolveOpcSessionLiveRuntime(dispatch.targetServerId, dispatch.targetSessionKey);
      const display = deriveOrgDispatchDisplayState(dispatch, liveRuntime);
      return { dispatch, dismissKey, liveRuntime, display };
    });
    // `runtimeVersion` intentionally triggers recomputation when external live runtime changes.
  }, [allVisible, runtimeVersion]);

  useEffect(() => {
    if (allVisible.length === 0 && expanded) {
      setExpanded(false);
    }
  }, [allVisible.length, expanded]);

  const dismissOne = useCallback((dispatch: OrgDispatchRecord) => {
    const key = buildOrgDispatchDismissKey(dispatch);
    setDismissedKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      writeDismissedDispatchKeys(next);
      return next;
    });
  }, []);

  const dismissAllVisible = useCallback(() => {
    setDismissedKeys((prev) => {
      const next = new Set(prev);
      for (const item of allVisible) next.add(item.dismissKey);
      writeDismissedDispatchKeys(next);
      return next;
    });
    setExpanded(false);
  }, [allVisible]);

  if (displayed.length === 0) return null;

  const primary = displayed[0]!;
  const primaryDept = (
    unitsById.get(primary.dispatch.targetUnitId)
    || primary.dispatch.targetUnitName
    || t('opcHub.unknownDepartment')
  ).trim();
  const canJumpPrimary = Boolean(primary.dispatch.targetServerId && primary.dispatch.targetSessionKey);
  const extraCount = Math.max(0, allVisible.length - 1);
  const panelId = `opc-dispatch-strip-panel-${(sessionName || 'session').replace(/[^a-zA-Z0-9_-]/gu, '-')}`;
  const handleJump = (d: OrgDispatchRecord) => {
    if (d.targetServerId && d.targetSessionKey) {
      getOpcAppBridge().jumpToSession?.(d.targetServerId, d.targetSessionKey);
    }
  };

  return (
    <div
      class={`opc-chat-dispatch-strip${expanded ? ' is-expanded' : ''}`}
      data-testid="org-dispatch-chat-strip"
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div class="opc-chat-dispatch-bar" data-testid="org-dispatch-strip-bar">
        <button
          type="button"
          class="opc-chat-dispatch-bar-main"
          data-testid="org-dispatch-strip-toggle"
          aria-expanded={expanded}
          aria-controls={panelId}
          aria-label={expanded ? t('opcHub.dispatchStrip.collapse') : t('opcHub.dispatchStrip.expand')}
          onClick={() => setExpanded((v) => !v)}
        >
          <span class={`opc-dispatch-status-badge is-${primary.display.badge}`}>
            {t(`opcHub.dispatchStatus.${primary.display.badge}`)}
          </span>
          <span class="opc-dispatch-dept-badge is-bar">{primaryDept}</span>
          {extraCount > 0 && (
            <span class="opc-chat-dispatch-count" data-testid="org-dispatch-strip-count">
              {t('opcHub.dispatchStrip.extraCount', { count: extraCount })}
            </span>
          )}
          <span class="opc-chat-dispatch-bar-title" title={primary.dispatch.title}>
            {primary.dispatch.title}
          </span>
          <svg
            class={`opc-dispatch-strip-chevron${expanded ? ' is-expanded' : ''}`}
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m4 6 4 4 4-4" />
          </svg>
        </button>
        {canJumpPrimary && (
          <button
            type="button"
            class="opc-btn opc-btn-ghost opc-btn-xs opc-chat-dispatch-bar-jump"
            data-testid="org-dispatch-strip-jump"
            onClick={() => handleJump(primary.dispatch)}
          >
            {t('opcHub.actions.openDepartmentChat')}
          </button>
        )}
        <button
          type="button"
          class="opc-dispatch-icon-btn"
          data-testid="org-dispatch-strip-dismiss"
          aria-label={t('opcHub.dispatchStrip.dismiss')}
          title={t('opcHub.dispatchStrip.dismiss')}
          onClick={dismissAllVisible}
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>

      {expanded && (
        <div
          id={panelId}
          class="opc-chat-dispatch-panel"
          data-testid="org-dispatch-strip-panel"
        >
          {displayed.map(({ dispatch, liveRuntime }) => (
            <OrgDispatchChatCard
              key={`${dispatch.dispatchId}:${dispatch.targetUnitId}`}
              dispatch={dispatch}
              departmentName={unitsById.get(dispatch.targetUnitId)}
              liveRuntime={liveRuntime}
              compact
              onJumpToDepartment={handleJump}
              onDismiss={dismissOne}
            />
          ))}
        </div>
      )}
    </div>
  );
}
