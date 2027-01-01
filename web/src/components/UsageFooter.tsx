/**
 * UsageFooter — shared context bar + usage stats + cost display.
 * Used by both main session (app.tsx) and SubSessionWindow.
 */
import { useEffect, useMemo, useRef, useState, useCallback } from 'preact/hooks';
import { memo } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import { resolveContextWindow } from '../model-context.js';
import { formatModelPresentation } from '../model-label.js';
import { getSessionCost, getWeeklyCost, getMonthlyCost, formatCost } from '../cost-tracker.js';
import { deriveSessionLiveStatus } from '../session-live-status.js';
import type { UsageData } from '../usage-data.js';
import {
  formatProviderQuotaTitle,
  pruneExpiredProviderQuotaMeta,
  type ProviderQuotaMeta,
} from '@shared/provider-quota.js';
import { isAuthoritativeUsageContextWindowSource } from '@shared/usage-context-window.js';
import { CAPACITY_RETRY_ACTIVITY_DETAIL_PREFIX } from '@shared/capacity-retry.js';
import { usePref, parseBooleanish } from '../hooks/usePref.js';
import { useNonDeveloperMode } from '../hooks/useNonDeveloperMode.js';
import { PREF_KEY_SHOW_TOOL_CALLS } from '../constants/prefs.js';
import { CLAUDE_WEEKLY_QUOTA_PREF_KEY } from '@shared/claude-quota.js';
import { AGY_SDK_PROVIDER_ID } from '@shared/agy-agent.js';
import { CodexResetCredits } from './CodexResetCredits.js';
import { AgyResetCredits } from './AgyResetCredits.js';
import { CodexCreditBalance } from './CodexCreditBalance.js';
import type { WsClient } from '../ws-client.js';
import type { ExecutionCloneLaunchState } from '../hooks/useExecutionCloneLaunch.js';
import {
  ACK_FAILURE_ACK_TIMEOUT,
  ACK_FAILURE_DAEMON_OFFLINE,
} from '@shared/ack-protocol.js';
import {
  isCompactProviderQuotaAgent,
  ProviderQuotaLine,
  useProviderQuotaLabel,
} from './ProviderQuotaLine.js';
import { recordPerfRender } from '../perf-render-debug.js';
import { useNowTicker } from '../hooks/useNowTicker.js';
import { getContainedDurationWidth } from '../util/tool-duration.js';
import {
  resolveEffectiveSessionUsage,
  sameUsageData,
  useSessionLiveUsage,
} from '../stores/session-usage-store.js';

interface Props {
  usage: UsageData;
  sessionName: string;
  sessionState?: string | null;
  agentType?: string | null;
  modelOverride?: string | null;
  planLabel?: string | null;
  quotaLabel?: string | null;
  quotaUsageLabel?: string | null;
  quotaMeta?: ProviderQuotaMeta | null;
  /** Codex pay-as-you-go usage credit balance — see shared/codex-credit-history.ts. */
  codexCreditsBalance?: string | null;
  codexCreditsUnlimited?: boolean | null;
  /** Show cost tracking (requires costUsd events to have been recorded). */
  showCost?: boolean;
  /** Active thinking timestamp — shows elapsed time spinner. */
  activeThinkingTs?: number | null;
  /** Status text from agent (e.g. "Reading file..."). */
  statusText?: string | null;
  /** Whether the current live tail is an active tool call. */
  activeToolCall?: boolean;
  /** Whether the current timeline tail still has an active transport turn. */
  activeTimelineTurn?: boolean;
  /** Whether this browser is still tracking an unresolved optimistic send. */
  pendingUserSend?: boolean;
  /** Safe transport activity/error detail extracted from session.state payloads. */
  transportActivityDetail?: string | null;
  /** Session-list error reason when no timeline error detail is present. */
  sessionError?: string | null;
  /** Current timestamp for thinking timer (updated every second). */
  now?: number;
  /** Whether the hosting pane/window is currently visible (gates live 1Hz thinking ticker). */
  visible?: boolean;
  /** Dispatches the current composer task to dedicated execution clones. */
  onRunExecutionClones?: () => void;
  runExecutionClonesBusy?: boolean;
  runExecutionClonesDisabled?: boolean;
  runExecutionClonesTitle?: string;
  runExecutionClonesCount?: number;
  runExecutionClonesFeedback?: ExecutionCloneLaunchState;
  /** WS client — enables the Codex reset-credits affordance (codex sessions). */
  wsClient?: WsClient | null;
  connected?: boolean;
  isMobile?: boolean;
  /** Target server ID for scoped cost-ledger lookups. */
  serverId?: string | null;
  /** Target external relay origin (`null` for primary relay) for scoped cost-ledger lookups. */
  externalRelayOrigin?: string | null;
  /** Target explicit account user ID for scoped cost-ledger lookups. */
  accountUserId?: string | null;
  /** Optional session instance identity for live usage-store fencing across restarts. */
  sessionInstanceId?: string | null;
  /** Optional runtime epoch for live usage-store fencing across restarts. */
  runtimeEpoch?: string | number | null;
}

// Keep execution-clone plumbing intact while removing only this compact
// footer entry point. The feature still has its existing handlers/state and
// can be restored deliberately without competing with history refresh here.
const SHOW_EXECUTION_CLONE_LAUNCHER = false;

const fmt = (n: number) =>
  n >= 1000000 ? `${(n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1)}M`
  : n >= 1000 ? `${(n / 1000).toFixed(0)}k`
  : String(n);

const THINKING_SEC_SENTINEL = '__IMCODES_THINKING_SEC__';

const LiveThinkingElapsed = memo(function LiveThinkingElapsed({
  activeThinkingTs,
  visible,
  nowOverride,
  suffix,
}: {
  activeThinkingTs: number;
  visible: boolean;
  nowOverride?: number;
  suffix: string;
}) {
  const liveNow = useNowTicker(visible && nowOverride === undefined);
  const nowMs = nowOverride ?? liveNow;
  const sec = Math.max(0, Math.round((nowMs - activeThinkingTs) / 1000));
  const text = `${sec}${suffix}`;
  const width = getContainedDurationWidth(text.length, 5, 'ch', 1.15);
  return <span class="session-live-status-thinking-sec" style={width ? { width } : undefined}>{text}</span>;
});

const LiveThinkingStatusText = memo(function LiveThinkingStatusText({
  activeThinkingTs,
  visible,
  nowOverride,
}: {
  activeThinkingTs: number;
  visible: boolean;
  nowOverride?: number;
}) {
  const { t } = useTranslation();
  const template = useMemo(() => t('chat.thinking_running', { sec: THINKING_SEC_SENTINEL }), [t]);
  const idx = template.indexOf(THINKING_SEC_SENTINEL);
  if (idx === -1) {
    return (
      <span class="session-live-status-text session-live-status-thinking">
        <LiveThinkingElapsed activeThinkingTs={activeThinkingTs} visible={visible} nowOverride={nowOverride} suffix="" />
      </span>
    );
  }
  const prefix = template.slice(0, idx);
  const rawSuffix = template.slice(idx + THINKING_SEC_SENTINEL.length);
  const inlineSuffix = rawSuffix.length <= 2 ? rawSuffix : '';
  const trailingSuffix = rawSuffix.length <= 2 ? '' : rawSuffix;
  return (
    <span class="session-live-status-text session-live-status-thinking">
      {prefix}
      <LiveThinkingElapsed activeThinkingTs={activeThinkingTs} visible={visible} nowOverride={nowOverride} suffix={inlineSuffix} />
      {trailingSuffix}
    </span>
  );
});

function UsageFooterImpl({ usage: propUsage, sessionName, sessionState, agentType, modelOverride, planLabel, quotaLabel, quotaUsageLabel, quotaMeta, codexCreditsBalance, codexCreditsUnlimited, showCost, activeThinkingTs, statusText, activeToolCall, activeTimelineTurn, pendingUserSend, transportActivityDetail, sessionError, now, visible = true, onRunExecutionClones, runExecutionClonesBusy, runExecutionClonesDisabled, runExecutionClonesTitle, runExecutionClonesCount, runExecutionClonesFeedback, wsClient, connected, isMobile, serverId, externalRelayOrigin, accountUserId, sessionInstanceId, runtimeEpoch }: Props) {
  recordPerfRender('UsageFooter');
  const { t } = useTranslation();
  const liveUsageSnapshot = useSessionLiveUsage(
    { sessionName, serverId, externalRelayOrigin },
    { sessionInstanceId, runtimeEpoch },
    visible !== false,
  );
  const usage = resolveEffectiveSessionUsage(propUsage, liveUsageSnapshot);

  // Wrench pill: binary toggle for "show developer details in chat timeline"
  // (defaults OFF when unset). Sourced from usePref → SharedResource, so this
  // UsageFooter and ChatView share one GET / one listener / one cache entry per tab.
  //   value === null  → unset (defaults OFF, pill dim, no chooser prompt)
  //   value === true  → developer view (pill highlighted, details visible)
  //   value === false → simple chat (pill dim, details hidden)
  const showToolCallsPref = usePref<boolean>(PREF_KEY_SHOW_TOOL_CALLS, { parse: parseBooleanish });
  const showToolCallsValue = showToolCallsPref.value;
  const showToolCallsActive = showToolCallsValue === true;
  const { enabled: nonDeveloperMode, toggle: toggleNonDeveloperMode } = useNonDeveloperMode();
  const handleShowToolCallsToggle = useCallback(() => {
    // OFF-by-default click cycle:
    //   null  → true  (Developer)
    //   false → true  (Developer)
    //   true  → false (Simple)
    const next = showToolCallsValue === true ? false : true;
    void showToolCallsPref.save(next);
  }, [showToolCallsPref, showToolCallsValue]);
  // shell / script sessions are NOT agents — they're plain terminals. The
  // daemon emits `session.state(running)` whenever raw bytes flow (idle
  // detection runs even without a structured watcher), which previously
  // surfaced as "Agent working..." in the footer. That wording is wrong
  // for a shell prompt and confusing for users running `top`, tailing logs,
  // etc. Skip the live-work UI entirely for these session types.
  const isAgentless = agentType === 'shell' || agentType === 'script';
  const liveStatus = deriveSessionLiveStatus({
    sessionState,
    activeThinking: !!activeThinkingTs,
    activeToolCall: !!activeToolCall,
    activeTransportTurn: !!activeTimelineTurn,
    pendingUserSend: !!pendingUserSend,
    statusText,
    transportActivityDetail,
    sessionError,
    isAgentless,
  });
  const showLiveStatus = !isAgentless;
  const [ctxBurning, setCtxBurning] = useState(false);
  const previousCtxSignatureRef = useRef<string | null>(null);

  const displayModel = modelOverride ?? usage.model;
  const displayQuotaLabel = useProviderQuotaLabel({ quotaLabel, quotaMeta, now, isMobile });

  const displayPlanLabel = useMemo(() => {
    const normalized = planLabel?.trim().toLowerCase();
    if (!normalized) return null;
    if (normalized === 'free') return t('session.provider_plan_free');
    if (normalized === 'paid') return t('session.provider_plan_paid');
    if (normalized === 'byo') return t('session.provider_plan_byo');
    return planLabel;
  }, [planLabel, t]);

  const { ctx, total, totalPct, cachePct, newPct, pctStr, tip } = useMemo(() => {
    const ctx = resolveContextWindow(
      usage.contextWindow,
      displayModel,
      1_000_000,
      { preferExplicit: isAuthoritativeUsageContextWindowSource(usage.contextWindowSource) },
    );
    const total = usage.inputTokens + usage.cacheTokens;
    // Keep style percentages stable across rerenders. Raw floating-point
    // subtraction can produce values such as 0.506299999999996%, which makes
    // tiny live ctx changes harder to inspect and needlessly dirties the DOM.
    const roundPct = (value: number) => Math.round(value * 10_000) / 10_000;
    const totalPct = roundPct(Math.min(100, total / ctx * 100));
    const cachePct = roundPct(Math.min(totalPct, usage.cacheTokens / ctx * 100));
    const newPct = roundPct(Math.max(0, totalPct - cachePct));
    const pctStr = totalPct < 1 ? totalPct.toFixed(1) : totalPct.toFixed(0);
    const tip = [
      displayModel ?? '',
      `Context: ${fmt(total)} / ${fmt(ctx)} (${pctStr}%)`,
      `  New: ${fmt(usage.inputTokens)}  Cache: ${fmt(usage.cacheTokens)}`,
      displayPlanLabel ? t('session.provider_plan_title', { value: displayPlanLabel }) : '',
      displayQuotaLabel ? t('session.provider_quota_title', { value: displayQuotaLabel }) : '',
      quotaUsageLabel ? t('session.provider_quota_usage_title', { value: quotaUsageLabel }) : '',
    ].filter(Boolean).join('\n');
    return { ctx, total, totalPct, cachePct, newPct, pctStr, tip };
  }, [usage.inputTokens, usage.cacheTokens, usage.contextWindow, usage.contextWindowSource, displayModel, displayPlanLabel, displayQuotaLabel, quotaUsageLabel, t]);

  // Prefer a version-bearing label: modelOverride is often a bare alias
  // (`opus[1M]` → `opus`) while usage.model carries the resolved id
  // (`claude-opus-4-8` → `opus-4.8`). Keep raw full IDs in `title`.
  const { label: modelLabel, title: modelTitle } = formatModelPresentation(modelOverride, usage.model);
  // Keep the ctx meter visible even before the first non-zero usage event when
  // the session/model is known. A zero-token session still has useful context
  // capacity information (e.g. "0 / 922k" for GPT-5.5); hiding it made Codex
  // SDK sessions look like ctx tracking had disappeared after stale cumulative
  // usage snapshots were filtered out.
  const hasContextInfo = total > 0 || (usage.contextWindow ?? 0) > 0 || !!modelLabel;

  useEffect(() => {
    if (!hasContextInfo) {
      previousCtxSignatureRef.current = null;
      setCtxBurning(false);
      return;
    }
    const signature = `${total}:${cachePct.toFixed(3)}:${newPct.toFixed(3)}:${ctx}`;
    const previousSignature = previousCtxSignatureRef.current;
    previousCtxSignatureRef.current = signature;
    if (!previousSignature || previousSignature === signature) return;

    setCtxBurning(true);
    const timeoutId = window.setTimeout(() => setCtxBurning(false), 1_200);
    return () => window.clearTimeout(timeoutId);
  }, [cachePct, ctx, hasContextInfo, newPct, total]);

  const costScope = useMemo(
    () => ({
      ...(serverId !== undefined ? { serverId } : {}),
      ...(externalRelayOrigin !== undefined ? { externalRelayOrigin } : {}),
      ...(accountUserId !== undefined ? { accountUserId } : {}),
    }),
    [accountUserId, externalRelayOrigin, serverId],
  );
  const sessionCost = showCost ? getSessionCost(sessionName, costScope) : 0;
  const weeklyCost = sessionCost > 0 ? getWeeklyCost(costScope) : 0;
  const monthlyCost = sessionCost > 0 ? getMonthlyCost(costScope) : 0;
  const inlineQuotaText = displayQuotaLabel;
  const liveStatusMode = liveStatus.visualMode;
  const isLiveThinking = !isAgentless
    && Boolean(liveStatusMode)
    && liveStatusMode !== 'error'
    && liveStatusMode !== 'stopping'
    && liveStatusMode !== 'cancelled'
    && liveStatusMode !== 'result'
    && liveStatusMode !== 'waiting'
    && liveStatus.sweep
    && !activeToolCall
    && Boolean(activeThinkingTs);
  const liveStatusText = useMemo(() => {
    if (isAgentless || !liveStatusMode) return null;
    if (liveStatusMode === 'error') {
      return liveStatus.errorDetail
        ? t('session.state_error_detail', {
          error: liveStatus.errorDetail,
          defaultValue: 'Error: {{error}}',
        })
        : t('session.state_error', { defaultValue: 'Session error' });
    }
    if (liveStatusMode === 'stopping') return t('session.state_stop_requested');
    if (liveStatusMode === 'cancelled') {
      return liveStatus.errorDetail
        ? t('session.state_error_detail', {
          error: liveStatus.errorDetail,
          defaultValue: 'Error: {{error}}',
        })
        : t('session.state_stop_requested');
    }
    if (liveStatusMode === 'result') return statusText || t('session.state_idle');
    if (liveStatusMode === 'waiting') {
      if (liveStatus.activityDetail?.startsWith(CAPACITY_RETRY_ACTIVITY_DETAIL_PREFIX)) {
        return t('session.capacity_retrying');
      }
      return statusText || t('session.state_idle');
    }
    if (liveStatus.sweep) {
      if (activeToolCall) return statusText || t('session.state_running');
      if (activeThinkingTs) {
        return now !== undefined
          ? t('chat.thinking_running', { sec: Math.max(0, Math.round((now - activeThinkingTs) / 1000)) })
          : t('transport_chat.streaming');
      }
      // Transport activity details are daemon-internal liveness signals such as
      // `runtime_dispatch`, `act`, or `provider_compaction`. They are useful for
      // deciding whether the session is busy, but not meaningful user-facing
      // status copy. Keep the generic working state while retaining concrete
      // error details in the error branch above.
      return t('session.state_running');
    }
    return t('session.state_idle');
  }, [activeThinkingTs, activeToolCall, isAgentless, liveStatus.activityDetail, liveStatus.errorDetail, liveStatus.sweep, liveStatusMode, now, statusText, t]);
  const showInlineStatusText = liveStatusMode === 'running' || liveStatusMode === 'thinking' || liveStatusMode === 'tool' || liveStatusMode === 'waiting' || liveStatusMode === 'stopping' || liveStatusMode === 'cancelled' || liveStatusMode === 'result' || liveStatusMode === 'error';
  // The weekly (7d) line is opt-in: it needs the daemon to read the local
  // Claude token. The 5h line needs no authorization (it comes from the SDK
  // rate_limit_event). Show an authorize affordance for claude-code-sdk until
  // the user opts in (per-user pref → applies to all their servers).
  const weeklyQuotaPref = usePref<boolean>(CLAUDE_WEEKLY_QUOTA_PREF_KEY, { parse: parseBooleanish });
  const showWeeklyAuthPrompt = agentType === 'claude-code-sdk' && weeklyQuotaPref.value !== true;
  // Providers that report structured quota windows (Codex + claude-code-sdk)
  // render one compact quota row. Keep the provider's existing separator and
  // full reset details intact; normal whitespace around ` · ` provides a safe
  // wrap point on a narrow viewport without turning 5h/7d into two DOM rows.
  const providerQuotaText = isCompactProviderQuotaAgent(agentType)
    ? (displayQuotaLabel ?? '').trim()
    : '';
  const activeQuotaMeta = useMemo(
    () => pruneExpiredProviderQuotaMeta(quotaMeta, now).meta ?? null,
    [quotaMeta, now],
  );
  const isGroupedQuota = Boolean(activeQuotaMeta?.groups && activeQuotaMeta.groups.length > 0);
  const providerQuotaTitle = isGroupedQuota
    ? formatProviderQuotaTitle(activeQuotaMeta, now)
    : undefined;
  // Reset credits are a codex-account or AGY-account feature.
  const isCodexSession = agentType === 'codex' || agentType === 'codex-sdk';
  const isAgySession = agentType === AGY_SDK_PROVIDER_ID || agentType === 'agy';
  const executionCloneFeedbackText = useMemo(() => {
    const feedback = runExecutionClonesFeedback;
    if (!feedback || feedback.phase === 'idle') return null;
    if (feedback.phase === 'pending') {
      return t('chat.execution_clone_launch_pending', { count: feedback.requestedCount });
    }
    if (feedback.phase === 'success') {
      return t('chat.execution_clone_launch_success', { count: feedback.requestedCount });
    }
    if (feedback.error === ACK_FAILURE_DAEMON_OFFLINE) {
      return t('chat.execution_clone_launch_offline');
    }
    if (feedback.error === ACK_FAILURE_ACK_TIMEOUT) {
      return t('chat.execution_clone_launch_timeout');
    }
    return t('chat.execution_clone_launch_failed', {
      error: feedback.error || t('chat.execution_clone_launch_unknown_error'),
    });
  }, [runExecutionClonesFeedback, t]);
  const executionCloneFeedbackPhase = runExecutionClonesFeedback?.phase ?? 'idle';
  return (
    <div class="session-usage-footer" title={nonDeveloperMode ? undefined : tip} data-agent-type={agentType ?? undefined}>
      {!nonDeveloperMode && hasContextInfo && (
        <div class={`session-ctx-bar${ctxBurning ? ' is-burning' : ''}`}>
          <div class="session-ctx-cache" style={{ width: `${cachePct}%` }} />
          <div class="session-ctx-input" style={{ width: `${newPct}%`, left: `${cachePct}%` }} />
          {ctxBurning && (
            <>
              <span
                key={`burn:${total}:${ctx}`}
                class="session-ctx-burn"
                style={{ width: `${totalPct}%` }}
                aria-hidden="true"
              />
              <span
                key={`edge:${total}:${ctx}`}
                class="session-ctx-burn-edge"
                style={{ left: `${totalPct}%` }}
                aria-hidden="true"
              />
            </>
          )}
        </div>
      )}
      <div class="session-usage-meta">
        {(providerQuotaText || showWeeklyAuthPrompt || isCodexSession || isAgySession) && (
          <div class="session-usage-codex-row">
            {isCodexSession && wsClient && (
              <CodexResetCredits wsClient={wsClient} connected={connected !== false} />
            )}
            {isAgySession && wsClient && (
              <AgyResetCredits wsClient={wsClient} connected={connected !== false} />
            )}
            {isCodexSession && wsClient && codexCreditsBalance != null && (
              <CodexCreditBalance
                wsClient={wsClient}
                connected={connected !== false}
                balance={codexCreditsBalance}
                unlimited={codexCreditsUnlimited}
              />
            )}
            {(providerQuotaText || showWeeklyAuthPrompt) && (
              <div class="session-usage-codex-quota">
                {providerQuotaText && (
                  <ProviderQuotaLine text={providerQuotaText} className={isGroupedQuota ? 'session-usage-codex-line-grouped' : ''} title={providerQuotaTitle} />
                )}
                {showWeeklyAuthPrompt && (
                  <button
                    type="button"
                    class="session-usage-codex-line session-usage-weekly-authorize"
                    title={t('session.weekly_quota_authorize_hint')}
                    onClick={() => {
                      // Explicit consent before reading the local Claude token — not
                      // a one-click toggle.
                      if (typeof window !== 'undefined' && window.confirm(t('session.weekly_quota_confirm'))) {
                        void weeklyQuotaPref.save(true);
                      }
                    }}
                  >
                    {t('session.weekly_quota_authorize')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        <div class="session-usage-stats">
        {showLiveStatus && liveStatusText && liveStatusMode && (
          <span class={`session-live-status-inline ${liveStatusMode}`} title={liveStatusText} aria-label={liveStatusText}>
            <img
              class="session-live-status-emoji robot session-live-status-robot-avatar"
              src="/imcodes-robot-avatar.png"
              alt=""
              aria-hidden="true"
              draggable={false}
            />
            {liveStatusMode === 'running' && <span class="session-live-status-emoji gear">⚙️</span>}
            {liveStatusMode === 'thinking' && <span class="session-live-status-emoji thought">💭</span>}
            {liveStatusMode === 'tool' && <span class="session-live-status-emoji tool">🔍</span>}
            {liveStatusMode === 'waiting' && <span class="session-live-status-emoji wait">⏳</span>}
            {liveStatusMode === 'stopping' && <span class="session-live-status-emoji wait">■</span>}
            {liveStatusMode === 'cancelled' && <span class="session-live-status-emoji error">⚠️</span>}
            {liveStatusMode === 'result' && <span class="session-live-status-emoji result">✅</span>}
            {liveStatusMode === 'error' && <span class="session-live-status-emoji error">⚠️</span>}
            {liveStatusMode === 'idle' && <span class="session-live-status-emoji sleep">💤</span>}
            {showInlineStatusText && (
              isLiveThinking
                ? <LiveThinkingStatusText activeThinkingTs={activeThinkingTs!} visible={visible !== false} nowOverride={now} />
                : <span class="session-live-status-text">{liveStatusText}</span>
            )}
          </span>
        )}
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {!nonDeveloperMode && SHOW_EXECUTION_CLONE_LAUNCHER && onRunExecutionClones && (
            <span class="shortcut-btn-execution-clones-wrapper">
              <button
                type="button"
                class={`shortcut-btn shortcut-btn-icon shortcut-btn-execution-clones${runExecutionClonesBusy ? ' is-busy' : ''}`}
                title={executionCloneFeedbackText ?? runExecutionClonesTitle ?? t('chat.execution_clone_run')}
                aria-label={executionCloneFeedbackText ?? runExecutionClonesTitle ?? t('chat.execution_clone_run')}
                disabled={runExecutionClonesDisabled}
                onClick={onRunExecutionClones}
              >
                <span aria-hidden="true">🤖</span>
                {runExecutionClonesCount && runExecutionClonesCount > 1 ? (
                  <span class="shortcut-btn-mini-count" aria-hidden="true">×{runExecutionClonesCount}</span>
                ) : null}
              </button>
              {executionCloneFeedbackText && executionCloneFeedbackPhase !== 'idle' && (
                <span
                  class={`shortcut-btn-execution-clones-feedback ${executionCloneFeedbackPhase}`}
                  role={executionCloneFeedbackPhase === 'error' ? 'alert' : 'status'}
                  aria-live={executionCloneFeedbackPhase === 'error' ? 'assertive' : 'polite'}
                >
                  {executionCloneFeedbackText}
                </span>
              )}
            </span>
          )}
          <button
            type="button"
            data-testid="nondev-mode-toggle"
            data-onboarding="nondev-mode-toggle"
            class={`shortcut-btn shortcut-btn-icon shortcut-btn-nondev-mode${nonDeveloperMode ? ' is-on' : ''}`}
            aria-pressed={nonDeveloperMode}
            aria-label={t('non_dev_mode.toggle_aria')}
            title={t(nonDeveloperMode ? 'non_dev_mode.toggle_off_hint' : 'non_dev_mode.toggle_on_hint')}
            onClick={toggleNonDeveloperMode}
          >
            <svg
              aria-hidden="true"
              width="13"
              height="13"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" />
              <path d={nonDeveloperMode ? 'M2.5 2 13.5 14' : 'M9.5 2.5 6.5 13.5'} />
            </svg>
          </button>
          {!nonDeveloperMode && (
            <>
              <span class="shortcut-btn-tools-wrapper">
                <button
                  type="button"
                  class={`shortcut-btn shortcut-btn-icon shortcut-btn-tools${showToolCallsActive ? ' is-on' : ''}`}
                  title={
                    showToolCallsActive
                      ? t('chat.tool_calls_toggle_hide')
                      : t('chat.tool_calls_toggle_show')
                  }
                  aria-label={
                    showToolCallsActive
                      ? t('chat.tool_calls_toggle_hide')
                      : t('chat.tool_calls_toggle_show')
                  }
                  aria-pressed={showToolCallsActive}
                  onClick={handleShowToolCallsToggle}
                >
                  🛠
                </button>
              </span>
              {modelLabel && <span class="session-usage-model" title={modelTitle}>{modelLabel}</span>}
              {hasContextInfo && <span class="session-usage-tokens">{fmt(total)} / {fmt(ctx)} ({pctStr}%)</span>}
            </>
          )}
          {inlineQuotaText && !providerQuotaText && <span class="session-usage-tokens">{inlineQuotaText}</span>}
          {!nonDeveloperMode && sessionCost > 0 && (
            <span class="session-usage-cost">
              {formatCost(sessionCost)} · wk {formatCost(weeklyCost)} · mo {formatCost(monthlyCost)}
            </span>
          )}
        </span>
        </div>
      </div>
    </div>
  );
}

export const UsageFooter = memo(UsageFooterImpl, (prev, next) => (
  sameUsageData(prev.usage, next.usage)
  && prev.sessionName === next.sessionName
  && prev.sessionState === next.sessionState
  && prev.agentType === next.agentType
  && prev.modelOverride === next.modelOverride
  && prev.planLabel === next.planLabel
  && prev.quotaLabel === next.quotaLabel
  && prev.quotaUsageLabel === next.quotaUsageLabel
  && prev.quotaMeta === next.quotaMeta
  && prev.codexCreditsBalance === next.codexCreditsBalance
  && prev.codexCreditsUnlimited === next.codexCreditsUnlimited
  && prev.showCost === next.showCost
  && prev.activeThinkingTs === next.activeThinkingTs
  && prev.statusText === next.statusText
  && prev.activeToolCall === next.activeToolCall
  && prev.activeTimelineTurn === next.activeTimelineTurn
  && prev.pendingUserSend === next.pendingUserSend
  && prev.transportActivityDetail === next.transportActivityDetail
  && prev.sessionError === next.sessionError
  && prev.now === next.now
  && prev.visible === next.visible
  && prev.runExecutionClonesBusy === next.runExecutionClonesBusy
  && prev.runExecutionClonesDisabled === next.runExecutionClonesDisabled
  && prev.runExecutionClonesTitle === next.runExecutionClonesTitle
  && prev.runExecutionClonesCount === next.runExecutionClonesCount
  && prev.runExecutionClonesFeedback === next.runExecutionClonesFeedback
  && prev.wsClient === next.wsClient
  && prev.connected === next.connected
  && prev.serverId === next.serverId
  && prev.externalRelayOrigin === next.externalRelayOrigin
  && prev.accountUserId === next.accountUserId
  && prev.sessionInstanceId === next.sessionInstanceId
  && prev.runtimeEpoch === next.runtimeEpoch
));
