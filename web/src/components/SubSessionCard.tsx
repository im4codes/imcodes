/**
 * SubSessionCard — preview card showing live chat/terminal content for a sub-session.
 * Content renders at native size (no scaling) — card acts as a clipped viewport.
 * Right-edge drag handle lets user resize width independently per card.
 */
import { useRef, useState, useCallback, useMemo, useEffect } from 'preact/hooks';
import { memo } from 'preact/compat';
import { useCoalescedFrame } from '../hooks/useCoalescedFrame.js';
import type { JSX } from 'preact';
import { useTranslation } from 'react-i18next';
import { resizeHandleHoverEvents } from './window-resize.js';
import { isIncognitoSession } from '@shared/session-incognito-types.js';
import { ChatView } from './ChatView.js';
import { SubSessionTaskTitle } from './SubSessionTaskTitle.js';
import { resolveContextWindow } from '../model-context.js';
import { subSessionModelPresentation } from '../model-label.js';
import { TerminalView } from './TerminalView.js';
import { TerminalTextPreview } from './TerminalTextPreview.js';
import { requestActiveTimelineRefreshAfterUserAction, useTimeline } from '../hooks/useTimeline.js';
import { cancelSessionViaHttp } from '../api.js';
import { getCurrentAuthUserId } from '../stores/auth-scope.js';
import { dispatchSessionSend } from '../session-send-transport.js';
import {
  enqueueReconnectOutboxEntry,
  flushReconnectOutboxForScope,
  hasPendingReconnectOutboxEntries,
  markReconnectOutboxEntryHttpAccepted,
  markReconnectOutboxEntryRetryable,
  resolveMatchedReconnectWs,
  resolveScopedAccountUserId,
} from '../util/reconnect-send-outbox.js';
import {
  formatSessionSendErrorMessage,
  isTerminalSessionSendError,
} from '../util/send-error-classification.js';
import { notifyShareCancelFailure, shareCancelFailureFromHttpError, trackShareCancelCommand } from '../share-cancel-feedback.js';
import type { WsClient } from '../ws-client.js';
import type { TerminalDiff } from '../types.js';
import type { SubSession } from '../hooks/useSubSessions.js';
import { getActiveThinkingTs, isVisuallyBusy } from '../thinking-utils.js';
import { resolveAuthoritativeTimelineSignals } from '../session-live-status.js';
import { StableSessionControls as SessionControls } from './StableSessionControls.js';
import type { SessionInfo } from '../types.js';
import { IdleFlashLayer } from './IdleFlashLayer.js';
import { useIdleFlashPlayback } from '../hooks/useIdleFlashPlayback.js';
import { useTerminalRawHold } from '../hooks/useTerminalRawHold.js';
import { isTransportRuntime, resolveSubSessionRuntimeType } from '../runtime-type.js';
import { extractLatestUsage } from '../usage-data.js';
import { doesTimelineEventMatchSessionInstance } from '../session-state-updates.js';
import { isAuthoritativeUsageContextWindowSource } from '@shared/usage-context-window.js';
import { resolveEffectiveSessionModel } from '@shared/session-model.js';
import { loadLegacyCodexModelPreferenceForModelessSession } from '../codex-model-preference.js';
import { DEFAULT_SUBSESSION_ACCENT_COLOR } from '../subsession-accent-colors.js';
import type { SharedStateSummary } from '../tab-sharing-ui.js';
import { SharedStateIndicator } from './SharedStateIndicator.js';
import { useAliases } from '../hooks/useAliases.js';
import { buildAliasSendExtra } from '../util/alias-send.js';
import { parseAliasMarkers } from '@shared/alias-types.js';
import { useMachines } from '../hooks/useMachines.js';
import { buildMachineSendExtra } from '../util/machine-send.js';
import { CODEBUDDY_PROVIDER_IDS } from '@shared/codebuddy.js';
import { DOUBAO_CLI_PROVIDER_ID } from '@shared/doubao-cli.js';
import { HERMES_AGENT_PROVIDER_ID } from '@shared/hermes-agent.js';
import { TRAE_CLI_PROVIDER_ID } from '@shared/trae-cli.js';
import { AGY_SDK_PROVIDER_ID } from '@shared/agy-agent.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE } from '@shared/agent-types.js';
import { recordPerfRender } from '../perf-render-debug.js';
import { triggerHaptic } from '../util/haptics.js';
import { doesWsMatchTarget } from '../ws-target-guard.js';
import { normalizeRelayOrigin } from '../multi-relay.js';

const TYPE_ICON: Record<string, string> = {
  'claude-code': '⚡',
  'claude-code-sdk': '⚡',
  [CLAUDE_CODE_CLI_SDK_AGENT_TYPE]: '⚡',
  'codex': '📦',
  'codex-sdk': '📦',
  'copilot-sdk': '🧭',
  'cursor-headless': '➤',
  'opencode-sdk': '🔆',
  'opencode': '🔆',
  'openclaw': '☁️',
  'qwen': '千',
  'grok-sdk': '𝕏',
  'kimi-sdk': '月',
  [HERMES_AGENT_PROVIDER_ID]: 'H',
  [AGY_SDK_PROVIDER_ID]: 'A',
  'deepseek-harness': '🐳',
  pi: 'π',
  [CODEBUDDY_PROVIDER_IDS.CHINA]: '云',
  [CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]: 'CB',
  [TRAE_CLI_PROVIDER_ID]: 'T',
  [DOUBAO_CLI_PROVIDER_ID]: '豆',
  'shell': '🐚',
  'script': '🔄',
};

const STATE_BADGE: Record<string, string> = {
  starting: '…',
  stopping: '…',
  unknown: '?',
  stopped: '■',
  idle: '●',
  error: '⚠️',
};


interface Props {
  sub: SubSession;
  ws: WsClient | null;
  connected: boolean;
  isOpen: boolean;
  isFocused?: boolean;
  idleFlashToken?: number;
  onOpen: () => void;
  onClose?: () => void;
  onRestart?: () => void;
  onDiff: (sessionName: string, apply: (d: TerminalDiff) => void) => void | (() => void);
  onHistory: (sessionName: string, apply: (c: string) => void) => void;
  cardW?: number;
  cardH?: number;
  quickData?: import('./QuickInputPanel.js').UseQuickDataResult;
  sessions?: import('../types.js').SessionInfo[];
  subSessions?: Array<{ sessionName: string; type: string; label?: string | null; state: string; parentSession?: string | null }>;
  serverId?: string;
  externalRelayOrigin?: string | null;
  onTransportConfigSaved?: (subId: string, transportConfig: Record<string, unknown> | null) => void;
  /** Whether this sub-session is participating in an active P2P discussion. */
  inP2p?: boolean;
  /** Whether this sub-session is pinned in the sub-session bar. */
  pinned?: boolean;
  /** Whether pinning also excludes this sub-session from Task Pairs. */
  pinExcludesPairs?: boolean;
  sharedState?: SharedStateSummary | null;
  accentColor?: string;
  previewHydrateDelayMs?: number;
  sequenceNumber?: number;
}

function loadCardW(id: string, fallback: number): number {
  try {
    const v = localStorage.getItem(`rcc_subcard_w_${id}`);
    if (v) return Math.max(200, Math.min(1200, parseInt(v)));
  } catch { /* ignore */ }
  return fallback;
}

function buildCompactSessionInfo(sub: SubSession): SessionInfo {
  return {
    name: sub.sessionName,
    project: sub.sessionName,
    role: 'w1',
    agentType: sub.type,
    state: (sub.state as SessionInfo['state']) ?? 'unknown',
    label: sub.label ?? null,
    projectDir: sub.cwd ?? undefined,
    runtimeType: resolveSubSessionRuntimeType(sub),
    sessionInstanceId: sub.sessionInstanceId ?? undefined,
    runtimeEpoch: sub.runtimeEpoch ?? undefined,
    providerId: sub.providerId ?? undefined,
    ccPreset: sub.ccPresetId ?? undefined,
    qwenModel: sub.qwenModel ?? undefined,
    qwenAuthType: sub.qwenAuthType ?? undefined,
    qwenAvailableModels: sub.qwenAvailableModels ?? undefined,
    codexAvailableModels: sub.codexAvailableModels ?? undefined,
    requestedModel: sub.requestedModel ?? undefined,
    activeModel: sub.activeModel ?? undefined,
    modelDisplay: sub.modelDisplay ?? undefined,
    planLabel: sub.planLabel ?? undefined,
    quotaLabel: sub.quotaLabel ?? undefined,
    quotaUsageLabel: sub.quotaUsageLabel ?? undefined,
    quotaMeta: sub.quotaMeta ?? undefined,
    effort: sub.effort ?? undefined,
    transportConfig: sub.transportConfig ?? undefined,
    supervisionMode: sub.supervisionMode ?? undefined,
    supervisionHeartbeat: sub.supervisionHeartbeat ?? undefined,
    transportPendingMessages: sub.transportPendingMessages ?? undefined,
    transportPendingMessageEntries: sub.transportPendingMessageEntries ?? undefined,
    transportPendingMessageVersion: sub.transportPendingMessageVersion ?? undefined,
    incognito: sub.incognito,
  };
}

function SubSessionCardImpl({ sub, ws, connected, isOpen, isFocused, idleFlashToken, onOpen, onClose, onRestart, onDiff, onHistory, cardW = 350, cardH = 250, quickData, sessions, subSessions, serverId, externalRelayOrigin: externalRelayOriginProp, onTransportConfigSaved, inP2p, pinned = false, pinExcludesPairs = false, sharedState, accentColor = DEFAULT_SUBSESSION_ACCENT_COLOR, previewHydrateDelayMs = 160, sequenceNumber }: Props) {
  recordPerfRender('SubSessionCard');
  const { t } = useTranslation();
  const normalizedPropRelayOrigin = externalRelayOriginProp !== undefined
    ? (externalRelayOriginProp ? normalizeRelayOrigin(externalRelayOriginProp) : null)
    : undefined;
  const wsMatchesTarget = ws ? doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin) : false;
  const matchedWs = wsMatchesTarget ? ws : null;
  const resolvedExternalRelayOrigin = normalizedPropRelayOrigin !== undefined
    ? normalizedPropRelayOrigin
    : (matchedWs?.getExternalRelayOrigin?.() ? normalizeRelayOrigin(matchedWs.getExternalRelayOrigin()) : null);
  // Shared alias data so the compact card's plain-text composer resolves
  // `;;(name)` markers the same way the main SessionControls composer does
  // (audit finding Cx1-2). The value map rides out-of-band in `extra`; markers
  // in the text are never expanded client-side.
  const { aliases: aliasAll, loaded: aliasLoaded, error: aliasError } = useAliases();
  // Shared machine data so the compact card resolves `^^(name)` markers to the
  // out-of-band `resolvedMachines` hint the same way SessionControls does. No
  // fail-closed gate (unlike aliases): an unresolved marker stays literal.
  const { machines: machineAll } = useMachines();
  const activeIdleFlashToken = useIdleFlashPlayback(idleFlashToken, isOpen || isFocused);
  const isShell = sub.type === 'shell' || sub.type === 'script';
  const [timelineHydrated, setTimelineHydrated] = useState(() => isOpen || isFocused === true);
  useEffect(() => {
    if (isShell || timelineHydrated) return;
    if (isOpen || isFocused) {
      setTimelineHydrated(true);
      return;
    }
    const timer = setTimeout(() => setTimelineHydrated(true), Math.max(0, previewHydrateDelayMs));
    return () => clearTimeout(timer);
  }, [isFocused, isOpen, isShell, previewHydrateDelayMs, timelineHydrated]);
  // Shell/script sub-sessions are terminal-only; they have no chat timeline
  // to attach optimistic bubbles to. For everything else we pull the
  // optimistic helpers so the card input behaves like the main-session pane
  // (message goes straight to the timeline with a spinner, reconciled by the
  // daemon echo).
  const timeline = isShell
    ? { events: [], refreshing: false, addOptimisticUserMessage: undefined, removeOptimisticMessage: undefined, retryOptimisticMessage: undefined }
    : useTimeline(sub.sessionName, ws, serverId, {
      ...(normalizedPropRelayOrigin !== undefined ? { externalRelayOrigin: normalizedPropRelayOrigin } : {}),
      // Only the focused card owns opportunistic recovery. Open-but-unfocused
      // cards remain visible/subscribed below, and catch up when focused,
      // without multiplying resume work by the number of open cards.
      // When the corresponding floating window is open it is the sole active
      // presentation. The bar card remains a passive preview; otherwise the
      // same session owns two hook-local recovery timers and can issue the
      // same resume fetch twice before either request records its cooldown.
      isActiveSession: !!isFocused && !isOpen,
      // Keep the live timeline hook attached even while preview hydration is
      // delayed. Without this, sub-session cards miss the typewriter phase and
      // only jump to cached/final text when the timer flips `timelineHydrated`.
      isVisible: timelineHydrated || isOpen || !!isFocused,
      // Cards are collapsed previews; a promoted/open window owns the full stream.
      subscriptionMode: 'summary',
      incognito: sub.incognito,
      authoritativeSessionState: sub.state,
      ...(sub.authoritativeIdleAt !== undefined ? { authoritativeIdleAt: sub.authoritativeIdleAt } : {}),
      ...(sub.sessionInstanceId !== undefined ? { sessionInstanceId: sub.sessionInstanceId } : {}),
      ...(sub.runtimeEpoch !== undefined ? { runtimeEpoch: sub.runtimeEpoch } : {}),
    });
  const { events, refreshing } = timeline;
  const addOptimisticUserMessage = 'addOptimisticUserMessage' in timeline ? timeline.addOptimisticUserMessage : undefined;
  const markOptimisticFailed = 'markOptimisticFailed' in timeline ? timeline.markOptimisticFailed : undefined;
  const removeOptimisticMessage = 'removeOptimisticMessage' in timeline ? timeline.removeOptimisticMessage : undefined;
  const retryOptimisticMessage = 'retryOptimisticMessage' in timeline ? timeline.retryOptimisticMessage : undefined;
  const forceRefresh = 'forceRefresh' in timeline ? timeline.forceRefresh : undefined;
  const termScrollRef = useRef<(() => void) | null>(null);
  const chatScrollRef = useRef<(() => void) | null>(null);
  // Stable identity: an inline arrow here changed on every render and defeated
  // ChatView's memo, which is the whole reason an idle card costs nothing.
  const setChatScrollFn = useCallback((fn: () => void) => { chatScrollRef.current = fn; }, []);
  const cardInputRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const agentTag = isShell ? (sub.shellBin?.split(/[/\\]/).pop() ?? 'shell') : sub.type;
  const label = sub.label ? `${sub.label} · ${agentTag}` : agentTag;
  const icon = TYPE_ICON[sub.type] ?? '⚡';
  const badge = STATE_BADGE[sub.state];
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [quickPanelOpen, setQuickPanelOpen] = useState(false);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [quickCollabOpenNonce, setQuickCollabOpenNonce] = useState(0);
  const handleOpenQuickCollabManager = useCallback(() => {
    setQuickCollabOpenNonce((n) => n + 1);
  }, []);

  // Shell/script cards render a live xterm preview. Keep the raw stream held for
  // the card's lifetime (focus-independent) — see useTerminalRawHold. Shell has
  // no passive terminal history, so the hold is the only thing keeping it live.
  useTerminalRawHold(ws, connected, isShell, sub.sessionName);

  // ── Retry failed send ─────────────────────────────────────────────────────
  // Same contract as SessionPane / SubSessionWindow. Shell/script sub-sessions
  // don't expose the optimistic helpers (no chat timeline), so the handler
  // becomes a no-op there.
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const handleResendFailed = useCallback((commandId: string, text: string) => {
    if ((!ws && !serverId) || !retryOptimisticMessage) return;
    const failedEvent = eventsRef.current.find(
      (e) => e.type === 'user.message'
        && e.payload.failed === true
        && e.payload.commandId === commandId,
    );
    const resendExtra = failedEvent && typeof failedEvent.payload._resendExtra === 'object'
      ? (failedEvent.payload._resendExtra as Record<string, unknown>)
      : undefined;
    const attachmentsFromFailure = failedEvent && Array.isArray(failedEvent.payload.attachments)
      ? (failedEvent.payload.attachments as Array<Record<string, unknown>>)
      : undefined;
    const newCommandId = globalThis.crypto?.randomUUID?.()
      ?? `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try {
      const scopedWs = resolveMatchedReconnectWs(ws, serverId, normalizedPropRelayOrigin);
      const retryScope = {
        externalRelayOrigin: normalizedPropRelayOrigin,
        accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
        serverId,
        sessionName: sub.sessionName,
      };
      // Retry replays the ORIGINAL send verbatim: `resendExtra` already carries
      // the alias A′ map from the first compose, so we do NOT re-resolve here.
      dispatchSessionSend(ws, serverId, {
        sessionName: sub.sessionName,
        text,
        ...(resendExtra ?? {}),
        commandId: newCommandId,
      }, (err) => {
        markOptimisticFailed?.(newCommandId, formatSessionSendErrorMessage(err));
      }, () => {
        markReconnectOutboxEntryHttpAccepted(retryScope, newCommandId, scopedWs);
      }, {
        ...(normalizedPropRelayOrigin !== undefined ? { externalRelayOrigin: normalizedPropRelayOrigin } : {}),
        onTransientHttpFailure: () => {
          markReconnectOutboxEntryRetryable(retryScope, newCommandId, undefined, scopedWs);
        },
      });
    } catch {
      return;
    }
    retryOptimisticMessage(commandId, newCommandId, text, {
      ...(attachmentsFromFailure ? { attachments: attachmentsFromFailure } : {}),
      ...(resendExtra ? { resendExtra } : {}),
    });
  }, [markOptimisticFailed, normalizedPropRelayOrigin, retryOptimisticMessage, serverId, sub.sessionName, ws]);

  // Build a SessionInfo for SessionControls compact mode
  const sessionInfo = useMemo<SessionInfo>(() => ({
    ...buildCompactSessionInfo(sub),
    sharedState,
  }), [sharedState, sub]);

  const scheduleFollowFrame = useCoalescedFrame();
  const forceFollowLatest = useCallback(() => {
    if (isShell) termScrollRef.current?.();
    else chatScrollRef.current?.();
    const el = previewRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      setShowScrollBtn(false);
    }
  }, [isShell]);

  const handleCardSend = useCallback(() => {
    const text = cardInputRef.current?.value?.trim();
    if (!text) return;
    // Fail-safe (Cx1-4): don't send literal markers with an empty/stale map.
    // Keep the draft so the user can retry once the alias list settles.
    if (parseAliasMarkers(text).length > 0 && (!aliasLoaded || aliasError != null)) {
      console.warn('sub-session send blocked: alias list not loaded; preserving draft');
      return;
    }
    const aliasExtra = buildAliasSendExtra(text, aliasAll);
    // Machine resolution rides alongside the alias map. No fail-closed check:
    // an unresolved `^^(name)` marker is left literal (the server re-validates).
    const machineExtra = buildMachineSendExtra(text, machineAll);
    const resendExtra = { ...aliasExtra, ...machineExtra };
    const commandId = globalThis.crypto?.randomUUID?.()
      ?? `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const hasResendExtra = Object.keys(resendExtra).length > 0;
    const scopedWs = resolveMatchedReconnectWs(ws, serverId, normalizedPropRelayOrigin);
    if (!serverId && !scopedWs) {
      return;
    }
    const cardScope = {
      externalRelayOrigin: normalizedPropRelayOrigin,
      accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
      serverId,
      sessionName: sub.sessionName,
    };
    let sendSettled = false;
    try {
      // Single-flight FIFO: when disconnected or a head entry is still pending/in-flight,
      // enqueue FIRST and let the serial outbox dispatcher send in strict order.
      if (!ws || !ws.connected || hasPendingReconnectOutboxEntries(cardScope, scopedWs)) {
        enqueueReconnectOutboxEntry({
          scope: cardScope,
          commandId,
          text,
          extra: hasResendExtra ? resendExtra : undefined,
          initialNextRetryAtMs: Date.now(),
          ws: scopedWs,
          onTerminalError: (id, termErr) => {
            sendSettled = true;
            markOptimisticFailed?.(id, formatSessionSendErrorMessage(termErr));
          },
        });
        if (ws?.connected || serverId) {
          void flushReconnectOutboxForScope(cardScope, { ws: scopedWs });
        }
        requestActiveTimelineRefreshAfterUserAction();
      } else {
        dispatchSessionSend(ws, serverId, { sessionName: sub.sessionName, text, ...resendExtra, commandId }, (err) => {
          sendSettled = true;
          markOptimisticFailed?.(commandId, formatSessionSendErrorMessage(err));
        }, () => {
          markReconnectOutboxEntryHttpAccepted(cardScope, commandId, scopedWs);
        }, {
          ...(normalizedPropRelayOrigin !== undefined ? { externalRelayOrigin: normalizedPropRelayOrigin } : {}),
          onTransientHttpFailure: () => {
            if (sendSettled) return;
            enqueueReconnectOutboxEntry({
              scope: cardScope,
              commandId,
              text,
              extra: hasResendExtra ? resendExtra : undefined,
              ws: scopedWs,
              everOfflineOrFailed: true,
              onTerminalError: (id, termErr) => markOptimisticFailed?.(id, formatSessionSendErrorMessage(termErr)),
            });
            markReconnectOutboxEntryRetryable(cardScope, commandId, undefined, scopedWs);
          },
        });
        requestActiveTimelineRefreshAfterUserAction();
      }
    } catch (err) {
      if (isTerminalSessionSendError(err)) {
        sendSettled = true;
        // Surface an actionable failed bubble once instead of silently dropping!
        if (hasResendExtra) {
          addOptimisticUserMessage?.(text, commandId, { resendExtra });
        } else {
          addOptimisticUserMessage?.(text, commandId);
        }
        markOptimisticFailed?.(commandId, formatSessionSendErrorMessage(err));
        return;
      }
      enqueueReconnectOutboxEntry({
        scope: cardScope,
        commandId,
        text,
        extra: hasResendExtra ? resendExtra : undefined,
        ws: scopedWs,
        onTerminalError: (id, termErr) => markOptimisticFailed?.(id, formatSessionSendErrorMessage(termErr)),
      });
    }
    // Preserve both aliasExtra and machineExtra on the optimistic bubble so a
    // later retry re-sends them verbatim.
    if (hasResendExtra) {
      addOptimisticUserMessage?.(text, commandId, { resendExtra });
    } else {
      addOptimisticUserMessage?.(text, commandId);
    }
    if (cardInputRef.current) cardInputRef.current.value = '';
    scheduleFollowFrame(() => { forceFollowLatest(); });
  }, [addOptimisticUserMessage, aliasAll, aliasError, aliasLoaded, machineAll, markOptimisticFailed, normalizedPropRelayOrigin, serverId, ws, sub.sessionName, forceFollowLatest, scheduleFollowFrame]);

  const handleTransportStop = useCallback(() => {
    // Stop is highest-priority — must fire even when the WS is briefly in
    // probe-state (`_connected = false` during the post-resume ping/pong
    // window). Previous behavior gated on `connected` AND swallowed any
    // throw silently, so a stop tap landing during a visibility/focus
    // tick disappeared. Now: skip the probe gate, try urgent WS first,
    // fall back to HTTP on throw, surface only if both fail. The state
    // gate (already-stopped / stopping) stays — those are valid no-ops.
    if (sub.state === 'stopped' || sub.state === 'stopping') return;
    const payload = {
      sessionName: sub.sessionName,
      commandId: globalThis.crypto?.randomUUID?.() ?? `cancel-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      ...(sharedState?.activeDispatchId ? { observedDispatchId: sharedState.activeDispatchId } : {}),
    };
    const explicitAccountUserId = !resolvedExternalRelayOrigin && wsMatchesTarget
      ? ws?.getExplicitAccountUserId?.()
      : undefined;
    const cancelAccountUserId = resolvedExternalRelayOrigin
      ? null
      : (explicitAccountUserId ?? getCurrentAuthUserId());
    const cancelScope = {
      session: sub.sessionName,
      serverId: serverId ?? null,
      externalRelayOrigin: resolvedExternalRelayOrigin ?? null,
      accountUserId: cancelAccountUserId ?? null,
    };
    trackShareCancelCommand(payload.commandId, cancelScope);
    let wsThrown: unknown = null;
    if (ws && doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin)) {
      try {
        ws.sendSessionCommandUrgent('cancel', payload);
        requestActiveTimelineRefreshAfterUserAction();
        return;
      } catch (err) {
        wsThrown = err;
      }
    }
    if (serverId) {
      void cancelSessionViaHttp(
        serverId,
        payload,
        ...(resolvedExternalRelayOrigin
          ? [{ externalRelayOrigin: resolvedExternalRelayOrigin }]
          : explicitAccountUserId !== undefined
            ? [{ accountUserId: explicitAccountUserId }]
            : []),
      ).catch((httpErr) => {
        const refusal = shareCancelFailureFromHttpError(httpErr);
        if (refusal) {
          notifyShareCancelFailure({
            ...refusal,
            commandId: payload.commandId,
            ...cancelScope,
          });
        }
        // eslint-disable-next-line no-console
        console.warn('handleTransportStop: WS + HTTP both failed', { wsThrown, httpErr });
      });
      requestActiveTimelineRefreshAfterUserAction();
      return;
    }
    // No WS, no serverId → nowhere to send. Surface so it's not invisible.
    // eslint-disable-next-line no-console
    console.warn('handleTransportStop: no transport available', { wsThrown });
  }, [ws, wsMatchesTarget, sub.sessionName, sub.state, serverId, normalizedPropRelayOrigin, resolvedExternalRelayOrigin, sharedState?.activeDispatchId]);

  const timelineLastEventTs = events.length > 0 ? (events[events.length - 1]?.ts ?? null) : null;
  const busy = useMemo(() => {
    const resolved = resolveAuthoritativeTimelineSignals({
      sessionState: sub.state,
      authoritativeIdleAt: sub.authoritativeIdleAt,
      timelineLastEventTs,
      activeThinkingTs: getActiveThinkingTs(events),
    });
    return isVisuallyBusy(sub.state, !!resolved.activeThinkingTs);
  }, [events, sub.authoritativeIdleAt, sub.state, timelineLastEventTs]);
  // Summary cards receive frequent session.state/agent.status frames. Those
  // frames do not change the rendered transcript, so they must not trigger a
  // layout read/write scroll pass for every open card. Follow only when the
  // chronological tail is actual chat/terminal content.
  const latestContentToken = (() => {
    const event = events[events.length - 1];
    if (!event || !(
      event.type === 'assistant.text'
      || event.type === 'tool.call'
      || event.type === 'tool.result'
      || event.type === 'user.message'
    )) return '';
    const text = typeof event.payload.text === 'string' ? event.payload.text : '';
    return event.eventId + ':' + event.seq + ':' + text;
  })();
  // Preview cards always follow the latest content.
  useEffect(() => {
    const el = previewRef.current;
    if (!el) return;
    const handleScroll = () => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      setShowScrollBtn(!atBottom);
    };
    el.addEventListener('scroll', handleScroll, { passive: true });
    handleScroll();
    return () => el.removeEventListener('scroll', handleScroll);
  }, []);
  // Coalesced: a raw rAF here queued one uncancelled callback per timeline
  // update. With the display asleep nothing drains that queue, so a long
  // lock plus several open cards built a backlog the browser then ran in a
  // single post-unlock frame. See useCoalescedFrame for the full rationale.
  useEffect(() => {
    scheduleFollowFrame(() => { forceFollowLatest(); });
  }, [latestContentToken, sub.state, forceFollowLatest, scheduleFollowFrame]);
  const scrollToBottom = useCallback(() => {
    forceFollowLatest();
  }, [forceFollowLatest]);

  const matchingUsageEvents = useMemo(
    () => events.filter((e) => e.type === 'usage.update' && doesTimelineEventMatchSessionInstance(e, sub)),
    [events, sub],
  );
  const lastUsage = useMemo(() => {
    return extractLatestUsage(matchingUsageEvents);
  }, [matchingUsageEvents]);

  // Model may appear in any usage.update event — not only ones with inputTokens
  const detectedModel = useMemo(() => {
    for (let i = matchingUsageEvents.length - 1; i >= 0; i--) {
      if (matchingUsageEvents[i].payload.model) {
        return matchingUsageEvents[i].payload.model as string;
      }
    }
    return null;
  }, [matchingUsageEvents]);

  const legacyCodexModel = useMemo(() => loadLegacyCodexModelPreferenceForModelessSession(sub, detectedModel, lastUsage?.model), [sub, detectedModel, lastUsage]);
  const effectiveModel = useMemo(() => resolveEffectiveSessionModel(sub, detectedModel, lastUsage?.model, legacyCodexModel), [sub, detectedModel, lastUsage, legacyCodexModel]);
  const model = useMemo(() => subSessionModelPresentation(effectiveModel, lastUsage?.model), [effectiveModel, lastUsage]);

  // Per-card width override (persisted in localStorage)
  const [localW, setLocalW] = useState(() => loadCardW(sub.id, cardW));
  const draggingRef = useRef(false);

  // Use localW unless the global cardW has changed (reset local override)
  const effectiveW = localW;

  // Pointer-based resize — setPointerCapture routes all pointer events to the
  // handle element, bypassing the parent's HTML5 draggable mechanism entirely.
  const onResizePointerDown = useCallback((e: PointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
    draggingRef.current = true;
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = effectiveW;

    const onMove = (pe: PointerEvent) => {
      setLocalW(Math.max(200, Math.min(1200, startW + (pe.clientX - startX))));
    };
    const onUp = (pe: PointerEvent) => {
      draggingRef.current = false;
      const newW = Math.max(200, Math.min(1200, startW + (pe.clientX - startX)));
      setLocalW(newW);
      try { localStorage.setItem(`rcc_subcard_w_${sub.id}`, String(newW)); } catch { /* ignore */ }
      target.releasePointerCapture(pe.pointerId);
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
  }, [effectiveW, sub.id]);

  return (
    <div
      class={`subcard${sub.incognito ? ' incognito' : ''}${isOpen ? ' subcard-open' : ''}${isFocused ? ' subcard-focused' : ''}${busy ? ' subcard-running-pulse' : ''}${quickPanelOpen ? ' subcard-quick-open' : ''}${overlayOpen ? ' subcard-overlay-open' : ''}`}
      style={{ width: effectiveW, height: cardH, minWidth: effectiveW, position: 'relative', '--subsession-accent-color': accentColor, '--subcard-h': `${cardH}px` } as JSX.CSSProperties}
      onClick={() => { if (!draggingRef.current) onOpen(); }}
    >
      {activeIdleFlashToken ? <IdleFlashLayer key={`subcard-idle-${activeIdleFlashToken}`} variant="frame" /> : null}
      {/* Header */}
      <div class={`subcard-header${typeof sequenceNumber === 'number' && sequenceNumber > 0 ? ' has-seq' : ''}`}>
        {typeof sequenceNumber === 'number' && sequenceNumber > 0 && (
          <sup class="subcard-seq" data-testid={`subsession-seq-${sub.id}`}>
            {sequenceNumber}
          </sup>
        )}
        <span class="subcard-icon">{icon}</span>
        {pinned && (() => {
          const pinnedText = pinExcludesPairs
            ? t('session.pinned_excludes_pairs', { defaultValue: 'Pinned (excluded from Task Pairs)' })
            : t('session.pinned', { defaultValue: 'Pinned' });
          return <span class="subcard-pin" aria-label={pinnedText} title={pinnedText}>📌</span>;
        })()}
        <span class="subcard-label"><SubSessionTaskTitle sessionName={sub.sessionName} serverId={serverId ?? sub.serverId} fallback={label} /></span>
        {inP2p && <span class="p2p-tag">{t('session.p2p_tag')}</span>}
        <SharedStateIndicator state={sharedState} iconOnly />
        {badge && <span class="subcard-badge">{badge}</span>}
        {busy && <span class="subcard-running">●</span>}
        {model.label && <span class="subcard-model" title={model.title}>{model.label}</span>}
        {sub.ccPresetId && <span class="subcard-custom-api" title={`Custom API: ${sub.ccPresetId}`}>◉</span>}
        {lastUsage && (() => {
          const ctx = resolveContextWindow(
            lastUsage.contextWindow,
            effectiveModel,
            1_000_000,
            { preferExplicit: isAuthoritativeUsageContextWindowSource(lastUsage.contextWindowSource) },
          );
          const total = lastUsage.inputTokens + lastUsage.cacheTokens;
          const totalPct = Math.min(100, total / ctx * 100);
          const cachePct = Math.min(totalPct, lastUsage.cacheTokens / ctx * 100);
          const newPct = totalPct - cachePct;
          const fmt = (n: number) => n >= 1000000 ? `${(n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1)}M` : n >= 1000 ? `${(n / 1000).toFixed(0)}k` : String(n);
          const pctStr = totalPct < 1 ? totalPct.toFixed(1) : totalPct.toFixed(0);
          const tip = [
            effectiveModel ?? '',
            `Context: ${fmt(total)} / ${fmt(ctx)} (${pctStr}%)`,
            `  New: ${fmt(lastUsage.inputTokens)}  Cache: ${fmt(lastUsage.cacheTokens)}`,
          ].filter(Boolean).join('\n');
          return (
            <div class="subcard-ctx-bar" title={tip}>
              <div class="subcard-ctx-cache" style={{ width: `${cachePct}%` }} />
              <div class="subcard-ctx-input" style={{ width: `${newPct}%`, left: `${cachePct}%` }} />
            </div>
          );
        })()}
      </div>

      {/* Preview — scrollable, auto-scrolls to bottom on new content */}
      <div style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <div class={`subcard-preview${isShell ? ' subcard-preview-terminal' : ''}`} ref={previewRef}>
          {isShell && (isOpen || isFocused) ? (
            <TerminalView
              sessionName={sub.sessionName}
              ws={ws}
              connected={connected}
              preview
              mobileInput
              onDiff={(apply) => onDiff(sub.sessionName, apply)}
              onHistory={(apply) => onHistory(sub.sessionName, apply)}
              onScrollBottomFn={(fn) => { termScrollRef.current = fn; }}
            />
          ) : isShell ? (
            <TerminalTextPreview
              sessionName={sub.sessionName}
              ws={ws}
              connected={connected}
              onDiff={(apply) => onDiff(sub.sessionName, apply)}
              onHistory={(apply) => onHistory(sub.sessionName, apply)}
              onScrollBottomFn={(fn) => { termScrollRef.current = fn; }}
            />
          ) : (
            <ChatView
              visible={isOpen || isFocused}
              events={events}
              loading={false}
              refreshing={refreshing}
              sessionId={sub.sessionName}
              incognito={isIncognitoSession(sub)}
              onForceSync={forceRefresh}
              onScrollBottomFn={setChatScrollFn}
              {...(externalRelayOriginProp !== undefined ? { externalRelayOrigin: externalRelayOriginProp } : {})}
              onOpenQuickCollabManager={handleOpenQuickCollabManager}
              preview
              serverId={serverId}
              {...(externalRelayOriginProp !== undefined ? { externalRelayOrigin: externalRelayOriginProp } : {})}
              scopeTaskPairs
              agentType={sub.type}
              onResendFailed={handleResendFailed}
            />
          )}
        </div>
        {showScrollBtn && (
          <button class="subcard-scroll-bottom" onClick={(e) => { e.stopPropagation(); scrollToBottom(); }} title={t('p2p.discussions.scroll_bottom')}>↓</button>
        )}
      </div>

      {/* Compact input — reuses SessionControls with @picker, ⚡, 📎, paste upload */}
      <div
        class="subcard-input-area"
        draggable={false}
        onPointerDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
        onTouchMove={(e) => e.stopPropagation()}
        onTouchEnd={(e) => e.stopPropagation()}
        onTouchCancel={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        onDblClick={(e) => e.stopPropagation()}
        onDragStart={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <div class="subcard-input-row">
          {/* Fallback cards do not mount SessionControls. Keep their direct
              cancel, while compact SessionControls uses the ordinary
              queue-aware Stop button in its left toolbar. */}
          {isTransportRuntime(sub) && !quickData && (
            <button
              class="subcard-stop-btn"
              type="button"
              title={t('session.stop')}
              aria-label={t('session.stop')}
              disabled={!connected || sub.state === 'stopped' || sub.state === 'stopping'}
              onClick={(e) => {
                e.stopPropagation();
                triggerHaptic('medium', 20);
                handleTransportStop();
              }}
            >
              ■
            </button>
          )}
          <div class="subcard-input-main">
            {quickData ? (
              <SessionControls
                ws={ws}
                connected={connected}
                activeSession={sessionInfo}
                quickData={quickData}
                compact
                keyboardActive={Boolean(isFocused && !isOpen)}
                quickCollabOpenNonce={quickCollabOpenNonce}
                subSessionId={sub.id}
                onSubStop={onClose}
                onSubRestart={onRestart}
                transportTimelineEvents={events}
                sessions={sessions}
                subSessions={subSessions}
                serverId={serverId}
                {...(externalRelayOriginProp !== undefined ? { externalRelayOrigin: externalRelayOriginProp } : {})}
                detectedModel={effectiveModel}
                onTransportConfigSaved={(transportConfig) => onTransportConfigSaved?.(sub.id, transportConfig)}
                onQuickOpenChange={setQuickPanelOpen}
                onOverlayOpenChange={setOverlayOpen}
                onSend={(_name, text, meta) => {
                  // Inject the optimistic "sending" bubble from the compact
                  // sub-session card — parity with SessionPane and
                  // SubSessionWindow. Shell/script cards have no helper
                  // (no chat timeline) so the call is a no-op there.
                  //
                  // Exception: P2P command sends do not belong in the
                  // sub-session's own chat — they start a discussion run
                  // whose conversation lives in the discussion file.
                  const extras = meta?.extra as Record<string, unknown> | undefined;
                  const isP2pSend = !!extras && (
                    Array.isArray(extras.p2pAtTargets) && extras.p2pAtTargets.length > 0
                    || (typeof extras.p2pMode === 'string' && extras.p2pMode.length > 0)
                    || (extras.p2pSessionConfig != null && typeof extras.p2pSessionConfig === 'object')
                  );
                  if (isP2pSend) return;
                  addOptimisticUserMessage?.(text, meta?.commandId, {
                    ...(meta?.attachments ? { attachments: meta.attachments } : {}),
                    ...(meta?.extra ? { resendExtra: meta.extra } : {}),
                    ...(meta?.queueAppend ? { queueAppend: true } : {}),
                  });
                  if (meta?.commandId && meta.localFailure && isTerminalSessionSendError(meta.localFailure)) {
                    markOptimisticFailed?.(meta.commandId, meta.localFailure);
                  }
                  scrollToBottom();
                }}
                onRemoveOptimisticMessage={removeOptimisticMessage}
                onSendFailed={markOptimisticFailed}
              />
            ) : (
              <input
                ref={cardInputRef}
                class="subcard-input"
                type="text"
                placeholder={t('common.send') + '...'}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.isComposing) {
                    e.preventDefault();
                    handleCardSend();
                  }
                  e.stopPropagation();
                }}
                onClick={(e) => e.stopPropagation()}
              />
            )}
          </div>
        </div>
      </div>

      {/* Resize handle — uses pointer capture to bypass parent's HTML5 draggable */}
      <div
        class="subcard-resize-handle resize-hover-surface"
        {...resizeHandleHoverEvents}
        onPointerDown={onResizePointerDown}
        onClick={(e) => e.stopPropagation()}
      />
    </div>
  );
}

/**
 * The parent session list is rebuilt for every daemon status/state frame. Its
 * records are immutable in practice, but older daemons still send a fresh
 * object for every row even when the card-visible fields did not change. Keep
 * those transport updates from re-rendering every preview card. The timeline
 * hook remains authoritative for content updates inside the card, while this
 * comparator only filters parent prop churn.
 */
function sameCardSession(a: SubSession, b: SubSession): boolean {
  return a.sessionName === b.sessionName
    && a.id === b.id
    && a.type === b.type
    && a.state === b.state
    && a.label === b.label
    && a.cwd === b.cwd
    && a.runtimeType === b.runtimeType
    && a.providerId === b.providerId
    && a.providerSessionId === b.providerSessionId
    && a.sessionInstanceId === b.sessionInstanceId
    && a.runtimeEpoch === b.runtimeEpoch
    && a.requestedModel === b.requestedModel
    && a.activeModel === b.activeModel
    && a.modelDisplay === b.modelDisplay
    && a.planLabel === b.planLabel
    && a.quotaLabel === b.quotaLabel
    && a.quotaUsageLabel === b.quotaUsageLabel
    && a.effort === b.effort
    && a.supervisionMode === b.supervisionMode
    && a.transportPendingMessageVersion === b.transportPendingMessageVersion;
}

export const SubSessionCard = memo(SubSessionCardImpl, (prev, next) => (
  sameCardSession(prev.sub, next.sub)
  && prev.ws === next.ws
  && prev.connected === next.connected
  && prev.isOpen === next.isOpen
  && prev.isFocused === next.isFocused
  && prev.idleFlashToken === next.idleFlashToken
  && prev.cardW === next.cardW
  && prev.cardH === next.cardH
  && prev.quickData === next.quickData
  && prev.serverId === next.serverId
  && prev.externalRelayOrigin === next.externalRelayOrigin
  && prev.inP2p === next.inP2p
  && prev.pinned === next.pinned
  && prev.pinExcludesPairs === next.pinExcludesPairs
  && prev.sharedState === next.sharedState
  && prev.accentColor === next.accentColor
  && prev.previewHydrateDelayMs === next.previewHydrateDelayMs
  && prev.sequenceNumber === next.sequenceNumber
));
